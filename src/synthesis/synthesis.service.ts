import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, Synthesis } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';
import { LlmService } from '../extraction/llm/llm.service';
import { PromptService } from '../extraction/prompts/prompt.service';
import {
  SYNTHESIZE_PROMPT_NAME,
  SYNTHESIZE_SYSTEM_PROMPT,
} from '../extraction/prompts/prompt-texts';
import { stripCodeFences } from '../extraction/parsing.util';
import {
  RetrievalService,
  RetrievalResult,
  RetrievedContradiction,
} from './retrieval.service';

interface SynthesisLlmResponse {
  answer: string;
  agreement: string;
  disagreement: string;
  gaps: string;
  citationIndices: number[];
}

interface GapsColumn {
  agreement: string;
  disagreement: string;
  gaps: string;
  /** Contradiction row ids relevant to this synthesis, captured at answer time. Re-hydrated
   * live on every fetch (see RetrievalService.getContradictionsByIds) rather than storing the
   * claim text/severity snapshot, so a later triage update is reflected immediately. Optional
   * for backward compatibility with rows written before this field existed. */
  contradictionIds?: string[];
}

export interface SynthesisContradictionDetail {
  claimA: { text: string; documentId: string; documentTitle: string };
  claimB: { text: string; documentId: string; documentTitle: string };
  /** low | medium | high | critical, or null if an owner hasn't triaged it yet (Risks & Contradictions page). */
  severity: string | null;
  recommendation: string;
}

export interface SynthesisResponse {
  id: string;
  question: string;
  answer: string;
  agreement: string;
  disagreement: string;
  gaps: string;
  citations: { claimId: string; documentId: string; documentTitle: string }[];
  contradictions: SynthesisContradictionDetail[];
  createdAt: Date;
  /** Null only for rows predating the QueryConversation migration whose userId was also null. */
  conversationId: string | null;
  /** Only populated by the owner-only audit listing -- who asked this question. */
  askedBy?: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface GapEntryResponse extends SynthesisResponse {
  status: string;
  severity: string | null;
  assignedOwner: string | null;
}

export interface RecommendedDocument {
  id: string;
  title: string;
  distance: number;
}

const HISTORY_LIMIT = 50;

const NO_INFO_ANSWER =
  'The ingested documents do not contain information relevant to this question. No claims were found to answer it.';
const NO_INFO_GAPS_NOTE =
  'No claims exist in the knowledge base connecting to this question -- no relevant documents have been ingested, or the topic is not covered.';

@Injectable()
export class SynthesisService {
  private readonly logger = new Logger(SynthesisService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly retrieval: RetrievalService,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
  ) {}

