import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';

// Mirrors concepts.service's NON_PRIVATE_CLAIM_FILTER -- a concept sourced purely from a
// private document must not be counted when the caller can't see private documents.
const NON_PRIVATE_CLAIM_FILTER: Prisma.ConceptWhereInput = {
  claims: { some: { claim: { chunk: { document: { isPrivate: false } } } } },
};

// Knowledge Health Score weights -- a business judgment call, not a derived constant.
// Kept together and named so they're easy to find and retune later.
const HEALTH_SCORE_WEIGHTS = {
  contradictedConcepts: 0.4,
  flaggedGapQueries: 0.3,
  outdatedDocuments: 0.3,
};

export interface HealthScoreFactor {
  label: string;
  weight: number;
  numerator: number;
  denominator: number;
  penaltyPoints: number;
}

export interface DashboardStats {
  documentCount: number;
  conceptCount: number;
  contradictionsByStatus: Record<string, number>;
  queryCount: number;
  flaggedGapCount: number;
  outdatedDocumentCount: number;
  highRiskFindingCount: number;
  healthScore: number;
  healthScoreBreakdown: HealthScoreFactor[];
}

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
  ) {}

  async getStats(
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<DashboardStats> {
    const [
      documentCount,
      conceptCount,
      contradictionGroups,
      queryCount,
      flaggedGapCount,
      openContradictions,
      gapRows,
    ] = await Promise.all([
      // Matches the existing GET /documents list precedent (ingestion.controller.ts), which
      // also doesn't filter by isPrivate -- document existence itself isn't treated as private.
      this.tenantPrisma.document.count({ where: { organizationId } }),
      this.tenantPrisma.concept.count({
        where: {
          organizationId,
          ...(canSeePrivate ? {} : NON_PRIVATE_CLAIM_FILTER),
        },
      }),
      // No cheap privacy filter exists for contradictions (privacy is only resolvable by
      // loading each claim's document, done in JS in contradictions.service) -- deliberately
      // left unfiltered here since this is an aggregate count, not claim content.
      this.tenantPrisma.contradiction.groupBy({
        by: ['status'],
        where: { organizationId },
        _count: true,
      }),
      this.tenantPrisma.synthesis.count({ where: { organizationId } }),
      // Heuristic only: every synthesis row always has a `gaps` JSON blob, but its inner
      // `gaps` string is only non-empty when Phase 6's lightweight gap flag actually fired --
      // not a re-run of gap detection, just counting what's already been recorded.
      this.tenantPrisma.synthesis.count({
        where: { organizationId, gaps: { path: ['gaps'], not: '' } },
      }),
      this.tenantPrisma.contradiction.findMany({
        where: { organizationId, status: 'open' },
        select: { conceptId: true, claimAId: true, claimBId: true },
      }),
      this.tenantPrisma.synthesis.findMany({
        where: { organizationId, gaps: { path: ['gaps'], not: '' } },
        select: { citedClaims: true },
      }),
    ]);

    const contradictionsByStatus: Record<string, number> = {};
    for (const group of contradictionGroups) {
      contradictionsByStatus[group.status] = group._count;
    }

    // Outdated Procedures: distinct documents that source at least one claim in an open
    // contradiction. Claim has no organizationId of its own -- reached here only through
    // claim ids already scoped by an org-filtered Contradiction row, same construction
    // ContradictionsService.loadClaimSummary relies on.
    const contradictionClaimIds = [
      ...new Set(openContradictions.flatMap((c) => [c.claimAId, c.claimBId])),
    ];
    const contradictionClaims = contradictionClaimIds.length
      ? await this.prisma.claim.findMany({
          where: { id: { in: contradictionClaimIds } },
          select: { id: true, chunk: { select: { documentId: true } } },
        })
      : [];
    const outdatedDocumentCount = new Set(
      contradictionClaims.map((c) => c.chunk.documentId),
    ).size;

    // High Risk Findings: open contradictions whose concept is also touched by a claim cited
    // in a gap-flagged query -- disputed AND still unresolvable in practice. Only catches
    // gap-flagged queries that cited at least one claim; a "zero info at all" gap has no
    // citedClaims to trace back to a concept, so it can't surface here (disclosed limitation).
    const gapCitedClaimIds = [
      ...new Set(gapRows.flatMap((r) => r.citedClaims)),
    ];
    const gapConceptClaims = gapCitedClaimIds.length
      ? await this.prisma.conceptClaim.findMany({
          where: { claimId: { in: gapCitedClaimIds } },
          select: { conceptId: true },
        })
      : [];
    const gapTouchedConceptIds = new Set(
      gapConceptClaims.map((cc) => cc.conceptId),
    );
    const highRiskFindingCount = openContradictions.filter((c) =>
      gapTouchedConceptIds.has(c.conceptId),
    ).length;

    const contradictedConceptCount = new Set(
      openContradictions.map((c) => c.conceptId),
    ).size;
    const healthScoreBreakdown = this.computeHealthScoreBreakdown({
      conceptCount,
      contradictedConceptCount,
      queryCount,
      flaggedGapCount,
      documentCount,
      outdatedDocumentCount,
    });
    const healthScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          100 -
            healthScoreBreakdown.reduce((sum, f) => sum + f.penaltyPoints, 0),
        ),
      ),
    );

    return {
      documentCount,
      conceptCount,
      contradictionsByStatus,
      queryCount,
      flaggedGapCount,
      outdatedDocumentCount,
      highRiskFindingCount,
      healthScore,
      healthScoreBreakdown,
    };
  }

  // Empty-denominator components contribute zero penalty -- an org with no concepts/queries/
  // documents yet isn't "unhealthy", it's just empty. Returns per-factor detail (not just the
  // final score) so the UI can show its work instead of a bare, unexplained percentage.
  private computeHealthScoreBreakdown(input: {
    conceptCount: number;
    contradictedConceptCount: number;
    queryCount: number;
    flaggedGapCount: number;
    documentCount: number;
    outdatedDocumentCount: number;
  }): HealthScoreFactor[] {
    return [
      {
        label: 'Concepts touched by an open contradiction',
        weight: HEALTH_SCORE_WEIGHTS.contradictedConcepts,
        numerator: input.contradictedConceptCount,
        denominator: input.conceptCount,
        penaltyPoints:
          (input.conceptCount > 0
            ? input.contradictedConceptCount / input.conceptCount
            : 0) *
          HEALTH_SCORE_WEIGHTS.contradictedConcepts *
          100,
      },
      {
        label: 'Questions that surfaced a knowledge gap',
        weight: HEALTH_SCORE_WEIGHTS.flaggedGapQueries,
        numerator: input.flaggedGapCount,
        denominator: input.queryCount,
        penaltyPoints:
          (input.queryCount > 0
            ? input.flaggedGapCount / input.queryCount
            : 0) *
          HEALTH_SCORE_WEIGHTS.flaggedGapQueries *
          100,
      },
      {
        label: 'Documents implicated in an open contradiction',
        weight: HEALTH_SCORE_WEIGHTS.outdatedDocuments,
        numerator: input.outdatedDocumentCount,
        denominator: input.documentCount,
        penaltyPoints:
          (input.documentCount > 0
            ? input.outdatedDocumentCount / input.documentCount
            : 0) *
          HEALTH_SCORE_WEIGHTS.outdatedDocuments *
          100,
      },
    ];
  }
}
