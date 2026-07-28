import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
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
    private readonly embedding: EmbeddingService,
  ) {}

  async retrieve(question: string): Promise<RetrievalResult> {
    const [queryEmbedding] = await this.embedding.embedTexts([question]);
    const vectorLiteral = `[${queryEmbedding.join(',')}]`;

    const topChunks = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM "Chunk" WHERE embedding IS NOT NULL ORDER BY embedding <=> $1::vector ASC LIMIT $2`,
      vectorLiteral,
      TOP_N_CHUNKS,
    );
    const chunkIds = topChunks.map((c) => c.id);
    if (chunkIds.length === 0) {
      return { chunkCount: 0, claims: [], concepts: [], relationships: [], contradictions: [] };
    }

    const claimRows = await this.prisma.claim.findMany({
      where: { chunkId: { in: chunkIds } },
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
      conceptIds.length > 0 ? await this.prisma.concept.findMany({ where: { id: { in: conceptIds } } }) : [];

    const relationshipRows =
      conceptIds.length > 0
        ? await this.prisma.relationship.findMany({
            where: { OR: [{ fromId: { in: conceptIds } }, { toId: { in: conceptIds } }] },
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
        ? await this.prisma.contradiction.findMany({ where: { conceptId: { in: conceptIds }, status: 'open' } })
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
}
