import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, Synthesis } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';
import { LlmService } from '../extraction/llm/llm.service';
import { PromptService } from '../extraction/prompts/prompt.service';
import { SYNTHESIZE_PROMPT_NAME, SYNTHESIZE_SYSTEM_PROMPT } from '../extraction/prompts/prompt-texts';
import { stripCodeFences } from '../extraction/parsing.util';
import { RetrievalService, RetrievalResult } from './retrieval.service';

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
}

export interface SynthesisResponse {
  id: string;
  question: string;
  answer: string;
  agreement: string;
  disagreement: string;
  gaps: string;
  citations: { claimId: string; documentId: string; documentTitle: string }[];
  createdAt: Date;
  /** Only populated by the owner-only audit listing -- who asked this question. */
  askedBy?: string;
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

  async answer(question: string, userId: string, organizationId: string, canSeePrivate: boolean): Promise<SynthesisResponse> {
    const retrieval = await this.retrieval.retrieve(question, organizationId, canSeePrivate);

    // Lightweight gap heuristic: nothing retrieved at all -- don't let the model guess
    // from general knowledge, per the project's hard rule. Skip the LLM call entirely.
    if (retrieval.claims.length === 0) {
      const synthesis = await this.tenantPrisma.synthesis.create({
        data: {
          organizationId,
          userId,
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
      return this.toResponse(
        synthesis.id,
        question,
        NO_INFO_ANSWER,
        { agreement: '', disagreement: '', gaps: NO_INFO_GAPS_NOTE },
        [],
        synthesis.createdAt,
      );
    }

    const parsed = await this.runSynthesisLlm(question, retrieval);

    // Never fabricate citations: only accept indices that map to claims we actually retrieved.
    const citedClaims = parsed.citationIndices
      .filter((i) => Number.isInteger(i) && i >= 0 && i < retrieval.claims.length)
      .map((i) => retrieval.claims[i]);

    const gapsColumn: GapsColumn = { agreement: parsed.agreement, disagreement: parsed.disagreement, gaps: parsed.gaps };

    const synthesis = await this.tenantPrisma.synthesis.create({
      data: {
        organizationId,
        userId,
        question,
        answer: parsed.answer,
        gaps: gapsColumn satisfies GapsColumn as unknown as Prisma.InputJsonValue,
        citedClaims: citedClaims.map((c) => c.id),
      },
    });

    return this.toResponse(
      synthesis.id,
      question,
      parsed.answer,
      gapsColumn,
      citedClaims.map((c) => ({ claimId: c.id, documentId: c.documentId, documentTitle: c.documentTitle })),
      synthesis.createdAt,
    );
  }

  async findById(id: string, organizationId: string, canSeePrivate: boolean): Promise<SynthesisResponse> {
    const synthesis = await this.tenantPrisma.synthesis.findUnique({ where: orgScopedId(id, organizationId) });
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
    const visibleClaims = canSeePrivate ? claims : claims.filter((c) => !c.chunk.document.isPrivate);

    const gapsColumn = (synthesis.gaps as Partial<GapsColumn> | null) ?? {};

    return this.toResponse(
      synthesis.id,
      synthesis.question,
      synthesis.answer,
      { agreement: gapsColumn.agreement ?? '', disagreement: gapsColumn.disagreement ?? '', gaps: gapsColumn.gaps ?? '' },
      visibleClaims.map((c) => ({ claimId: c.id, documentId: c.chunk.documentId, documentTitle: c.chunk.document.title })),
      synthesis.createdAt,
    );
  }

  /** The caller's own past questions/answers -- an audit trail, not conversational memory. */
  async listHistory(userId: string, organizationId: string, canSeePrivate: boolean): Promise<SynthesisResponse[]> {
    const rows = await this.tenantPrisma.synthesis.findMany({
      where: { userId, organizationId },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_LIMIT,
    });
    return this.rowsToResponses(rows, canSeePrivate);
  }

  /** Owner-only audit view: every user's history within the caller's own org, with who asked each one. */
  async listAllHistory(organizationId: string, canSeePrivate: boolean): Promise<SynthesisResponse[]> {
    const rows = await this.tenantPrisma.synthesis.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_LIMIT,
      include: { user: { select: { email: true } } },
    });
    return this.rowsToResponses(rows, canSeePrivate);
  }

  // Shared by both listing methods -- batches the citation lookup across all rows in one
  // query instead of one claim.findMany() per row.
  private async rowsToResponses(
    rows: (Synthesis & { user?: { email: string } | null })[],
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
    const visibleClaims = canSeePrivate ? claims : claims.filter((c) => !c.chunk.document.isPrivate);
    const claimsById = new Map(visibleClaims.map((c) => [c.id, c]));

    return rows.map((synthesis) => {
      const gapsColumn = (synthesis.gaps as Partial<GapsColumn> | null) ?? {};
      const citations = synthesis.citedClaims
        .map((id) => claimsById.get(id))
        .filter((c): c is NonNullable<typeof c> => !!c)
        .map((c) => ({ claimId: c.id, documentId: c.chunk.documentId, documentTitle: c.chunk.document.title }));

      const response = this.toResponse(
        synthesis.id,
        synthesis.question,
        synthesis.answer,
        { agreement: gapsColumn.agreement ?? '', disagreement: gapsColumn.disagreement ?? '', gaps: gapsColumn.gaps ?? '' },
        citations,
        synthesis.createdAt,
      );
      return synthesis.user?.email ? { ...response, askedBy: synthesis.user.email } : response;
    });
  }

  private async runSynthesisLlm(question: string, retrieval: RetrievalResult): Promise<SynthesisLlmResponse> {
    try {
      const systemPrompt = await this.prompts.getOrCreate(SYNTHESIZE_PROMPT_NAME, SYNTHESIZE_SYSTEM_PROMPT);
      const userMessage = this.buildUserMessage(question, retrieval);
      const raw = await this.llm.complete(systemPrompt, userMessage);
      return this.parseResponse(raw);
    } catch (err) {
      this.logger.warn(`Synthesis LLM call failed: ${(err as Error).message}`);
      return {
        answer: 'Unable to generate a synthesis at this time due to an internal error. Please try again.',
        agreement: '',
        disagreement: '',
        gaps: 'Synthesis generation failed before an answer could be produced.',
        citationIndices: [],
      };
    }
  }

  private buildUserMessage(question: string, retrieval: RetrievalResult): string {
    const claimList = retrieval.claims
      .map((c, i) => `${i}. [Document: "${c.documentTitle}"] ${c.subject} -- ${c.predicate} --> ${c.object} (source: "${c.text}")`)
      .join('\n');
    const relationshipList =
      retrieval.relationships.length > 0
        ? retrieval.relationships.map((r) => `- ${r.fromName} --${r.label}--> ${r.toName}`).join('\n')
        : '(none)';
    const contradictionList =
      retrieval.contradictions.length > 0
        ? retrieval.contradictions.map((c) => `- Concerning "${c.conceptName}": ${c.explanation}`).join('\n')
        : '(none)';

    return `Question: ${question}\n\nRetrieved claims:\n${claimList}\n\nRelated concept relationships:\n${relationshipList}\n\nKnown contradictions among retrieved concepts:\n${contradictionList}`;
  }

  // Defensive parsing, same conventions as the rest of the extraction pipeline.
  private parseResponse(raw: string): SynthesisLlmResponse {
    const parsed: unknown = JSON.parse(stripCodeFences(raw));
    if (typeof parsed !== 'object' || parsed === null) throw new Error('Synthesis response was not a JSON object');
    const obj = parsed as Record<string, unknown>;
    return {
      answer: typeof obj.answer === 'string' ? obj.answer : '',
      agreement: typeof obj.agreement === 'string' ? obj.agreement : '',
      disagreement: typeof obj.disagreement === 'string' ? obj.disagreement : '',
      gaps: typeof obj.gaps === 'string' ? obj.gaps : '',
      citationIndices: Array.isArray(obj.citationIndices) ? obj.citationIndices.filter((x): x is number => typeof x === 'number') : [],
    };
  }

  private toResponse(
    id: string,
    question: string,
    answer: string,
    gapsColumn: GapsColumn,
    citations: { claimId: string; documentId: string; documentTitle: string }[],
    createdAt: Date,
  ): SynthesisResponse {
    return {
      id,
      question,
      answer,
      agreement: gapsColumn.agreement,
      disagreement: gapsColumn.disagreement,
      gaps: gapsColumn.gaps,
      citations,
      createdAt,
    };
  }
}
