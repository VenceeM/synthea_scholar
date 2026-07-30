import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { EmbeddingService } from '../ingestion/embedding/embedding.service';

const TOP_N_CHUNKS = 8;

export interface RetrievedClaim {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  text: string;
  documentId: string;
  documentTitle: string;
}

export interface RetrievedRelationship {
  fromName: string;
  label: string;
  toName: string;
}

export interface RetrievedContradiction {
  conceptName: string;
  explanation: string;
  claimAId: string;
  claimBId: string;
}

export interface RetrievalResult {
  chunkCount: number;
  claims: RetrievedClaim[];
  concepts: { id: string; name: string }[];
  relationships: RetrievedRelationship[];
  contradictions: RetrievedContradiction[];
}

@Injectable()
export class RetrievalService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly embedding: EmbeddingService,
  ) {}

  async retrieve(question: string, organizationId: string, canSeePrivate: boolean): Promise<RetrievalResult> {
    const [queryEmbedding] = await this.embedding.embedTexts([question]);
    const vectorLiteral = `[${queryEmbedding.join(',')}]`;

    // Chunk has no organizationId of its own -- join through Document since it's the
    // parent that owns tenancy. This is the single highest-value scoping fix in the whole
    // pipeline: without it, one org's /query could retrieve and cite another org's claims.
    // Same join also enforces document privacy: a caller who can't see private documents
    // (canSeePrivate=false) never gets a private document's chunks back from this search.
    const topChunks = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT c.id FROM "Chunk" c
       JOIN "Document" d ON d.id = c."documentId"
       WHERE c.embedding IS NOT NULL AND d."organizationId" = $2 AND (d."isPrivate" = false OR $4 = true)
       ORDER BY c.embedding <=> $1::vector ASC LIMIT $3`,
      vectorLiteral,
      organizationId,
      TOP_N_CHUNKS,
      canSeePrivate,
    );
    const chunkIds = topChunks.map((c) => c.id);
    if (chunkIds.length === 0) {
      return { chunkCount: 0, claims: [], concepts: [], relationships: [], contradictions: [] };
    }

    const claimRows = await this.prisma.claim.findMany({
      where: {
        chunkId: { in: chunkIds },
        chunk: { document: { organizationId, isPrivate: canSeePrivate ? undefined : false } },
      },
      include: { chunk: { include: { document: true } }, concepts: true },
    });

    const claims: RetrievedClaim[] = claimRows.map((c) => ({
      id: c.id,
      subject: c.subject,
      predicate: c.predicate,
      object: c.object,
      text: c.text,
      documentId: c.chunk.documentId,
      documentTitle: c.chunk.document.title,
    }));

    const conceptIds = [...new Set(claimRows.flatMap((c) => c.concepts.map((cc) => cc.conceptId)))];

    const concepts =
      conceptIds.length > 0
        ? await this.tenantPrisma.concept.findMany({ where: { id: { in: conceptIds }, organizationId } })
        : [];

    const relationshipRows =
      conceptIds.length > 0
        ? await this.tenantPrisma.relationship.findMany({
            where: { organizationId, OR: [{ fromId: { in: conceptIds } }, { toId: { in: conceptIds } }] },
            include: { from: true, to: true },
          })
        : [];
    const relationships: RetrievedRelationship[] = relationshipRows.map((r) => ({
      fromName: r.from.name,
      label: r.label,
      toName: r.to.name,
    }));

    const contradictionRows =
      conceptIds.length > 0
        ? await this.tenantPrisma.contradiction.findMany({
            where: { conceptId: { in: conceptIds }, status: 'open', organizationId },
          })
        : [];
    const contradictions: RetrievedContradiction[] = contradictionRows.map((c) => ({
      conceptName: concepts.find((x) => x.id === c.conceptId)?.name ?? 'unknown concept',
      explanation: c.explanation ?? '',
      claimAId: c.claimAId,
      claimBId: c.claimBId,
    }));

    return {
      chunkCount: chunkIds.length,
      claims,
      concepts: concepts.map((c) => ({ id: c.id, name: c.name })),
      relationships,
      contradictions,
    };
  }

  /**
   * Knowledge Gaps "Recommended Documents": the closest documents to a gap's question by
   * embedding distance, even though none of them fully answered it originally -- no
   * threshold beyond top-N, same convention as retrieve(). Grouped by document (MIN distance
   * across its chunks) rather than returning individual chunks.
   */
  async suggestDocuments(
    question: string,
    organizationId: string,
    canSeePrivate: boolean,
    limit: number,
  ): Promise<{ id: string; title: string; distance: number }[]> {
    const [queryEmbedding] = await this.embedding.embedTexts([question]);
    const vectorLiteral = `[${queryEmbedding.join(',')}]`;

    // Same by-hand org + privacy scoping as retrieve() above -- raw SQL bypasses the Prisma
    // tenant-scope extension entirely, so this must be replicated exactly here too.
    return this.prisma.$queryRawUnsafe<{ id: string; title: string; distance: number }[]>(
      `SELECT d.id, d.title, MIN(c.embedding <=> $1::vector) AS distance
       FROM "Chunk" c
       JOIN "Document" d ON d.id = c."documentId"
       WHERE c.embedding IS NOT NULL AND d."organizationId" = $2 AND (d."isPrivate" = false OR $4 = true)
       GROUP BY d.id, d.title
       ORDER BY distance ASC LIMIT $3`,
      vectorLiteral,
      organizationId,
      limit,
      canSeePrivate,
    );
  }
}
