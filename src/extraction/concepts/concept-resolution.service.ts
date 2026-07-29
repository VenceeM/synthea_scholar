import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EmbeddingService } from '../../ingestion/embedding/embedding.service';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';
import { RESOLVE_CONCEPT_PROMPT_NAME, RESOLVE_CONCEPT_SYSTEM_PROMPT } from '../prompts/prompt-texts';
import { stripCodeFences } from '../parsing.util';
import { ConceptEmbeddingRepository } from './concept-embedding.repository';

// Cosine-distance thresholds, empirically unvalidated -- tune with real data. Note these were
// picked against qwen3-embedding:8b's embedding space; switching EMBEDDING_PROVIDER changes the
// space entirely, so re-check these if merge quality looks off after a provider change.
const EXACT_MATCH_DISTANCE = 0.05; // near-identical embedding: reuse without an LLM call
const CANDIDATE_DISTANCE = 0.35; // worth asking the LLM to confirm a merge

interface ConceptCandidate {
  id: string;
  name: string;
  aliases: string[];
  distance: number;
}

interface MergeDecision {
  same: boolean;
  matchedName?: string;
}

@Injectable()
export class ConceptResolutionService {
  private readonly logger = new Logger(ConceptResolutionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly embedding: EmbeddingService,
    private readonly conceptEmbeddingRepo: ConceptEmbeddingRepository,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
  ) {}

  /** For every claim in the document, resolve subject/object strings to Concepts and link via ConceptClaim. */
  async resolveConceptsForDocument(documentId: string): Promise<{ claimsProcessed: number }> {
    const claims = await this.prisma.claim.findMany({ where: { chunk: { documentId } } });
    for (const claim of claims) {
      const subjectConceptId = await this.resolveOrCreateConcept(claim.subject);
      const objectConceptId = await this.resolveOrCreateConcept(claim.object);
      await this.linkConceptClaim(subjectConceptId, claim.id, 'subject');
      await this.linkConceptClaim(objectConceptId, claim.id, 'object');
    }
    return { claimsProcessed: claims.length };
  }

  /**
   * Builds directional Relationship rows from the ConceptClaim links ResolveConcepts already
   * created -- reads the authoritative resolved concept per role rather than re-deriving it,
   * since a fresh embedding lookup can disagree with an earlier LLM-confirmed merge.
   */
  async buildRelationshipsForDocument(documentId: string): Promise<{ relationshipsBuilt: number }> {
    const claims = await this.prisma.claim.findMany({
      where: { chunk: { documentId } },
      include: { concepts: true },
    });
    let count = 0;
    for (const claim of claims) {
      const subjectLink = claim.concepts.find((c) => c.role === 'subject');
      const objectLink = claim.concepts.find((c) => c.role === 'object');
      if (!subjectLink || !objectLink) continue;
      await this.upsertRelationship(subjectLink.conceptId, objectLink.conceptId, claim.predicate, claim.id);
      count++;
    }
    return { relationshipsBuilt: count };
  }

  private async findCandidates(text: string): Promise<{ candidates: ConceptCandidate[]; embedding: number[] }> {
    const [embedding] = await this.embedding.embedTexts([text]);
    const vectorLiteral = `[${embedding.join(',')}]`;
    const candidates = await this.prisma.$queryRawUnsafe<ConceptCandidate[]>(
      `SELECT id, name, aliases, (embedding <=> $1::vector) AS distance
       FROM "Concept" WHERE embedding IS NOT NULL
       ORDER BY embedding <=> $1::vector ASC LIMIT 5`,
      vectorLiteral,
    );
    return { candidates, embedding };
  }

