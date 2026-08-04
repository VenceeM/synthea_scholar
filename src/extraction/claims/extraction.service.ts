import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';
import {
  EXTRACT_CLAIMS_PROMPT_NAME,
  EXTRACT_CLAIMS_SYSTEM_PROMPT,
} from '../prompts/prompt-texts';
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
    // Idempotent on retry, same convention as BuildRelationships/DetectContradictions
    // (find-or-skip rather than find-or-recreate): unlike ChunkDocument, a plain
    // delete-then-recreate isn't safe here once downstream stages have run, since Claim rows
    // may already have ConceptClaim links (FK-enforced) and Contradiction/Relationship
    // references by the time a stage gets manually re-run on an already-processed document.
    // Without this guard, re-running ExtractClaims silently duplicates every claim for the
    // chunk (confirmed: this happened to a real document and required manual cleanup).
    const existingCount = await this.prisma.claim.count({ where: { chunkId } });
    if (existingCount > 0) {
      this.logger.warn(
        `Skipping claim extraction for chunk ${chunkId} -- ${existingCount} claim(s) already exist`,
      );
      return existingCount;
    }

    const chunk = await this.prisma.chunk.findUniqueOrThrow({
      where: { id: chunkId },
      include: { document: true },
    });
    const systemPrompt = await this.prompts.getOrCreate(
      EXTRACT_CLAIMS_PROMPT_NAME,
      EXTRACT_CLAIMS_SYSTEM_PROMPT,
    );

    // The document title is included so the model can resolve self-referential subjects
    // ("this document", "it", bare "exceptions"/"scope") to the specific policy instead of a
    // generic term -- otherwise unrelated documents' boilerplate gets extracted with identical
    // generic subjects and later gets merged into one Concept, manufacturing false
    // cross-document contradictions (see prompt-texts.ts EXTRACT_CLAIMS_SYSTEM_PROMPT).
    const userMessage = `Document: "${chunk.document.title}"\n\n${chunk.content}`;
    const claims = await this.llm
      .completeJson(systemPrompt, userMessage, (raw) =>
        this.parseClaimsOrThrow(raw),
      )
      .catch((err: Error) => {
        this.logger.warn(
          `Claim extraction failed for chunk ${chunkId} after retries: ${err.message}`,
        );
        return [];
      });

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

  // Throws on malformed JSON so LlmService.completeJson can retry with a fresh completion --
  // weaker/local models occasionally emit broken syntax that a re-sample fixes. The call site
  // still degrades to 0 claims (never fails the whole ingestion stage) once retries are exhausted.
  private parseClaimsOrThrow(raw: string): ExtractedClaim[] {
    const parsed: unknown = JSON.parse(stripCodeFences(raw));
    if (!Array.isArray(parsed))
      throw new Error('Claim extraction response was not a JSON array');
    return parsed.filter(isExtractedClaim);
  }
}
