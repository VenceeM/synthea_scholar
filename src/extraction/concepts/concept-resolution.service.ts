import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TENANT_PRISMA } from '../../prisma/prisma.module';
import type { TenantPrismaClient } from '../../prisma/prisma.module';
import { EmbeddingService } from '../../ingestion/embedding/embedding.service';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';
import {
  RESOLVE_CONCEPT_PROMPT_NAME,
  RESOLVE_CONCEPT_SYSTEM_PROMPT,
} from '../prompts/prompt-texts';
import { stripCodeFences } from '../parsing.util';
import { ConceptEmbeddingRepository } from './concept-embedding.repository';

// Cosine-distance thresholds, empirically unvalidated -- tune with real data. Note these were
// picked against qwen3-embedding:8b's embedding space; switching EMBEDDING_PROVIDER changes the
// space entirely, so re-check these if merge quality looks off after a provider change.
const EXACT_MATCH_DISTANCE = 0.05; // near-identical embedding: reuse without an LLM call
const CANDIDATE_DISTANCE = 0.35; // worth asking the LLM to confirm a merge

// Bare/generic self-referential terms that are extremely likely to appear verbatim across
// unrelated documents (boilerplate like "this document establishes...", "exceptions must be
// approved by..."). Two literal "document" mentions from different documents embed almost
// identically regardless of what they actually refer to, so an EXACT_MATCH_DISTANCE hit here
// is not trustworthy evidence of a genuine same-concept match -- confirmed against real
// ingestion data where this was the single largest source of false cross-document
// contradictions (see CLAUDE.md's "don't over-merge concepts" hard rule). These are routed
// through the LLM merge decision (with document context) instead of auto-merging on distance.
const GENERIC_MENTION_PATTERN =
  /^(this |the )?(document|it|policy|exceptions?|scope|review date|next scheduled review date)$/i;