  private async resolveOrCreateConcept(text: string): Promise<string> {
    const { candidates, embedding } = await this.findCandidates(text);

    if (candidates.length > 0 && Number(candidates[0].distance) <= EXACT_MATCH_DISTANCE) {
      return candidates[0].id;
    }

    const nearCandidates = candidates.filter((c) => Number(c.distance) <= CANDIDATE_DISTANCE);
    if (nearCandidates.length > 0) {
      const decision = await this.askMergeDecision(text, nearCandidates);
      if (decision.same) {
        const target = nearCandidates.find((c) => c.name === decision.matchedName) ?? nearCandidates[0];
        await this.addAliasIfMissing(target.id, text, target.aliases);
        return target.id;
      }
    }

    return this.createOrReuseConcept(text, embedding);
  }

  // A concept with this exact name can already exist but be unreachable via findCandidates --
  // e.g. its embedding column was nulled out by an embedding-dimension migration. Rather than
  // crash on the name's unique constraint, adopt the existing row and refresh its embedding,
  // which also "heals" it back into similarity search for future resolutions.
  private async createOrReuseConcept(text: string, embedding: number[]): Promise<string> {
    try {
      const concept = await this.prisma.concept.create({ data: { name: text, aliases: [] } });
      await this.conceptEmbeddingRepo.writeEmbedding(concept.id, embedding);
      return concept.id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await this.prisma.concept.findUniqueOrThrow({ where: { name: text } });
        await this.conceptEmbeddingRepo.writeEmbedding(existing.id, embedding);
        return existing.id;
      }
      throw err;
    }
  }

  private async addAliasIfMissing(conceptId: string, alias: string, existingAliases: string[]): Promise<void> {
    if (existingAliases.includes(alias) || alias === existingAliases[0]) return;
    await this.prisma.concept.update({ where: { id: conceptId }, data: { aliases: { push: alias } } });
  }

  // Upsert on (claimId, role): idempotent on retry, and guarantees exactly one subject
  // and one object link per claim, which buildRelationshipsForDocument relies on.
  private async linkConceptClaim(conceptId: string, claimId: string, role: 'subject' | 'object'): Promise<void> {
    await this.prisma.conceptClaim.upsert({
      where: { claimId_role: { claimId, role } },
      update: { conceptId },
      create: { conceptId, claimId, role },
    });
  }

  private async upsertRelationship(fromId: string, toId: string, label: string, claimId: string): Promise<void> {
    const existing = await this.prisma.relationship.findFirst({ where: { fromId, toId, label } });
    if (existing) {
      if (!existing.sourceClaims.includes(claimId)) {
        await this.prisma.relationship.update({
          where: { id: existing.id },
          data: { sourceClaims: { push: claimId } },
        });
      }
      return;
    }
    await this.prisma.relationship.create({ data: { fromId, toId, label, sourceClaims: [claimId] } });
  }

  // Fail safe on any error or ambiguous response: don't merge. Over-merging distinct
  // concepts is worse than leaving near-duplicates separate (see project hard rule).
  private async askMergeDecision(mention: string, candidates: ConceptCandidate[]): Promise<MergeDecision> {
    try {
      const systemPrompt = await this.prompts.getOrCreate(RESOLVE_CONCEPT_PROMPT_NAME, RESOLVE_CONCEPT_SYSTEM_PROMPT);
      const candidateList = candidates
        .map((c) => `- "${c.name}"${c.aliases.length ? ` (aliases: ${c.aliases.join(', ')})` : ''}`)
        .join('\n');
      const userMessage = `New mention: "${mention}"\n\nExisting candidate concepts:\n${candidateList}`;

      const raw = await this.llm.complete(systemPrompt, userMessage);
      const parsed: unknown = JSON.parse(stripCodeFences(raw));
      if (typeof parsed !== 'object' || parsed === null || typeof (parsed as Record<string, unknown>).same !== 'boolean') {
        return { same: false };
      }
      const obj = parsed as Record<string, unknown>;
      return {
        same: obj.same as boolean,
        matchedName: typeof obj.matchedName === 'string' ? obj.matchedName : undefined,
      };
    } catch (err) {
      this.logger.warn(`Concept merge decision failed, defaulting to no-merge: ${(err as Error).message}`);
      return { same: false };
    }
  }
}
