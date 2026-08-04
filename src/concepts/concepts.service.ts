import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';

export interface ConceptSummary {
  id: string;
  name: string;
  aliases: string[];
  description: string | null;
  claimCount: number;
}

export interface ConceptGraph {
  nodes: { id: string; name: string; aliases: string[] }[];
  edges: {
    id: string;
    fromId: string;
    toId: string;
    label: string;
    sourceClaims: string[];
  }[];
}

export interface ConceptImpact {
  documentCount: number;
  documents: { id: string; title: string }[];
}

// A concept must have at least one claim sourced from a non-private document to be
// visible at all when the caller can't see private documents -- a concept that exists
// purely because of a private document must not be listed or reachable by id.
const NON_PRIVATE_CLAIM_FILTER: Prisma.ConceptWhereInput = {
  claims: { some: { claim: { chunk: { document: { isPrivate: false } } } } },
};

@Injectable()
export class ConceptsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
  ) {}

  async list(
    documentIds: string[] | undefined,
    limit: number,
    offset: number,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<ConceptSummary[]> {
    const andConditions: Prisma.ConceptWhereInput[] = [];
    if (documentIds && documentIds.length > 0) {
      andConditions.push({
        claims: {
          some: { claim: { chunk: { documentId: { in: documentIds } } } },
        },
      });
    }
    if (!canSeePrivate) {
      andConditions.push(NON_PRIVATE_CLAIM_FILTER);
    }

    const concepts = await this.tenantPrisma.concept.findMany({
      where: {
        organizationId,
        ...(andConditions.length > 0 ? { AND: andConditions } : {}),
      },
      include: {
        // Filtered relation count: don't reveal "there are N claims" when some are private.
        _count: {
          select: {
            claims: canSeePrivate
              ? true
              : {
                  where: {
                    claim: { chunk: { document: { isPrivate: false } } },
                  },
                },
          },
        },
      },
      orderBy: { name: 'asc' },
      take: limit,
      skip: offset,
    });

    return concepts.map((c) => ({
      id: c.id,
      name: c.name,
      aliases: c.aliases,
      description: c.description,
      claimCount: c._count.claims,
    }));
  }

  async getGraph(
    conceptId: string,
    hops: number,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<ConceptGraph> {
    // 404s a private-only concept exactly like a wrong-org one -- no existence leak.
    // findFirst (not findUnique) since the "≥1 non-private claim" check is an arbitrary
    // relation filter, not just an extra scalar alongside the unique id.
    const rootConcept = canSeePrivate
      ? await this.tenantPrisma.concept.findUnique({
          where: orgScopedId(conceptId, organizationId),
        })
      : await this.tenantPrisma.concept.findFirst({
          where: { id: conceptId, organizationId, ...NON_PRIVATE_CLAIM_FILTER },
        });
    if (!rootConcept) throw new NotFoundException('Concept not found');

    const visitedConceptIds = new Set<string>([conceptId]);
    const visitedRelationshipIds = new Set<string>();
    const relationships: {
      id: string;
      fromId: string;
      toId: string;
      label: string;
      sourceClaims: string[];
    }[] = [];

    let frontier = [conceptId];
    for (let hop = 0; hop < hops && frontier.length > 0; hop++) {
      const rels = await this.tenantPrisma.relationship.findMany({
        where: {
          organizationId,
          OR: [{ fromId: { in: frontier } }, { toId: { in: frontier } }],
        },
      });

      const nextFrontier: string[] = [];
      for (const rel of rels) {
        if (!visitedRelationshipIds.has(rel.id)) {
          visitedRelationshipIds.add(rel.id);
          relationships.push(rel);
        }
        if (!visitedConceptIds.has(rel.fromId)) {
          visitedConceptIds.add(rel.fromId);
          nextFrontier.push(rel.fromId);
        }
        if (!visitedConceptIds.has(rel.toId)) {
          visitedConceptIds.add(rel.toId);
          nextFrontier.push(rel.toId);
        }
      }
      frontier = nextFrontier;
    }

    // Permissive rule: a relationship label (e.g. "regulates") is low-information compared
    // to a claim quote -- keep it if it has at least one non-private source claim.
    let visibleRelationships = relationships;
    if (!canSeePrivate) {
      const allSourceClaimIds = [
        ...new Set(relationships.flatMap((r) => r.sourceClaims)),
      ];
      const privateClaimIds = allSourceClaimIds.length
        ? new Set(
            (
              await this.prisma.claim.findMany({
                where: {
                  id: { in: allSourceClaimIds },
                  chunk: { document: { isPrivate: true } },
                },
                select: { id: true },
              })
            ).map((c) => c.id),
          )
        : new Set<string>();
      visibleRelationships = relationships.filter((r) =>
        r.sourceClaims.some((id) => !privateClaimIds.has(id)),
      );
    }

    const concepts = await this.tenantPrisma.concept.findMany({
      where: {
        id: { in: [...visitedConceptIds] },
        organizationId,
        ...(canSeePrivate ? {} : NON_PRIVATE_CLAIM_FILTER),
      },
    });

    // A relationship can survive the permissive filter above while pointing at a concept
    // that got excluded here (private-only). Drop any edge referencing a missing node --
    // otherwise the response discloses "a private concept exists and is connected here."
    const nodeIds = new Set(concepts.map((c) => c.id));
    const finalRelationships = visibleRelationships.filter(
      (r) => nodeIds.has(r.fromId) && nodeIds.has(r.toId),
    );

    return {
      nodes: concepts.map((c) => ({
        id: c.id,
        name: c.name,
        aliases: c.aliases,
      })),
      edges: finalRelationships,
    };
  }

  /**
   * Impact Analysis: distinct documents that source at least one claim resolving to this
   * concept -- direct impact only, not a transitive/cascading walk through related concepts
   * (same "direct, not fabricated" convention as Audit Center's scope filtering).
   */
  async getImpact(
    conceptId: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<ConceptImpact> {
    // Same 404-a-private-only-concept-like-wrong-org convention as getGraph.
    const concept = canSeePrivate
      ? await this.tenantPrisma.concept.findUnique({
          where: orgScopedId(conceptId, organizationId),
        })
      : await this.tenantPrisma.concept.findFirst({
          where: { id: conceptId, organizationId, ...NON_PRIVATE_CLAIM_FILTER },
        });
    if (!concept) throw new NotFoundException('Concept not found');

    const conceptClaims = await this.tenantPrisma.conceptClaim.findMany({
      where: { conceptId },
      select: {
        claim: {
          select: {
            chunk: {
              select: {
                documentId: true,
                document: { select: { title: true, isPrivate: true } },
              },
            },
          },
        },
      },
    });

    const documentsById = new Map<string, { id: string; title: string }>();
    for (const cc of conceptClaims) {
      const { documentId, document } = cc.claim.chunk;
      if (!canSeePrivate && document.isPrivate) continue;
      if (!documentsById.has(documentId))
        documentsById.set(documentId, {
          id: documentId,
          title: document.title,
        });
    }

    const documents = [...documentsById.values()];
    return { documentCount: documents.length, documents };
  }
}
