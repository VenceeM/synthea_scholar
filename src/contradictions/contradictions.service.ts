import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

interface ClaimSummary {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  text: string;
  documentTitle: string;
}

export interface ContradictionSummary {
  id: string;
  status: string;
  explanation: string | null;
  concept: { id: string; name: string } | null;
  claimA: ClaimSummary | null;
  claimB: ClaimSummary | null;
  createdAt: Date;
}

@Injectable()
export class ContradictionsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(status: string): Promise<ContradictionSummary[]> {
    const rows = await this.prisma.contradiction.findMany({
      where: { status },
      orderBy: { createdAt: 'desc' },
    });

    return Promise.all(
      rows.map(async (row) => {
        const [concept, claimA, claimB] = await Promise.all([
          this.prisma.concept.findUnique({ where: { id: row.conceptId } }),
          this.loadClaimSummary(row.claimAId),
          this.loadClaimSummary(row.claimBId),
        ]);

        return {
          id: row.id,
          status: row.status,
          explanation: row.explanation,
          concept: concept ? { id: concept.id, name: concept.name } : null,
          claimA,
          claimB,
          createdAt: row.createdAt,
        };
      }),
    );
  }

  private async loadClaimSummary(claimId: string): Promise<ClaimSummary | null> {
    const claim = await this.prisma.claim.findUnique({
      where: { id: claimId },
      include: { chunk: { include: { document: true } } },
    });
    if (!claim) return null;
    return {
      id: claim.id,
      subject: claim.subject,
      predicate: claim.predicate,
      object: claim.object,
      text: claim.text,
      documentTitle: claim.chunk.document.title,
    };
  }
}
