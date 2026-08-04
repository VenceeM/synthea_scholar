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

export interface RetrievedClaimRef {
  id: string;
  text: string;
  documentId: string;
  documentTitle: string;
  isPrivate: boolean;
}

export interface RetrievedContradiction {
  id: string;
  conceptName: string;
  explanation: string;
  severity: string | null;
  claimA: RetrievedClaimRef;
  claimB: RetrievedClaimRef;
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

  async retrieve(
    question: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<RetrievalResult> {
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

    // Pure embedding rank can push an explicitly-named document out of the top-N when the
    // corpus has many near-duplicate documents (e.g. templated policy docs whose embeddings
    // cluster tightly) -- if the question names a document by its exact title, pull its
    // chunks in regardless of where they land in the vector ranking.
    const namedDocumentChunkIds = await this.findChunkIdsForNamedDocuments(
      question,
      organizationId,
      canSeePrivate,
    );

    const chunkIds = [
      ...new Set([...topChunks.map((c) => c.id), ...namedDocumentChunkIds]),
    ];
    if (chunkIds.length === 0) {
      return {
        chunkCount: 0,
        claims: [],
        concepts: [],
        relationships: [],
        contradictions: [],
      };
    }

    const claimRows = await this.prisma.claim.findMany({
      where: {
        chunkId: { in: chunkIds },
        chunk: {
          document: {
            organizationId,
            isPrivate: canSeePrivate ? undefined : false,
          },
        },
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

    const conceptIds = [
      ...new Set(
        claimRows.flatMap((c) => c.concepts.map((cc) => cc.conceptId)),
      ),
    ];

    const concepts =
      conceptIds.length > 0
        ? await this.tenantPrisma.concept.findMany({
            where: { id: { in: conceptIds }, organizationId },
          })
        : [];

    const relationshipRows =
      conceptIds.length > 0
        ? await this.tenantPrisma.relationship.findMany({
            where: {
              organizationId,
              OR: [
                { fromId: { in: conceptIds } },
                { toId: { in: conceptIds } },
              ],
            },
            include: { from: true, to: true },
          })
        : [];
    const relationships: RetrievedRelationship[] = relationshipRows.map(
      (r) => ({
        fromName: r.from.name,
        label: r.label,
        toName: r.to.name,
      }),
    );

    const contradictionRows =
      conceptIds.length > 0
        ? await this.tenantPrisma.contradiction.findMany({
            // 'under_review' is still an active, unresolved conflict (usually the very next
            // state after detection, once an owner starts triaging it) -- only 'resolved'/
            // 'ignored' are settled and should stop surfacing here.
            where: {
              conceptId: { in: conceptIds },
              status: { notIn: ['resolved', 'ignored'] },
              organizationId,
            },
          })
        : [];
    const contradictions = await this.hydrateContradictions(
      contradictionRows,
      organizationId,
      canSeePrivate,
    );

    return {
      chunkCount: chunkIds.length,
      claims,
      concepts: concepts.map((c) => ({ id: c.id, name: c.name })),
      relationships,
      contradictions,
    };
  }

  // Cheap keyword shortcut alongside the vector search above: if the question contains a
  // document's exact title verbatim (the common case when someone names a file directly,
  // e.g. "what does 017_HR_Document_17.docx say"), include all of its chunks. Substring
  // matching on the full title is precise enough here since titles are full filenames.
  private async findChunkIdsForNamedDocuments(
    question: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<string[]> {
    const documents = await this.tenantPrisma.document.findMany({
      where: { organizationId, ...(canSeePrivate ? {} : { isPrivate: false }) },
      select: { id: true, title: true },
    });
    const lowerQuestion = question.toLowerCase();
    const matchedDocumentIds = documents
      .filter((d) => lowerQuestion.includes(d.title.toLowerCase()))
      .map((d) => d.id);
    if (matchedDocumentIds.length === 0) return [];

    const chunks = await this.prisma.chunk.findMany({
      where: { documentId: { in: matchedDocumentIds } },
      select: { id: true },
    });
    return chunks.map((c) => c.id);
  }

  /**
   * Re-hydrates a fixed set of already-known contradiction ids for a persisted Synthesis
   * response (findById/history listings) -- status/severity are re-read live (not frozen at
   * query time) so a contradiction an owner later resolves or re-triages via the Risks &
   * Contradictions page is reflected immediately, same "live re-check" convention as citation
   * privacy below.
   */
  async getContradictionsByIds(
    ids: string[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<RetrievedContradiction[]> {
    if (ids.length === 0) return [];
    const rows = await this.tenantPrisma.contradiction.findMany({
      where: {
        id: { in: ids },
        status: { notIn: ['resolved', 'ignored'] },
        organizationId,
      },
    });
    return this.hydrateContradictions(rows, organizationId, canSeePrivate);
  }

  // Shared by retrieve() and getContradictionsByIds() -- looks up each contradiction's
  // concept name and both claims' text/document, and drops any contradiction touching a
  // private document the caller can't see.
  private async hydrateContradictions(
    rows: {
      id: string;
      conceptId: string;
      explanation: string | null;
      severity: string | null;
      claimAId: string;
      claimBId: string;
    }[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<RetrievedContradiction[]> {
    if (rows.length === 0) return [];

    const conceptIds = [...new Set(rows.map((r) => r.conceptId))];
    const concepts = await this.tenantPrisma.concept.findMany({
      where: { id: { in: conceptIds }, organizationId },
    });
    const conceptNameById = new Map(concepts.map((c) => [c.id, c.name]));

    const claimIds = [
      ...new Set(rows.flatMap((r) => [r.claimAId, r.claimBId])),
    ];
    const claims = await this.prisma.claim.findMany({
      where: { id: { in: claimIds } },
      include: { chunk: { include: { document: true } } },
    });
    const claimById = new Map(claims.map((c) => [c.id, c]));

    const toClaimRef = (claimId: string): RetrievedClaimRef | null => {
      const claim = claimById.get(claimId);
      if (!claim) return null;
      return {
        id: claim.id,
        text: claim.text,
        documentId: claim.chunk.documentId,
        documentTitle: claim.chunk.document.title,
        isPrivate: claim.chunk.document.isPrivate,
      };
    };

    const result: RetrievedContradiction[] = [];
    for (const r of rows) {
      const claimA = toClaimRef(r.claimAId);
      const claimB = toClaimRef(r.claimBId);
      if (!claimA || !claimB) continue; // a claim was deleted since -- don't surface a half-formed contradiction
      if (!canSeePrivate && (claimA.isPrivate || claimB.isPrivate)) continue;
      result.push({
        id: r.id,
        conceptName: conceptNameById.get(r.conceptId) ?? 'unknown concept',
        explanation: r.explanation ?? '',
        severity: r.severity,
        claimA,
        claimB,
      });
    }
    return result;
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
    return this.prisma.$queryRawUnsafe<
      { id: string; title: string; distance: number }[]
    >(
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
