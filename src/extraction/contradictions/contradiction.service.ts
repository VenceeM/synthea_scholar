import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TENANT_PRISMA } from '../../prisma/prisma.module';
import type { TenantPrismaClient } from '../../prisma/prisma.module';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';
import {
  DETECT_CONTRADICTIONS_PROMPT_NAME,
  DETECT_CONTRADICTIONS_SYSTEM_PROMPT,
} from '../prompts/prompt-texts';
import { stripCodeFences } from '../parsing.util';

interface ClaimForComparison {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  text: string;
  chunk: { documentId: string; document: { title: string } };
}

const VALID_SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);

// The LLM-returned shape, before defaulting -- only claimAIndex/claimBIndex/explanation are
// required; issueTitle/businessImpact/suggestedSeverity/suggestedOwner may be absent or
// malformed without invalidating an otherwise-genuine decision.
interface RawContradictionDecision {
  claimAIndex: number;
  claimBIndex: number;
  explanation: string;
}

function isRawContradictionDecision(
  value: unknown,
): value is RawContradictionDecision {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.claimAIndex === 'number' &&
    typeof v.claimBIndex === 'number' &&
    typeof v.explanation === 'string'
  );
}

// The prompt tells the model to return an empty array when nothing conflicts, but weaker
// models (e.g. a local Ollama model) sometimes ignore that and emit a placeholder entry per
// pair examined instead, self-labeling it as a non-finding. Never trust that instruction was
// followed -- same "re-check, don't trust" posture as suggestedSeverity/suggestedOwner below.
// "no <qualifier(s)> contradiction" needs to tolerate however many qualifier words the model
// inserts (e.g. "no direct factual contradiction" has two, not just one) -- confirmed against
// real stored rows with explanations like "not factually contradictory but... complementary",
// "the claims are identical", and "Claim 4 is a restatement of Claim 3" that all slipped past
// an earlier, narrower version of this pattern and got persisted as genuine contradictions.
// Round 2, after seeing this pattern still slip through with an *honest* self-assessment the
// model then ignored when deciding whether to include the entry at all -- e.g. an issueTitle
// literally reading "No Direct Factual Conflict Found" or "Unrelated Policy Comparison", or an
// explanation ending "...they do not contradict each other factually" / "...these appear
// consistent". The model can articulate the right judgment in prose without acting on it
// structurally (same failure shape as synthesis.service.ts's answer/agreement mismatch) --
// this filter is the backstop for exactly that gap.
// Round 3 (2026-08-05): re-testing the "Employees"/"HR department" boilerplate pattern against
// the tightened prompt found the broad-shared-subject over-flagging largely resolved, but one
// concrete repeat offender survived -- a paraphrase pair (same core-hours policy stated as
// "local time" vs "their assigned time zone") whose explanation flatly said "The claims are
// consistent, but..." and still got included. `\bappears? (to be )?consistent\b` only matched
// "appears/appear consistent", not the flat declarative "are consistent" the model actually
// wrote -- broadened to catch "is/are (also )?consistent" too.
// Round 4 (2026-08-05, same day): auditing live production-shaped data (21 real HR/IT/Finance
// policy docs) surfaced two more self-admission phrasings on broad concepts ("IT Security",
// "Northgate Analytics") that pair a numeric/financial claim against an unrelated policy
// claim purely because they share a concept as subject -- the model correctly recognized these
// as unrelated in prose but still emitted a structured decision anyway. "They are independent
// pieces of information" and "These are not comparable facts" both slipped past every existing
// branch. Confirmed this is a known weak/local-model failure mode (see this const's original
// comment) rather than a one-off -- gemma4:e4b keeps finding new phrasings for the same
// "articulate the right judgment, then ignore it structurally" failure, so this pattern will
// likely need another round eventually. Not chasing "not a financial metric" (also seen this
// round) with its own branch -- too narrow/one-off to generalize safely without risking a
// false negative on a genuine numeric contradiction.
// Round 5 (2026-08-05, same day): resuming Helios's seed documents through the real pipeline
// for the first time (they'd never gone past chunking before) hit the same failure in a
// completely different domain -- solar/battery specs, not HR/IT policy -- reinforcing that
// this is a general local-model limitation, not something specific to broad-subject policy
// claims. "Shading Loss Quantification Detail" paired a claim against a claim that was a
// strict elaboration of it, with an explanation opening "Both claims agree that partial
// shading reduces output..." -- another case of prose correctly recognizing non-conflict, then
// a structured decision ignoring it. A second Helios case ("AGM Bulk Charge Voltage
// Discrepancy") was NOT a self-admission and is NOT fixable by this regex -- the model
// asserted a real conflict between a battery's bulk-charge voltage and its float voltage,
// which are legitimately different, both-correct reference points by definition (bulk is
// always higher than float in any real charging profile), despite the system prompt's own
// example list explicitly naming "different charge stage" as a case to exclude. Left
// unfixed -- a genuine reasoning-quality gap, not a structural inconsistency this pattern can
// catch.
const NO_CONTRADICTION_PATTERN =
  /\bno (\w+ ){0,3}(contradiction|conflict)( found)?\b|not (a|an) (\w+ ){0,3}contradiction\b|not (\w+ ){0,3}contradictory\b|do(es)?n?'?t? (\w+ ){0,2}(actually )?conflict|do(es)? not (\w+ ){0,2}contradict\b|not (\w+ ){0,2}conflicting\b|^n\/a$|\b(identical|restatement|complementary|unrelated)\b|\bexact same\b|\b(is|are|appears?) (also )?(to be )?consistent\b|\bnot comparable\b|\bindependent (pieces? of information|facts?|matters?)\b|\bboth claims agree\b/i;