  async answer(
    question: string,
    userId: string,
    organizationId: string,
    canSeePrivate: boolean,
    conversationId?: string,
  ): Promise<SynthesisResponse> {
    const resolvedConversationId = await this.resolveConversation(
      conversationId,
      userId,
      organizationId,
      question,
    );
    const retrieval = await this.retrieval.retrieve(
      question,
      organizationId,
      canSeePrivate,
    );

    // Lightweight gap heuristic: nothing retrieved at all -- don't let the model guess
    // from general knowledge, per the project's hard rule. Skip the LLM call entirely.
    if (retrieval.claims.length === 0) {
      const synthesis = await this.tenantPrisma.synthesis.create({
        data: {
          organizationId,
          userId,
          conversationId: resolvedConversationId,
          question,
          answer: NO_INFO_ANSWER,
          gaps: {
            agreement: '',
            disagreement: '',
            gaps: NO_INFO_GAPS_NOTE,
          } satisfies GapsColumn as unknown as Prisma.InputJsonValue,
          citedClaims: [],
        },
      });
      // Always non-empty on this path (NO_INFO_GAPS_NOTE), so always create the workflow row.
      await this.tenantPrisma.knowledgeGap.create({
        data: { organizationId, synthesisId: synthesis.id, status: 'missing' },
      });
      return this.toResponse(
        synthesis.id,
        question,
        NO_INFO_ANSWER,
        { agreement: '', disagreement: '', gaps: NO_INFO_GAPS_NOTE },
        [],
        [],
        synthesis.createdAt,
        resolvedConversationId,
      );
    }

    const parsed = await this.runSynthesisLlm(question, retrieval);

    // Never fabricate citations: only accept indices that map to claims we actually retrieved.
    const citedClaims = parsed.citationIndices
      .filter(
        (i) => Number.isInteger(i) && i >= 0 && i < retrieval.claims.length,
      )
      .map((i) => retrieval.claims[i]);
    const citedClaimIds = new Set(citedClaims.map((c) => c.id));

    // retrieval.contradictions covers every open contradiction touching any concept among
    // the top-N retrieved chunks -- often much broader than this specific answer (e.g. a
    // deployment-approval conflict when the question was about vacation days). Narrow to
    // contradictions the answer actually engages with: at least one side was a claim the LLM
    // cited in citationIndices.
    const relevantContradictions = retrieval.contradictions.filter(
      (c) => citedClaimIds.has(c.claimA.id) || citedClaimIds.has(c.claimB.id),
    );

    const gapsColumn: GapsColumn = {
      agreement: parsed.agreement,
      disagreement: parsed.disagreement,
      gaps: parsed.gaps,
      contradictionIds: relevantContradictions.map((c) => c.id),
    };

    const synthesis = await this.tenantPrisma.synthesis.create({
      data: {
        organizationId,
        userId,
        conversationId: resolvedConversationId,
        question,
        answer: parsed.answer,
        gaps: gapsColumn satisfies GapsColumn as unknown as Prisma.InputJsonValue,
        citedClaims: citedClaims.map((c) => c.id),
      },
    });

    // A genuine gap needs both: the LLM flagged something missing AND it found nothing to
    // agree on/support the answer with. Non-empty "gaps" alone isn't reliable -- the LLM
    // populates it as routine thoroughness even on a fully-answered question (e.g. "doesn't
    // explain the methodology behind this value" when the value itself was directly and
    // correctly answered), which flagged nearly every query regardless of whether it was
    // actually answered. Empty "agreement" is the much stronger signal that nothing real was
    // found to answer with.
    if (!gapsColumn.agreement && gapsColumn.gaps) {
      await this.tenantPrisma.knowledgeGap.create({
        data: { organizationId, synthesisId: synthesis.id, status: 'missing' },
      });
    }

    return this.toResponse(
      synthesis.id,
      question,
      parsed.answer,
      gapsColumn,
      citedClaims.map((c) => ({
        claimId: c.id,
        documentId: c.documentId,
        documentTitle: c.documentTitle,
      })),
      // Already fully hydrated from the retrieve() call above -- no need to re-fetch by id.
      relevantContradictions.map((c) => this.toContradictionDetail(c)),
      synthesis.createdAt,
      resolvedConversationId,
    );
  }

  /**
   * New chat: creates a fresh QueryConversation titled from the question (truncated, set once,
   * never regenerated -- no extra LLM call for this). Existing conversation: validates it
   * belongs to this exact user+org (NotFoundException otherwise) and touches its updatedAt so
   * listConversations can order by most-recently-active.
   */
  private async resolveConversation(
    conversationId: string | undefined,
    userId: string,
    organizationId: string,
    question: string,
  ): Promise<string> {
    if (conversationId) {
      const conversation = await this.tenantPrisma.queryConversation.findUnique(
        {
          where: orgScopedId(conversationId, organizationId),
        },
      );
      if (!conversation || conversation.userId !== userId)
        throw new NotFoundException('Conversation not found');
      // An empty data object is a no-op update -- Prisma's @updatedAt only auto-bumps when
      // the generated SQL actually runs an UPDATE, so the timestamp must be set explicitly.
      await this.tenantPrisma.queryConversation.update({
        where: orgScopedId(conversationId, organizationId),
        data: { updatedAt: new Date() },
      });
      return conversationId;
    }
    const created = await this.tenantPrisma.queryConversation.create({
      data: { organizationId, userId, title: question.slice(0, 80) },
    });
    return created.id;
  }

