import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

// Prisma can't write Unsupported("vector") columns via the normal client API -- raw SQL is required.
@Injectable()
export class ConceptEmbeddingRepository {
  constructor(private readonly prisma: PrismaService) {}

  async writeEmbedding(conceptId: string, embedding: number[]): Promise<void> {
    const vectorLiteral = `[${embedding.join(',')}]`;
    await this.prisma.$executeRawUnsafe(
      `UPDATE "Concept" SET embedding = $1::vector WHERE id = $2`,
      vectorLiteral,
      conceptId,
    );
  }
}
