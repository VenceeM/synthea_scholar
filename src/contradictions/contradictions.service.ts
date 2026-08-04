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
  /** LLM-generated short headline, from the same detection call as businessImpact -- falls
   * back to the resolved concept's name in the UI when null (older rows predate this field). */
  issueTitle: string | null;
  explanation: string | null;
  businessImpact: string | null;
  /** LLM's starting-point guess, purely informational -- never auto-applied to `severity`. */
  suggestedSeverity: string | null;
  /** LLM's starting-point guess at which curated department should own this, purely
   * informational -- never auto-applied to `assignedOwner`. */
  suggestedOwner: string | null;
  /** Templated (not LLM-generated) triage steps -- see buildRecommendedAction. */
  recommendedAction: string[];
  severity: string | null;
  assignedOwner: string | null;
  assignedUser: { id: string; email: string } | null;
  concept: { id: string; name: string } | null;
  claimA: ClaimSummary | null;
  claimB: ClaimSummary | null;
  /** Total claims resolved to this concept (subject role), and how many of those have ever
   * appeared in a contradiction pair for it -- both counted across all statuses, not just open. */
  claimsFound: number;
  conflictingClaims: number;
  createdAt: Date;
  updatedAt: Date;
}

// Deliberately templated, not LLM-generated -- procedural triage guidance that never asserts
// which claim is correct, same reasoning as SynthesisService's /query recommendation.
//
// Uses claimA's own `subject` rather than the resolved concept's name: concept resolution can
// over-merge (an unrelated claim landing on a stale, differently-named concept) or under-merge
// (leaving the "real" name on a sibling concept), and either way the concept name can read as
// nonsensical here (e.g. "Determine the current approved value for the IT Helpdesk" for a data
// retention conflict). The claim's subject is extracted fresh from this exact pair, not
// aggregated across the concept's whole history, so it's a more reliable descriptor of what the
// two claims are actually about.
function buildRecommendedAction(
  claimA: ClaimSummary | null,
  claimB: ClaimSummary | null,
): string[] {
  if (!claimA || !claimB) return [];
  return [
    `Review "${claimA.documentTitle}" and "${claimB.documentTitle}".`,
    `Determine the current approved value for ${claimA.subject}.`,
    'Retire or update whichever document is outdated.',
  ];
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
    filters: {
      severity?: string;
      assignedOwner?: string;
      search?: string;
    } = {},
  ): Promise<ContradictionSummary[]> {
    const search = filters.search?.trim();
    // conceptId isn't a Prisma relation field on this model (see schema.prisma), so a concept
    // name match has to be resolved to ids first rather than filtered as a nested relation
    // clause -- {in: []} still matches nothing (not "no filter"), so this is safe to include
    // unconditionally once search is set, even when no concept name matches.
    const matchingConceptIds = search
      ? (
          await this.tenantPrisma.concept.findMany({
            where: {
              organizationId,
              name: { contains: search, mode: 'insensitive' },
            },
            select: { id: true },
          })
        ).map((c) => c.id)
      : [];

    const rows = await this.tenantPrisma.contradiction.findMany({
      where: {
        status,
        organizationId,
        ...(filters.severity && { severity: filters.severity }),
        ...(filters.assignedOwner && { assignedOwner: filters.assignedOwner }),
        ...(search && {
          OR: [
            { issueTitle: { contains: search, mode: 'insensitive' } },
            { explanation: { contains: search, mode: 'insensitive' } },
            { businessImpact: { contains: search, mode: 'insensitive' } },
            { conceptId: { in: matchingConceptIds } },
          ],
        }),
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.rowsToSummaries(rows, organizationId, canSeePrivate);
  }

  /** Triage workflow -- the row always already exists (created once at detection time), so a plain update suffices, no upsert needed. */
  async updateWorkflow(
    id: string,
    organizationId: string,
    canSeePrivate: boolean,
    updates: {
      status?: string;
      severity?: string;
      assignedOwner?: string;
      assignedUserId?: string;
    },
  ): Promise<ContradictionSummary> {
    const existing = await this.tenantPrisma.contradiction.findUnique({
      where: orgScopedId(id, organizationId),
    });
    if (!existing) throw new NotFoundException('Contradiction not found');

    if (updates.assignedUserId) {
      const assignee = await this.tenantPrisma.user.findUnique({
        where: { id: updates.assignedUserId, organizationId },
      });
      if (!assignee)
        throw new NotFoundException('Assignee not found in this organization');
    }

    const row = await this.tenantPrisma.contradiction.update({
      where: orgScopedId(id, organizationId),
      data: {
        ...(updates.status && { status: updates.status }),
        ...(updates.severity !== undefined && { severity: updates.severity }),
        ...(updates.assignedOwner !== undefined && {
          assignedOwner: updates.assignedOwner,
        }),
        // Empty string clears the assignment (matches assignedOwner's convention).
        ...(updates.assignedUserId !== undefined && {
          assignedUserId: updates.assignedUserId || null,
        }),
      },
    });

    const [summary] = await this.rowsToSummaries(
      [row],
      organizationId,
      canSeePrivate,
    );
    return summary;
  }

  /** Audit Center drill-down: re-fetches specific contradictions live by id, org-scoped. */
  async listByIds(
    ids: string[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<ContradictionSummary[]> {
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
    const conceptIds = [...new Set(rows.map((r) => r.conceptId))];
    const assignedUserIds = [
      ...new Set(
        rows.map((r) => r.assignedUserId).filter((id): id is string => !!id),
      ),
    ];

    // {in: []} is a valid empty-match filter (not "no filter" like an undefined value), so
    // these can run unconditionally rather than branching on conceptIds/assignedUserIds being empty.
    const [claimsFoundCounts, conceptContradictions, assignedUsers] =
      await Promise.all([
        this.prisma.conceptClaim.groupBy({
          by: ['conceptId'],
          where: { conceptId: { in: conceptIds }, role: 'subject' },
          _count: { _all: true },
        }),
        // Conflicting-claims count is per concept, across every contradiction ever detected for
        // it (any status) -- not just the rows being rendered right now, since a concept can
        // have more than one contradiction pair.
        this.tenantPrisma.contradiction.findMany({
          where: { conceptId: { in: conceptIds }, organizationId },
          select: { conceptId: true, claimAId: true, claimBId: true },
        }),
        this.tenantPrisma.user.findMany({
          where: { id: { in: assignedUserIds }, organizationId },
          select: { id: true, email: true },
        }),
      ]);

    const claimsFoundByConcept = new Map(
      claimsFoundCounts.map((c) => [c.conceptId, c._count._all]),
    );
    const conflictingClaimIdsByConcept = new Map<string, Set<string>>();
    for (const c of conceptContradictions) {
      const set =
        conflictingClaimIdsByConcept.get(c.conceptId) ?? new Set<string>();
      set.add(c.claimAId);
      set.add(c.claimBId);
      conflictingClaimIdsByConcept.set(c.conceptId, set);
    }
    const assignedUserById = new Map(assignedUsers.map((u) => [u.id, u]));

    const withClaims = await Promise.all(
      rows.map(async (row) => {
        const [concept, claimA, claimB] = await Promise.all([
          this.tenantPrisma.concept.findUnique({
            where: { id: row.conceptId, organizationId },
          }),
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
      : withClaims.filter(
          ({ claimA, claimB }) => !claimA?.isPrivate && !claimB?.isPrivate,
        );

    return visible.map(({ row, concept, claimA, claimB }) => {
      const strippedClaimA = claimA ? stripPrivacy(claimA) : null;
      const strippedClaimB = claimB ? stripPrivacy(claimB) : null;
      return {
        id: row.id,
        status: row.status,
        issueTitle: row.issueTitle,
        explanation: row.explanation,
        businessImpact: row.businessImpact,
        suggestedSeverity: row.suggestedSeverity,
        suggestedOwner: row.suggestedOwner,
        recommendedAction: buildRecommendedAction(
          strippedClaimA,
          strippedClaimB,
        ),
        severity: row.severity,
        assignedOwner: row.assignedOwner,
        assignedUser: row.assignedUserId
          ? (assignedUserById.get(row.assignedUserId) ?? null)
          : null,
        concept: concept ? { id: concept.id, name: concept.name } : null,
        claimA: strippedClaimA,
        claimB: strippedClaimB,
        claimsFound: claimsFoundByConcept.get(row.conceptId) ?? 0,
        conflictingClaims:
          conflictingClaimIdsByConcept.get(row.conceptId)?.size ?? 0,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }

  private async loadClaimSummary(
    claimId: string,
  ): Promise<ClaimSummaryWithPrivacy | null> {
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