  /** Sidebar list for the Ask page's "New Chat" experience -- always the caller's own
   * conversations, no owner cross-user view, same "mine only" convention as listHistory. */
  async listConversations(
    userId: string,
    organizationId: string,
  ): Promise<ConversationSummary[]> {
    return this.tenantPrisma.queryConversation.findMany({
      where: { userId, organizationId },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, title: true, createdAt: true, updatedAt: true },
    });
  }

  /** Messages within one conversation, chat order (oldest first). */
  async getConversationMessages(
    conversationId: string,
    userId: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<SynthesisResponse[]> {
    const conversation = await this.tenantPrisma.queryConversation.findUnique({
      where: orgScopedId(conversationId, organizationId),
    });
    if (!conversation || conversation.userId !== userId)
      throw new NotFoundException('Conversation not found');

    const rows = await this.tenantPrisma.synthesis.findMany({
      where: { conversationId, organizationId },
      orderBy: { createdAt: 'asc' },
    });
    return this.rowsToResponses(rows, organizationId, canSeePrivate);
  }

  async findById(
    id: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<SynthesisResponse> {
    const synthesis = await this.tenantPrisma.synthesis.findUnique({
      where: orgScopedId(id, organizationId),
    });
    if (!synthesis) throw new NotFoundException('Synthesis not found');

    const claims =
      synthesis.citedClaims.length > 0
        ? await this.prisma.claim.findMany({
            where: { id: { in: synthesis.citedClaims } },
            include: { chunk: { include: { document: true } } },
          })
        : [];

    // Live re-check, not frozen at creation time: a document toggled private after this
    // synthesis was created must have its citation drop out of the response now.
    const visibleClaims = canSeePrivate
      ? claims
      : claims.filter((c) => !c.chunk.document.isPrivate);

    const gapsColumn = (synthesis.gaps as Partial<GapsColumn> | null) ?? {};
    const contradictions = await this.retrieval.getContradictionsByIds(
      gapsColumn.contradictionIds ?? [],
      organizationId,
      canSeePrivate,
    );

    return this.toResponse(
      synthesis.id,
      synthesis.question,
      synthesis.answer,
      {
        agreement: gapsColumn.agreement ?? '',
        disagreement: gapsColumn.disagreement ?? '',
        gaps: gapsColumn.gaps ?? '',
      },
      visibleClaims.map((c) => ({
        claimId: c.id,
        documentId: c.chunk.documentId,
        documentTitle: c.chunk.document.title,
      })),
      contradictions.map((c) => this.toContradictionDetail(c)),
      synthesis.createdAt,
      synthesis.conversationId,
    );
  }

  /** The caller's own past questions/answers -- an audit trail, not conversational memory. */
  async listHistory(
    userId: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<SynthesisResponse[]> {
    const rows = await this.tenantPrisma.synthesis.findMany({
      where: { userId, organizationId },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    return this.rowsToResponses(rows, organizationId, canSeePrivate);
  }

  /** Owner-only audit view: every user's history within the caller's own org, with who asked each one. */
  async listAllHistory(
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<SynthesisResponse[]> {
    const rows = await this.tenantPrisma.synthesis.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_LIMIT,
      include: { user: { select: { email: true } } },
    });
    return this.rowsToResponses(rows, organizationId, canSeePrivate);
  }

  /**
   * Audit Center drill-down: re-fetches specific gap-flagged syntheses live by id, org-scoped,
   * with their triage severity/status/assignedOwner joined in (same shape as listGapRegister)
   * so the audit PDF can rank gaps into "Top Risks" alongside contradictions.
   */
  async listGapsByIds(
    ids: string[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<GapEntryResponse[]> {
    if (ids.length === 0) return [];
    const rows = await this.tenantPrisma.synthesis.findMany({
      where: { id: { in: ids }, organizationId },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { email: true } }, knowledgeGap: true },
    });
    const responses = await this.rowsToResponses(
      rows,
      organizationId,
      canSeePrivate,
    );
    return responses.map((r, i) => ({
      ...r,
      status: rows[i].knowledgeGap?.status ?? 'missing',
      severity: rows[i].knowledgeGap?.severity ?? null,
      assignedOwner: rows[i].knowledgeGap?.assignedOwner ?? null,
    }));
  }

  /**
   * Owner-only register of past queries where Phase 6's lightweight gap heuristic actually
   * flagged something (has a KnowledgeGap row) -- distinct from listAllHistory, which returns
   * everything unpaginated/uncapped-at-50. Doesn't re-run gap detection, just surfaces what's
   * already recorded.
   */
  async listGapRegister(
    organizationId: string,
    canSeePrivate: boolean,
    page: number,
    pageSize: number,
    filters: {
      status?: string;
      severity?: string;
      assignedOwner?: string;
    } = {},
  ): Promise<{
    items: GapEntryResponse[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const { status, severity, assignedOwner } = filters;
    const where: Prisma.SynthesisWhereInput = {
      organizationId,
      // The KnowledgeGap relation's existence is the single source of truth for "is this a
      // genuine gap" -- see this class's answer() method for the creation condition. Re-deriving the same
      // decision here from the raw `gaps` JSON column would drift out of sync with whatever
      // heuristic decides creation (this used to check `gaps.gaps !== ''` directly, which
      // stayed "in sync" only because creation used that exact same check -- no longer true).
      knowledgeGap: {
        is: {
          ...(status && { status }),
          ...(severity && { severity }),
          ...(assignedOwner && { assignedOwner }),
        },
      },
    };
    const [rows, total] = await Promise.all([
      this.tenantPrisma.synthesis.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { user: { select: { email: true } }, knowledgeGap: true },
      }),
      this.tenantPrisma.synthesis.count({ where }),
    ]);
    const responses = await this.rowsToResponses(
      rows,
      organizationId,
      canSeePrivate,
    );
    const items: GapEntryResponse[] = responses.map((r, i) => ({
      ...r,
      status: rows[i].knowledgeGap?.status ?? 'missing',
      severity: rows[i].knowledgeGap?.severity ?? null,
      assignedOwner: rows[i].knowledgeGap?.assignedOwner ?? null,
    }));
    return { items, total, page, pageSize };
  }

  /** Upserts triage workflow state for a gap -- safe even if the KnowledgeGap row somehow doesn't exist yet. */
  async updateGapWorkflow(
    synthesisId: string,
    organizationId: string,
    canSeePrivate: boolean,
    updates: { status?: string; severity?: string; assignedOwner?: string },
  ): Promise<GapEntryResponse> {
    const synthesis = await this.tenantPrisma.synthesis.findUnique({
      where: orgScopedId(synthesisId, organizationId),
    });
    if (!synthesis) throw new NotFoundException('Gap not found');

    // upsert isn't covered by the tenant-scope extension's where-clause guard (only the
    // FILTERED_OPS list is checked, and upsert isn't in it) -- safe here by construction
    // since synthesisId is already verified above to belong to this org.
    await this.tenantPrisma.knowledgeGap.upsert({
      where: { synthesisId },
      create: {
        organizationId,
        synthesisId,
        status: updates.status ?? 'missing',
        severity: updates.severity,
        assignedOwner: updates.assignedOwner,
      },
      update: {
        ...(updates.status && { status: updates.status }),
        ...(updates.severity !== undefined && { severity: updates.severity }),
        ...(updates.assignedOwner !== undefined && {
          assignedOwner: updates.assignedOwner,
        }),
      },
    });

    const knowledgeGap = await this.tenantPrisma.knowledgeGap.findUniqueOrThrow(
      { where: { synthesisId, organizationId } },
    );
    const [response] = await this.rowsToResponses(
      [synthesis],
      organizationId,
      canSeePrivate,
    );
    return {
      ...response,
      status: knowledgeGap.status,
      severity: knowledgeGap.severity,
      assignedOwner: knowledgeGap.assignedOwner,
    };
  }

  /** Knowledge Gaps "Recommended Documents": closest documents by embedding distance, computed on demand. */
  async recommendedDocuments(
    synthesisId: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<RecommendedDocument[]> {
    const synthesis = await this.tenantPrisma.synthesis.findUnique({
      where: orgScopedId(synthesisId, organizationId),
    });
    if (!synthesis) throw new NotFoundException('Gap not found');
    return this.retrieval.suggestDocuments(
      synthesis.question,
      organizationId,
      canSeePrivate,
      5,
    );
  }

  // Shared by both listing methods -- batches the citation and contradiction lookups across
  // all rows in one query each, instead of one per row.
  private async rowsToResponses(
    rows: (Synthesis & { user?: { email: string } | null })[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<SynthesisResponse[]> {
    const allClaimIds = [...new Set(rows.flatMap((r) => r.citedClaims))];
    const claims = allClaimIds.length
      ? await this.prisma.claim.findMany({
          where: { id: { in: allClaimIds } },
          include: { chunk: { include: { document: true } } },
        })
      : [];
    // Live re-check, not frozen at creation time -- see findById's comment above.
    const visibleClaims = canSeePrivate
      ? claims
      : claims.filter((c) => !c.chunk.document.isPrivate);
    const claimsById = new Map(visibleClaims.map((c) => [c.id, c]));

    const allContradictionIds = [
      ...new Set(
        rows.flatMap(
          (r) => (r.gaps as Partial<GapsColumn> | null)?.contradictionIds ?? [],
        ),
      ),
    ];
    const contradictions = await this.retrieval.getContradictionsByIds(
      allContradictionIds,
      organizationId,
      canSeePrivate,
    );
    const contradictionsById = new Map(contradictions.map((c) => [c.id, c]));

    return rows.map((synthesis) => {
      const gapsColumn = (synthesis.gaps as Partial<GapsColumn> | null) ?? {};
      const citations = synthesis.citedClaims
        .map((id) => claimsById.get(id))
        .filter((c): c is NonNullable<typeof c> => !!c)
        .map((c) => ({
          claimId: c.id,
          documentId: c.chunk.documentId,
          documentTitle: c.chunk.document.title,
        }));
      const rowContradictions = (gapsColumn.contradictionIds ?? [])
        .map((id) => contradictionsById.get(id))
        .filter((c): c is NonNullable<typeof c> => !!c)
        .map((c) => this.toContradictionDetail(c));

      const response = this.toResponse(
        synthesis.id,
        synthesis.question,
        synthesis.answer,
        {
          agreement: gapsColumn.agreement ?? '',
          disagreement: gapsColumn.disagreement ?? '',
          gaps: gapsColumn.gaps ?? '',
        },
        citations,
        rowContradictions,
        synthesis.createdAt,
        synthesis.conversationId,
      );
      return synthesis.user?.email
        ? { ...response, askedBy: synthesis.user.email }
        : response;
    });
  }

  private async runSynthesisLlm(
    question: string,
    retrieval: RetrievalResult,
  ): Promise<SynthesisLlmResponse> {
    try {
      const systemPrompt = await this.prompts.getOrCreate(
        SYNTHESIZE_PROMPT_NAME,
        SYNTHESIZE_SYSTEM_PROMPT,
      );
      const userMessage = this.buildUserMessage(question, retrieval);
      // maxAttempts: 3, not the default 2 -- this consistency check (see parseResponse) has been
      // observed failing back-to-back on the local model, so give it one extra re-sample.
      return await this.llm.completeJson(
        systemPrompt,
        userMessage,
        (raw) => this.parseResponse(raw),
        3,
      );
    } catch (err) {
      this.logger.warn(`Synthesis LLM call failed: ${(err as Error).message}`);
      return {
        answer:
          'Unable to generate a synthesis at this time due to an internal error. Please try again.',
        agreement: '',
        disagreement: '',
        gaps: 'Synthesis generation failed before an answer could be produced.',
        citationIndices: [],
      };
    }
  }

  private buildUserMessage(
    question: string,
    retrieval: RetrievalResult,
  ): string {
    const claimList = retrieval.claims
      .map(
        (c, i) =>
          `${i}. [Document: "${c.documentTitle}"] ${c.subject} -- ${c.predicate} --> ${c.object} (source: "${c.text}")`,
      )
      .join('\n');
    const relationshipList =
      retrieval.relationships.length > 0
        ? retrieval.relationships
            .map((r) => `- ${r.fromName} --${r.label}--> ${r.toName}`)
            .join('\n')
        : '(none)';
    const contradictionList =
      retrieval.contradictions.length > 0
        ? retrieval.contradictions
            .map((c) => `- Concerning "${c.conceptName}": ${c.explanation}`)
            .join('\n')
        : '(none)';

    return `Question: ${question}\n\nRetrieved claims:\n${claimList}\n\nRelated concept relationships:\n${relationshipList}\n\nKnown contradictions among retrieved concepts:\n${contradictionList}`;
  }

  // Defensive parsing, same conventions as the rest of the extraction pipeline.
  private parseResponse(raw: string): SynthesisLlmResponse {
    const parsed: unknown = JSON.parse(stripCodeFences(raw));
    if (typeof parsed !== 'object' || parsed === null)
      throw new Error('Synthesis response was not a JSON object');
    const obj = parsed as Record<string, unknown>;
    const result: SynthesisLlmResponse = {
      answer: typeof obj.answer === 'string' ? obj.answer : '',
      agreement: typeof obj.agreement === 'string' ? obj.agreement : '',
      disagreement:
        typeof obj.disagreement === 'string' ? obj.disagreement : '',
      gaps: typeof obj.gaps === 'string' ? obj.gaps : '',
      citationIndices: Array.isArray(obj.citationIndices)
        ? obj.citationIndices.filter((x): x is number => typeof x === 'number')
        : [],
    };

    // A weaker/local model occasionally writes specific facts into "agreement" (sometimes
    // even naming a claim by number) while leaving "citationIndices" empty -- internally
    // inconsistent with the prompt's own contract (agreement should be empty whenever nothing
    // was cited) and would show the UI an unverifiable claim. Treat it as a malformed response
    // so LlmService.completeJson's existing retry loop re-samples instead of persisting it.
    if (
      result.agreement.trim().length > 0 &&
      result.citationIndices.length === 0
    ) {
      throw new Error(
        'Synthesis response is internally inconsistent: non-empty "agreement" with no citationIndices',
      );
    }

    // Zero citations means, by the prompt's own contract, that none of the retrieved claims
    // addressed the question -- "gaps" must say so (empty "gaps" is only valid when the claims
    // fully answer the question, which requires at least one citation). Without this, "answer"
    // could contain a confident, specific response drawn from the model's general knowledge
    // instead of the provided claims -- exactly what the project's hard rule forbids -- while
    // agreement/disagreement/gaps all sit empty with nothing to flag it. This call only ever
    // runs when retrieval.claims.length > 0 (the zero-retrieval case short-circuits before any
    // LLM call in answer()), so "nothing was retrieved at all" can't explain an empty gaps here.
    if (
      result.citationIndices.length === 0 &&
      result.gaps.trim().length === 0
    ) {
      throw new Error(
        'Synthesis response is internally inconsistent: no citationIndices but "gaps" is empty',
      );
    }

    return result;
  }

  private toResponse(
    id: string,
    question: string,
    answer: string,
    gapsColumn: GapsColumn,
    citations: { claimId: string; documentId: string; documentTitle: string }[],
    contradictions: SynthesisContradictionDetail[],
    createdAt: Date,
    conversationId: string | null,
  ): SynthesisResponse {
    return {
      id,
      question,
      answer,
      agreement: gapsColumn.agreement,
      disagreement: gapsColumn.disagreement,
      gaps: gapsColumn.gaps,
      citations,
      contradictions,
      createdAt,
      conversationId,
    };
  }

  // Recommendation is templated, not LLM-generated -- purely points at the two source
  // documents rather than asserting anything about which value is "correct" (the project's
  // hard rule against a smarter contradiction-resolution reasoner applies here too).
  private toContradictionDetail(
    c: RetrievedContradiction,
  ): SynthesisContradictionDetail {
    return {
      claimA: {
        text: c.claimA.text,
        documentId: c.claimA.documentId,
        documentTitle: c.claimA.documentTitle,
      },
      claimB: {
        text: c.claimB.text,
        documentId: c.claimB.documentId,
        documentTitle: c.claimB.documentTitle,
      },
      severity: c.severity,
      recommendation: `Review "${c.claimA.documentTitle}" and "${c.claimB.documentTitle}" to determine the current approved policy.`,
    };
  }
}
