import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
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

interface ContradictionDecision {
  claimAIndex: number;
  claimBIndex: number;
  explanation: string;
}

function isContradictionDecision(value: unknown): value is ContradictionDecision {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.claimAIndex === 'number' && typeof v.claimBIndex === 'number' && typeof v.explanation === 'string';
}

@Injectable()
export class ContradictionService {
  private readonly logger = new Logger(ContradictionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
  ) {}

  /** Compares this concept's subject-role claims across documents and writes any genuine Contradiction rows found. */
  async detectForConcept(conceptId: string): Promise<number> {
    const conceptClaims = await this.prisma.conceptClaim.findMany({
      where: { conceptId, role: 'subject' },
      include: { claim: { include: { chunk: { include: { document: true } } } } },
    });

    const claims: ClaimForComparison[] = conceptClaims.map((cc) => cc.claim);
    const distinctDocumentIds = new Set(claims.map((c) => c.chunk.documentId));
    if (claims.length < 2 || distinctDocumentIds.size < 2) return 0;

    const concept = await this.prisma.concept.findUniqueOrThrow({ where: { id: conceptId } });
    const decisions = await this.askForContradictions(concept.name, claims);

    let created = 0;
    for (const decision of decisions) {
      const claimA = claims[decision.claimAIndex];
      const claimB = claims[decision.claimBIndex];
      if (!claimA || !claimB || claimA.id === claimB.id) continue;
      if (await this.createContradictionIfNew(conceptId, claimA.id, claimB.id, decision.explanation)) {
        created++;
      }
    }
    return created;
  }

  private async createContradictionIfNew(
    conceptId: string,
    claimAId: string,
    claimBId: string,
    explanation: string,
  ): Promise<boolean> {
    const existing = await this.prisma.contradiction.findFirst({
      where: {
        conceptId,
        OR: [
          { claimAId, claimBId },
          { claimAId: claimBId, claimBId: claimAId },
        ],
      },
    });
    if (existing) return false;

    await this.prisma.contradiction.create({
      data: { conceptId, claimAId, claimBId, explanation, status: 'open' },
    });
    return true;
  }

  // Defensive parsing, same conventions as claim extraction. Any failure yields zero
  // contradictions rather than crashing the stage -- a missed comparison is recoverable.
  private async askForContradictions(conceptName: string, claims: ClaimForComparison[]): Promise<ContradictionDecision[]> {
    try {
      const systemPrompt = await this.prompts.getOrCreate(
        DETECT_CONTRADICTIONS_PROMPT_NAME,
        DETECT_CONTRADICTIONS_SYSTEM_PROMPT,
      );
      const claimList = claims
        .map((c, i) => `${i}. [Document: "${c.chunk.document.title}"] ${c.subject} -- ${c.predicate} --> ${c.object} (source: "${c.text}")`)
        .join('\n');
      const userMessage = `Claims about "${conceptName}":\n${claimList}`;

      const raw = await this.llm.complete(systemPrompt, userMessage);
      const parsed: unknown = JSON.parse(stripCodeFences(raw));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isContradictionDecision);
    } catch (err) {
      this.logger.warn(`Contradiction comparison failed for concept "${conceptName}": ${(err as Error).message}`);
      return [];
    }
  }
}
