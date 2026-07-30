import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';

interface ClaimSummary {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  text: string;
  documentTitle: string;
}

// Internal-only shape: carries the claim's document privacy for filtering decisions.
// Never returned to a client as-is -- always mapped down to ClaimSummary first.
interface ClaimSummaryWithPrivacy extends ClaimSummary {
  isPrivate: boolean;
}

function stripPrivacy(claim: ClaimSummaryWithPrivacy): ClaimSummary {
  const { isPrivate: _isPrivate, ...summary } = claim;
  return summary;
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
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
  ) {}

  async list(status: string, organizationId: string, canSeePrivate: boolean): Promise<ContradictionSummary[]> {
    const rows = await this.tenantPrisma.contradiction.findMany({
      where: { status, organizationId },
      orderBy: { createdAt: 'desc' },
    });

    const withClaims = await Promise.all(
      rows.map(async (row) => {
        const [concept, claimA, claimB] = await Promise.all([
          this.tenantPrisma.concept.findUnique({ where: { id: row.conceptId, organizationId } }),
          // claimAId/claimBId are id-only lookups, not re-scoped here -- safe by construction
          // since they're only ever written by ContradictionService.createContradictionIfNew,
          // which already verified the owning concept's org before creating this row.
          this.loadClaimSummary(row.claimAId),
          this.loadClaimSummary(row.claimBId),
        ]);

        return { row, concept, claimA, claimB };
      }),
    );

    // Strict rule: a contradiction's explanation is LLM prose likely paraphrasing both
    // sides, so exclude the whole row if EITHER claim is private -- not just if both are
    // (higher leak risk than a plain relationship label, hence the asymmetry with getGraph).
    const visible = canSeePrivate
      ? withClaims
      : withClaims.filter(({ claimA, claimB }) => !claimA?.isPrivate && !claimB?.isPrivate);

    return visible.map(({ row, concept, claimA, claimB }) => ({
      id: row.id,
      status: row.status,
      explanation: row.explanation,
      concept: concept ? { id: concept.id, name: concept.name } : null,
      claimA: claimA ? stripPrivacy(claimA) : null,
      claimB: claimB ? stripPrivacy(claimB) : null,
      createdAt: row.createdAt,
    }));
  }

  private async loadClaimSummary(claimId: string): Promise<ClaimSummaryWithPrivacy | null> {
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
      isPrivate: claim.chunk.document.isPrivate,
    };
  }
}
