import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Contradiction } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';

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
  severity: string | null;
  assignedOwner: string | null;
  concept: { id: string; name: string } | null;
  claimA: ClaimSummary | null;
  claimB: ClaimSummary | null;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class ContradictionsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
  ) {}

  async list(
    status: string,
    organizationId: string,
    canSeePrivate: boolean,
    filters: { severity?: string; assignedOwner?: string } = {},
  ): Promise<ContradictionSummary[]> {
    const rows = await this.tenantPrisma.contradiction.findMany({
      where: { status, organizationId, ...(filters.severity && { severity: filters.severity }), ...(filters.assignedOwner && { assignedOwner: filters.assignedOwner }) },
      orderBy: { createdAt: 'desc' },
    });
    return this.rowsToSummaries(rows, organizationId, canSeePrivate);
  }

  /** Triage workflow -- the row always already exists (created once at detection time), so a plain update suffices, no upsert needed. */
  async updateWorkflow(
    id: string,
    organizationId: string,
    canSeePrivate: boolean,
    updates: { status?: string; severity?: string; assignedOwner?: string },
  ): Promise<ContradictionSummary> {
    const existing = await this.tenantPrisma.contradiction.findUnique({ where: orgScopedId(id, organizationId) });
    if (!existing) throw new NotFoundException('Contradiction not found');

    const row = await this.tenantPrisma.contradiction.update({
      where: orgScopedId(id, organizationId),
      data: {
        ...(updates.status && { status: updates.status }),
        ...(updates.severity !== undefined && { severity: updates.severity }),
        ...(updates.assignedOwner !== undefined && { assignedOwner: updates.assignedOwner }),
      },
    });

    const [summary] = await this.rowsToSummaries([row], organizationId, canSeePrivate);
    return summary;
  }

  /** Audit Center drill-down: re-fetches specific contradictions live by id, org-scoped. */
  async listByIds(ids: string[], organizationId: string, canSeePrivate: boolean): Promise<ContradictionSummary[]> {
    if (ids.length === 0) return [];
    const rows = await this.tenantPrisma.contradiction.findMany({
      where: { id: { in: ids }, organizationId },
      orderBy: { createdAt: 'desc' },
    });
    return this.rowsToSummaries(rows, organizationId, canSeePrivate);
  }

  private async rowsToSummaries(
    rows: Contradiction[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<ContradictionSummary[]> {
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
      severity: row.severity,
      assignedOwner: row.assignedOwner,
      concept: concept ? { id: concept.id, name: concept.name } : null,
      claimA: claimA ? stripPrivacy(claimA) : null,
      claimB: claimB ? stripPrivacy(claimB) : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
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
