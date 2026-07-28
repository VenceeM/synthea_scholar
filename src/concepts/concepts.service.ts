import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface ConceptSummary {
  id: string;
  name: string;
  aliases: string[];
  description: string | null;
  claimCount: number;
}

export interface ConceptGraph {
  nodes: { id: string; name: string; aliases: string[] }[];
  edges: { id: string; fromId: string; toId: string; label: string; sourceClaims: string[] }[];
}

@Injectable()
export class ConceptsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(documentIds: string[] | undefined, limit: number, offset: number): Promise<ConceptSummary[]> {
    const concepts = await this.prisma.concept.findMany({
      where:
        documentIds && documentIds.length > 0
          ? { claims: { some: { claim: { chunk: { documentId: { in: documentIds } } } } } }
          : undefined,
      include: { _count: { select: { claims: true } } },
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

  async getGraph(conceptId: string, hops: number): Promise<ConceptGraph> {
    const rootConcept = await this.prisma.concept.findUnique({ where: { id: conceptId } });
    if (!rootConcept) throw new NotFoundException('Concept not found');

    const visitedConceptIds = new Set<string>([conceptId]);
    const visitedRelationshipIds = new Set<string>();
    const relationships: { id: string; fromId: string; toId: string; label: string; sourceClaims: string[] }[] = [];

    let frontier = [conceptId];
    for (let hop = 0; hop < hops && frontier.length > 0; hop++) {
      const rels = await this.prisma.relationship.findMany({
        where: { OR: [{ fromId: { in: frontier } }, { toId: { in: frontier } }] },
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

    const concepts = await this.prisma.concept.findMany({ where: { id: { in: [...visitedConceptIds] } } });

    return {
      nodes: concepts.map((c) => ({ id: c.id, name: c.name, aliases: c.aliases })),
      edges: relationships,
    };
  }
}