function isSelfReportedNonContradiction(
  raw: RawContradictionDecision & Record<string, unknown>,
): boolean {
  const issueTitle = typeof raw.issueTitle === 'string' ? raw.issueTitle : '';
  return (
    NO_CONTRADICTION_PATTERN.test(issueTitle) ||
    NO_CONTRADICTION_PATTERN.test(raw.explanation)
  );
}

// Requires the model to have named a specific shared parameter (see the prompt's
// "sharedParameter" field, added as Round 6's structural fix) -- an empty/missing value means
// either an older prompt response, a model that skipped the field, or -- most usefully -- the
// model genuinely couldn't name one, which per the prompt's own instruction means the pair
// should never have been included at all.
function hasSharedParameter(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.sharedParameter === 'string' &&
    raw.sharedParameter.trim().length > 0
  );
}

// Deterministic, LLM-independent backstop: two claims with the same text (modulo whitespace/
// case) can never be a genuine contradiction -- they're the same fact, most often extracted
// twice because of chunk overlap or the extractor repeating itself within one completion (see
// extraction.service.ts). Skip the LLM comparison entirely for these pairs rather than relying
// on it to notice and self-report; confirmed against real stored rows where the model instead
// invented a contradiction between two word-for-word identical claims.
function isIdenticalText(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// A second deterministic backstop, broader than isIdenticalText: when one claim's text is a
// verbatim substring of the other's (a full sentence vs. a fragment of that same sentence),
// the shorter one adds no information the longer one doesn't already contain -- there is no
// value it could possibly conflict on. Confirmed root cause: chunk overlap plus inconsistent
// sentence segmentation caused one sentence (e.g. a bereavement-leave clause) to be extracted
// as both a complete claim and several partial fragments, and every pairwise combination of
// those fragments was independently flagged as a "scope discrepancy" contradiction. A 20-char
// floor avoids this swallowing two short, genuinely distinct claims that merely share a
// common word or two.
const SUBSET_TEXT_MIN_LENGTH = 20;

function isSubsetText(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (
    normA.length < SUBSET_TEXT_MIN_LENGTH ||
    normB.length < SUBSET_TEXT_MIN_LENGTH
  )
    return false;
  return normA.includes(normB) || normB.includes(normA);
}

interface ContradictionDecision extends RawContradictionDecision {
  issueTitle: string | null;
  businessImpact: string;
  suggestedSeverity: string | null;
  suggestedOwner: string | null;
}

// availableDepartments gates suggestedOwner: the model is told to copy a name exactly from
// this list, but a defensive re-check here (rather than trusting it did) is what actually
// guarantees a stored suggestion is always either a real department or null, never an
// invented one -- same "never invent, never trust the model's own constraint-following"
// posture as suggestedSeverity's VALID_SEVERITIES check.
function normalizeDecision(
  raw: RawContradictionDecision & Record<string, unknown>,
  availableDepartments: string[],
): ContradictionDecision {
  const suggestedSeverity =
    typeof raw.suggestedSeverity === 'string'
      ? raw.suggestedSeverity.toLowerCase()
      : null;
  const suggestedOwner =
    typeof raw.suggestedOwner === 'string' ? raw.suggestedOwner : null;
  return {
    ...raw,
    issueTitle:
      typeof raw.issueTitle === 'string' && raw.issueTitle.trim()
        ? raw.issueTitle.trim()
        : null,
    businessImpact:
      typeof raw.businessImpact === 'string' ? raw.businessImpact : '',
    suggestedSeverity:
      suggestedSeverity && VALID_SEVERITIES.has(suggestedSeverity)
        ? suggestedSeverity
        : null,
    suggestedOwner:
      suggestedOwner && availableDepartments.includes(suggestedOwner)
        ? suggestedOwner
        : null,
  };
}

@Injectable()
export class ContradictionService {
  private readonly logger = new Logger(ContradictionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
  ) {}

  /** Compares this concept's subject-role claims across documents and writes any genuine Contradiction rows found. */
  async detectForConcept(
    conceptId: string,
    organizationId: string,
  ): Promise<number> {
    // Verifies the concept belongs to the caller's org before doing anything -- this is the
    // one place cross-*document* comparison is deliberate by design, so the org boundary
    // matters more here than anywhere else in the pipeline.
    const concept = await this.tenantPrisma.concept.findUniqueOrThrow({
      where: { id: conceptId, organizationId },
    });

    const conceptClaims = await this.prisma.conceptClaim.findMany({
      where: { conceptId, role: 'subject' },
      include: {
        claim: { include: { chunk: { include: { document: true } } } },
      },
    });

    const claims: ClaimForComparison[] = conceptClaims.map((cc) => cc.claim);
    const distinctDocumentIds = new Set(claims.map((c) => c.chunk.documentId));
    if (claims.length < 2 || distinctDocumentIds.size < 2) return 0;

    // Organization isn't tenant-scoped in the extension's sense (queried by its own id, not a
    // foreign organizationId) -- same pattern as AuditRunsService.getOrganizationName.
    const org = await this.tenantPrisma.organization.findUnique({
      where: { id: organizationId },
      select: { departments: true },
    });
    const availableDepartments = org?.departments ?? [];

    const decisions = await this.askForContradictions(
      concept.name,
      claims,
      availableDepartments,
    );

    let created = 0;
    for (const decision of decisions) {
      const claimA = claims[decision.claimAIndex];
      const claimB = claims[decision.claimBIndex];
      if (
        !claimA ||
        !claimB ||
        claimA.id === claimB.id ||
        isIdenticalText(claimA.text, claimB.text) ||
        isSubsetText(claimA.text, claimB.text)
      )
        continue;
      if (
        await this.createContradictionIfNew(
          conceptId,
          claimA.id,
          claimB.id,
          decision,
          organizationId,
        )
      ) {
        created++;
      }
    }
    return created;
  }

  private async createContradictionIfNew(
    conceptId: string,
    claimAId: string,
    claimBId: string,
    decision: ContradictionDecision,
    organizationId: string,
  ): Promise<boolean> {
    const existing = await this.tenantPrisma.contradiction.findFirst({
      where: {
        conceptId,
        organizationId,
        OR: [
          { claimAId, claimBId },
          { claimAId: claimBId, claimBId: claimAId },
        ],
      },
    });
    if (existing) return false;

    await this.tenantPrisma.contradiction.create({
      data: {
        conceptId,
        claimAId,
        claimBId,
        explanation: decision.explanation,
        issueTitle: decision.issueTitle,
        businessImpact: decision.businessImpact || null,
        suggestedSeverity: decision.suggestedSeverity,
        suggestedOwner: decision.suggestedOwner,
        status: 'open',
        organizationId,
      },
    });
    return true;
  }

  // Defensive parsing, same conventions as claim extraction. Any failure yields zero
  // contradictions rather than crashing the stage -- a missed comparison is recoverable.
  private async askForContradictions(
    conceptName: string,
    claims: ClaimForComparison[],
    availableDepartments: string[],
  ): Promise<ContradictionDecision[]> {
    try {
      const systemPrompt = await this.prompts.getOrCreate(
        DETECT_CONTRADICTIONS_PROMPT_NAME,
        DETECT_CONTRADICTIONS_SYSTEM_PROMPT,
      );
      const claimList = claims
        .map(
          (c, i) =>
            `${i}. [Document: "${c.chunk.document.title}"] ${c.subject} -- ${c.predicate} --> ${c.object} (source: "${c.text}")`,
        )
        .join('\n');
      const departmentsList =
        availableDepartments.length > 0
          ? availableDepartments.join(', ')
          : '(none configured)';
      const userMessage = `Claims about "${conceptName}":\n${claimList}\n\nAvailable departments: ${departmentsList}`;

      // Throws on malformed/non-array JSON so completeJson retries with a fresh completion --
      // same "re-sample rather than fight the model's output shape" approach as claim extraction.
      const rawDecisions = await this.llm.completeJson(
        systemPrompt,
        userMessage,
        (raw) => {
          const parsed: unknown = JSON.parse(stripCodeFences(raw));
          if (!Array.isArray(parsed))
            throw new Error(
              'Contradiction detection response was not a JSON array',
            );
          return parsed.filter(
            isRawContradictionDecision,
          ) as (RawContradictionDecision & Record<string, unknown>)[];
        },
      );
      // A blank/whitespace-only explanation is dropped here too -- the project's hard rule is
      // that every stored contradiction must include an attempted explanation, never just a
      // bare flag. isRawContradictionDecision only checks explanation is a string, not that
      // it's non-empty, so without this a decision like {claimAIndex, claimBIndex,
      // explanation: ""} would otherwise pass through and get persisted.
      //
      // sharedParameter (added 2026-08-05, "Round 6"): auditing live production-shaped data
      // across three domains (HR/IT/Finance policy, then solar/battery specs) found repeated
      // false positives where the model paired two claims that merely shared a broad concept
      // as subject but were about genuinely unrelated facts (a dollar figure vs. an access-
      // control policy; pay frequency vs. sick leave accrual; an amendment notice vs. a
      // policy's own purpose statement) -- and Rounds 1-5's approach of pattern-matching the
      // model's own self-admission text ("not comparable", "independent pieces of
      // information", "both claims agree", etc.) kept finding *new* phrasings rather than
      // converging, including cases with no self-admission text to catch at all. Rather than
      // keep adding regex branches after the fact, the system prompt now requires the model to
      // name the specific shared parameter BEFORE writing its explanation, as an explicit
      // self-check gate. This is a forcing function, not a fully trusted claim -- same "never
      // trust the model's own constraint-following" posture as everywhere else in this file --
      // so a missing/blank sharedParameter is still dropped here rather than assumed to imply
      // the model verified it correctly.
      const genuine = rawDecisions.filter(
        (d) =>
          !isSelfReportedNonContradiction(d) &&
          d.explanation.trim().length > 0 &&
          hasSharedParameter(d),
      );
      if (genuine.length < rawDecisions.length) {
        this.logger.warn(
          `Dropped ${rawDecisions.length - genuine.length} non-genuine decision(s) for concept "${conceptName}" -- self-reported non-contradiction, missing explanation, or no shared parameter named.`,
        );
      }
      return genuine.map((d) => normalizeDecision(d, availableDepartments));
    } catch (err) {
      this.logger.warn(
        `Contradiction comparison failed for concept "${conceptName}": ${(err as Error).message}`,
      );
      return [];
    }
  }
}