function isGenericMention(text: string): boolean {
  return GENERIC_MENTION_PATTERN.test(text.trim());
}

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
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly embedding: EmbeddingService,
    private readonly conceptEmbeddingRepo: ConceptEmbeddingRepository,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
  ) {}

  /** For every claim in the document, resolve subject/object strings to Concepts and link via ConceptClaim. */
  async resolveConceptsForDocument(
    documentId: string,
    organizationId: string,
  ): Promise<{ claimsProcessed: number }> {
    // tenantPrisma, not the plain client -- Document is tenant-scoped, and organizationId is
    // already available here, so there's no reason to bypass the tenant-scope extension's
    // safety net even though documentId currently only ever comes from trusted pipeline data.
    const document = await this.tenantPrisma.document.findUniqueOrThrow({
      where: { id: documentId, organizationId },
      select: { title: true },
    });
    const allClaims = await this.prisma.claim.findMany({
      where: { chunk: { documentId } },
    });

    // Idempotent on retry: a claim that already has both its subject and object ConceptClaim
    // links is skipped entirely rather than re-resolved. linkConceptClaim's upsert already
    // guarantees exactly one link per (claim, role), but resolveOrCreateConcept's LLM merge
    // decision is not guaranteed deterministic between passes -- re-running it on an
    // already-linked claim can return a *different* concept id than before, and the upsert
    // would then silently repoint the link to it, leaving a stale alias on the original
    // concept (a quiet split, not a duplicate row, so it's easy to miss). Skipping avoids the
    // non-determinism instead of trying to detect it after the fact.
    const existingLinks = await this.prisma.conceptClaim.findMany({
      where: { claimId: { in: allClaims.map((c) => c.id) } },
      select: { claimId: true, role: true },
    });
    const linkedRolesByClaim = new Map<string, Set<string>>();
    for (const link of existingLinks) {
      const roles = linkedRolesByClaim.get(link.claimId) ?? new Set<string>();
      roles.add(link.role);
      linkedRolesByClaim.set(link.claimId, roles);
    }
    const claims = allClaims.filter(
      (c) => (linkedRolesByClaim.get(c.id)?.size ?? 0) < 2,
    );
    if (claims.length < allClaims.length) {
      this.logger.warn(
        `Skipping concept resolution for ${allClaims.length - claims.length} already-linked claim(s) in document ${documentId}`,
      );
    }

    // Embedding is a pure function of text -- it doesn't depend on which concepts exist yet,
    // so every claim's subject/object text can be embedded in one batch up front instead of
    // one at a time (previously 2 separate provider calls per claim; a local Ollama run of
    // ~8 claims meant ~16 sequential HTTP round-trips just for this step). The resolution
    // logic below (DB candidate search, LLM merge decision, concept creation) still runs
    // sequentially per claim, so a concept created while resolving an earlier claim in this
    // same document is still visible to a later claim's candidate search -- only the
    // embedding call itself is batched, not the resolution order.
    const texts = claims.flatMap((c) => [c.subject, c.object]);
    const embeddings =
      texts.length > 0 ? await this.embedding.embedTexts(texts) : [];

    for (let i = 0; i < claims.length; i++) {
      const claim = claims[i];
      const subjectEmbedding = embeddings[i * 2];
      const objectEmbedding = embeddings[i * 2 + 1];
      const subjectConceptId = await this.resolveOrCreateConcept(
        claim.subject,
        subjectEmbedding,
        organizationId,
        document.title,
      );
      const objectConceptId = await this.resolveOrCreateConcept(
        claim.object,
        objectEmbedding,
        organizationId,
        document.title,
      );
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
  async buildRelationshipsForDocument(
    documentId: string,
    organizationId: string,
  ): Promise<{ relationshipsBuilt: number }> {
    const claims = await this.prisma.claim.findMany({
      where: { chunk: { documentId } },
      include: { concepts: true },
    });
    let count = 0;
    for (const claim of claims) {
      const subjectLink = claim.concepts.find((c) => c.role === 'subject');
      const objectLink = claim.concepts.find((c) => c.role === 'object');
      if (!subjectLink || !objectLink) continue;
      await this.upsertRelationship(
        subjectLink.conceptId,
        objectLink.conceptId,
        claim.predicate,
        claim.id,
        organizationId,
      );
      count++;
    }
    return { relationshipsBuilt: count };
  }

  private async findCandidates(
    embedding: number[],
    organizationId: string,
  ): Promise<ConceptCandidate[]> {
    const vectorLiteral = `[${embedding.join(',')}]`;
    return this.prisma.$queryRawUnsafe<ConceptCandidate[]>(
      `SELECT id, name, aliases, (embedding <=> $1::vector) AS distance
       FROM "Concept" WHERE embedding IS NOT NULL AND "organizationId" = $2
       ORDER BY embedding <=> $1::vector ASC LIMIT 5`,
      vectorLiteral,
      organizationId,
    );
  }

  // Takes a precomputed embedding rather than embedding `text` itself -- the caller
  // (resolveConceptsForDocument) batches every claim's subject/object embeddings into one
  // provider call up front; this only does the (cheap, local) DB candidate search per text.
  private async resolveOrCreateConcept(
    text: string,
    embedding: number[],
    organizationId: string,
    documentTitle: string,
  ): Promise<string> {
    const candidates = await this.findCandidates(embedding, organizationId);

    // A generic/self-referential mention (bare "document", "exceptions", etc.) never gets the
    // free auto-merge, no matter how close the embedding distance is -- two unrelated
    // documents' identical boilerplate wording is exactly the case this distance-only check
    // can't tell apart. Fall through to the LLM merge decision instead, which at least gets
    // document-title context to judge with.
    if (
      !isGenericMention(text) &&
      candidates.length > 0 &&
      Number(candidates[0].distance) <= EXACT_MATCH_DISTANCE
    ) {
      // Record the mention as an alias even on the fast path -- otherwise a merge here is
      // silent: e.g. two claims phrased "45 degrees Celsius under normal load conditions" and
      // "60 degrees Celsius under normal load conditions" are close enough in embedding space
      // to auto-merge, and without this the concept's name stays frozen on whichever value was
      // seen first, silently hiding that a different value merged into it later.
      await this.addAliasIfMissing(
        candidates[0].id,
        text,
        candidates[0].aliases,
        organizationId,
      );
      return candidates[0].id;
    }

    const nearCandidates = candidates.filter(
      (c) => Number(c.distance) <= CANDIDATE_DISTANCE,
    );
    if (nearCandidates.length > 0) {
      const decision = await this.askMergeDecision(
        text,
        nearCandidates,
        documentTitle,
      );
      if (decision.same) {
        const target =
          nearCandidates.find((c) => c.name === decision.matchedName) ??
          nearCandidates[0];
        await this.addAliasIfMissing(
          target.id,
          text,
          target.aliases,
          organizationId,
        );
        return target.id;
      }
    }

    return this.createOrReuseConcept(text, embedding, organizationId);
  }

  // A concept with this exact name can already exist but be unreachable via findCandidates --
  // e.g. its embedding column was nulled out by an embedding-dimension migration. Rather than
  // crash on the (organizationId, name) unique constraint, adopt the existing row and refresh
  // its embedding, which also "heals" it back into similarity search for future resolutions.
  private async createOrReuseConcept(
    text: string,
    embedding: number[],
    organizationId: string,
  ): Promise<string> {
    try {
      const concept = await this.tenantPrisma.concept.create({
        data: { name: text, aliases: [], organizationId },
      });
      await this.conceptEmbeddingRepo.writeEmbedding(concept.id, embedding);
      return concept.id;
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await this.tenantPrisma.concept.findUniqueOrThrow({
          where: { organizationId_name: { organizationId, name: text } },
        });
        await this.conceptEmbeddingRepo.writeEmbedding(existing.id, embedding);
        return existing.id;
      }
      throw err;
    }
  }

  private async addAliasIfMissing(
    conceptId: string,
    alias: string,
    existingAliases: string[],
    organizationId: string,
  ): Promise<void> {
    if (existingAliases.includes(alias) || alias === existingAliases[0]) return;
    await this.tenantPrisma.concept.update({
      where: { id: conceptId, organizationId },
      data: { aliases: { push: alias } },
    });
  }

  // Upsert on (claimId, role): idempotent on retry, and guarantees exactly one subject
  // and one object link per claim, which buildRelationshipsForDocument relies on. Not
  // org-scoped: ConceptClaim has no organizationId of its own (inherits via Concept/Claim,
  // both of which are already resolved/scoped by the time this is called).
  private async linkConceptClaim(
    conceptId: string,
    claimId: string,
    role: 'subject' | 'object',
  ): Promise<void> {
    await this.prisma.conceptClaim.upsert({
      where: { claimId_role: { claimId, role } },
      update: { conceptId },
      create: { conceptId, claimId, role },
    });
  }

  private async upsertRelationship(
    fromId: string,
    toId: string,
    label: string,
    claimId: string,
    organizationId: string,
  ): Promise<void> {
    const existing = await this.tenantPrisma.relationship.findFirst({
      where: { fromId, toId, label, organizationId },
    });
    if (existing) {
      if (!existing.sourceClaims.includes(claimId)) {
        await this.tenantPrisma.relationship.update({
          where: { id: existing.id, organizationId },
          data: { sourceClaims: { push: claimId } },
        });
      }
      return;
    }
    await this.tenantPrisma.relationship.create({
      data: { fromId, toId, label, sourceClaims: [claimId], organizationId },
    });
  }

  // Fail safe on any error or ambiguous response: don't merge. Over-merging distinct
  // concepts is worse than leaving near-duplicates separate (see project hard rule).
  private async askMergeDecision(
    mention: string,
    candidates: ConceptCandidate[],
    documentTitle: string,
  ): Promise<MergeDecision> {
    try {
      const systemPrompt = await this.prompts.getOrCreate(
        RESOLVE_CONCEPT_PROMPT_NAME,
        RESOLVE_CONCEPT_SYSTEM_PROMPT,
      );
      const candidateList = candidates
        .map(
          (c) =>
            `- "${c.name}"${c.aliases.length ? ` (aliases: ${c.aliases.join(', ')})` : ''}`,
        )
        .join('\n');
      const userMessage = `New mention: "${mention}" (from document: "${documentTitle}")\n\nExisting candidate concepts:\n${candidateList}`;

      return await this.llm.completeJson(systemPrompt, userMessage, (raw) => {
        const parsed: unknown = JSON.parse(stripCodeFences(raw));
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          typeof (parsed as Record<string, unknown>).same !== 'boolean'
        ) {
          throw new Error(
            'Concept merge decision response was not a valid JSON object with a boolean "same" field',
          );
        }
        const obj = parsed as Record<string, unknown>;
        return {
          same: obj.same as boolean,
          matchedName:
            typeof obj.matchedName === 'string' ? obj.matchedName : undefined,
        };
      });
    } catch (err) {
      this.logger.warn(
        `Concept merge decision failed, defaulting to no-merge: ${(err as Error).message}`,
      );
      return { same: false };
    }
  }
}
