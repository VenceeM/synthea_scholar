import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TENANT_PRISMA } from '../../prisma/prisma.module';
import type { TenantPrismaClient } from '../../prisma/prisma.module';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';
import { DETECT_CONTRADICTIONS_PROMPT_NAME, DETECT_CONTRADICTIONS_SYSTEM_PROMPT } from '../prompts/prompt-texts';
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

function isRawContradictionDecision(value: unknown): value is RawContradictionDecision {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.claimAIndex === 'number' && typeof v.claimBIndex === 'number' && typeof v.explanation === 'string';
}

// The prompt tells the model to return an empty array when nothing conflicts, but weaker
// models (e.g. a local Ollama model) sometimes ignore that and emit a placeholder entry per
// pair examined instead, self-labeling it as a non-finding. Never trust that instruction was
// followed -- same "re-check, don't trust" posture as suggestedSeverity/suggestedOwner below.
// "no <adjective> contradiction" needs to tolerate any qualifier the model inserts (factual,
// real, actual, genuine, direct, true...), not just "genuine" -- confirmed against real stored
// rows that said "no factual contradiction" and slipped past a version of this pattern that
// only special-cased "genuine".
const NO_CONTRADICTION_PATTERN =
  /\bno (\w+ )?contradiction|not (a|an) (\w+ )?contradiction|do(es)? not (actually )?conflict|^n\/a$/i;

function isSelfReportedNonContradiction(raw: RawContradictionDecision & Record<string, unknown>): boolean {
  const issueTitle = typeof raw.issueTitle === 'string' ? raw.issueTitle : '';
  return NO_CONTRADICTION_PATTERN.test(issueTitle) || NO_CONTRADICTION_PATTERN.test(raw.explanation);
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
function normalizeDecision(raw: RawContradictionDecision & Record<string, unknown>, availableDepartments: string[]): ContradictionDecision {
  const suggestedSeverity = typeof raw.suggestedSeverity === 'string' ? raw.suggestedSeverity.toLowerCase() : null;
  const suggestedOwner = typeof raw.suggestedOwner === 'string' ? raw.suggestedOwner : null;
  return {
    ...raw,
    issueTitle: typeof raw.issueTitle === 'string' && raw.issueTitle.trim() ? raw.issueTitle.trim() : null,
    businessImpact: typeof raw.businessImpact === 'string' ? raw.businessImpact : '',
    suggestedSeverity: suggestedSeverity && VALID_SEVERITIES.has(suggestedSeverity) ? suggestedSeverity : null,
    suggestedOwner: suggestedOwner && availableDepartments.includes(suggestedOwner) ? suggestedOwner : null,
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
  async detectForConcept(conceptId: string, organizationId: string): Promise<number> {
    // Verifies the concept belongs to the caller's org before doing anything -- this is the
    // one place cross-*document* comparison is deliberate by design, so the org boundary
    // matters more here than anywhere else in the pipeline.
    const concept = await this.tenantPrisma.concept.findUniqueOrThrow({ where: { id: conceptId, organizationId } });

    const conceptClaims = await this.prisma.conceptClaim.findMany({
      where: { conceptId, role: 'subject' },
      include: { claim: { include: { chunk: { include: { document: true } } } } },
    });

    const claims: ClaimForComparison[] = conceptClaims.map((cc) => cc.claim);
    const distinctDocumentIds = new Set(claims.map((c) => c.chunk.documentId));
    if (claims.length < 2 || distinctDocumentIds.size < 2) return 0;

    // Organization isn't tenant-scoped in the extension's sense (queried by its own id, not a
    // foreign organizationId) -- same pattern as AuditRunsService.getOrganizationName.
    const org = await this.tenantPrisma.organization.findUnique({ where: { id: organizationId }, select: { departments: true } });
    const availableDepartments = org?.departments ?? [];

    const decisions = await this.askForContradictions(concept.name, claims, availableDepartments);

    let created = 0;
    for (const decision of decisions) {
      const claimA = claims[decision.claimAIndex];
      const claimB = claims[decision.claimBIndex];
      if (!claimA || !claimB || claimA.id === claimB.id) continue;
      if (await this.createContradictionIfNew(conceptId, claimA.id, claimB.id, decision, organizationId)) {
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
        .map((c, i) => `${i}. [Document: "${c.chunk.document.title}"] ${c.subject} -- ${c.predicate} --> ${c.object} (source: "${c.text}")`)
        .join('\n');
      const departmentsList = availableDepartments.length > 0 ? availableDepartments.join(', ') : '(none configured)';
      const userMessage = `Claims about "${conceptName}":\n${claimList}\n\nAvailable departments: ${departmentsList}`;

      // Throws on malformed/non-array JSON so completeJson retries with a fresh completion --
      // same "re-sample rather than fight the model's output shape" approach as claim extraction.
      const rawDecisions = await this.llm.completeJson(systemPrompt, userMessage, (raw) => {
        const parsed: unknown = JSON.parse(stripCodeFences(raw));
        if (!Array.isArray(parsed)) throw new Error('Contradiction detection response was not a JSON array');
        return parsed.filter(isRawContradictionDecision) as (RawContradictionDecision & Record<string, unknown>)[];
      });
      // A blank/whitespace-only explanation is dropped here too -- the project's hard rule is
      // that every stored contradiction must include an attempted explanation, never just a
      // bare flag. isRawContradictionDecision only checks explanation is a string, not that
      // it's non-empty, so without this a decision like {claimAIndex, claimBIndex,
      // explanation: ""} would otherwise pass through and get persisted.
      const genuine = rawDecisions.filter((d) => !isSelfReportedNonContradiction(d) && d.explanation.trim().length > 0);
      if (genuine.length < rawDecisions.length) {
        this.logger.warn(
          `Dropped ${rawDecisions.length - genuine.length} non-genuine decision(s) for concept "${conceptName}" -- self-reported non-contradiction or missing explanation.`,
        );
      }
      return genuine.map((d) => normalizeDecision(d, availableDepartments));
    } catch (err) {
      this.logger.warn(`Contradiction comparison failed for concept "${conceptName}": ${(err as Error).message}`);
      return [];
    }
  }
}
