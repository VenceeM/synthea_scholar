import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';
import { EXTRACT_CLAIMS_PROMPT_NAME, EXTRACT_CLAIMS_SYSTEM_PROMPT } from '../prompts/prompt-texts';
import { stripCodeFences } from '../parsing.util';

interface ExtractedClaim {
  subject: string;
  predicate: string;
  object: string;
  text: string;
  confidence: number;
}

function isExtractedClaim(value: unknown): value is ExtractedClaim {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.subject === 'string' &&
    typeof v.predicate === 'string' &&
    typeof v.object === 'string' &&
    typeof v.text === 'string' &&
    typeof v.confidence === 'number'
  );
}

@Injectable()
export class ExtractionService {
  private readonly logger = new Logger(ExtractionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
  ) {}

  /** Extracts claims for one chunk and writes Claim rows. Returns the number of claims written. */
  async extractClaims(chunkId: string): Promise<number> {
    const chunk = await this.prisma.chunk.findUniqueOrThrow({ where: { id: chunkId } });
    const systemPrompt = await this.prompts.getOrCreate(EXTRACT_CLAIMS_PROMPT_NAME, EXTRACT_CLAIMS_SYSTEM_PROMPT);

    const raw = await this.llm.complete(systemPrompt, chunk.content);
    const claims = this.parseClaims(raw);

    if (claims.length > 0) {
      await this.prisma.claim.createMany({
        data: claims.map((c) => ({
          chunkId,
          subject: c.subject,
          predicate: c.predicate,
          object: c.object,
          text: c.text,
          confidence: c.confidence,
        })),
      });
    }
    return claims.length;
  }

  // Defensive: strict-JSON prompts still occasionally get wrapped in fences or malformed.
  // Never let a bad response fail the whole ingestion stage -- a chunk with 0 claims is normal.
  private parseClaims(raw: string): ExtractedClaim[] {
    try {
      const parsed: unknown = JSON.parse(stripCodeFences(raw));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isExtractedClaim);
    } catch (err) {
      this.logger.warn(`Failed to parse claim extraction response as JSON: ${(err as Error).message}`);
      return [];
    }
  }
}
