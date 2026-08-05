import { Prisma } from '@prisma/client';
import { ConceptResolutionService } from './concept-resolution.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { TenantPrismaClient } from '../../prisma/prisma.module';
import { EmbeddingService } from '../../ingestion/embedding/embedding.service';
import { ConceptEmbeddingRepository } from './concept-embedding.repository';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';

// resolveOrCreateConcept is private -- accessed via the `as any` escape hatch below rather
// than only exercising it through the full resolveConceptsForDocument flow, since the
// fast-path/generic-mention/merge-decision branching is the highest-risk logic in this file
// (see CLAUDE.md's "don't over-merge concepts" hard rule) and deserves direct coverage.
type ResolveOrCreatePrivate = (
  text: string,
  embedding: number[],
  organizationId: string,
  documentTitle: string,
) => Promise<string>;

describe('ConceptResolutionService', () => {
  let service: ConceptResolutionService;
  let prisma: { $queryRawUnsafe: jest.Mock };
  let tenantPrisma: {
    concept: {
      create: jest.Mock;
      findUniqueOrThrow: jest.Mock;
      update: jest.Mock;
    };
  };
  let embeddingRepo: { writeEmbedding: jest.Mock };
  let llm: { completeJson: jest.Mock };
  let prompts: { getOrCreate: jest.Mock };
  let resolveOrCreateConcept: ResolveOrCreatePrivate;

  beforeEach(() => {
    prisma = { $queryRawUnsafe: jest.fn() };
    tenantPrisma = {
      concept: {
        create: jest.fn().mockResolvedValue({ id: 'new-concept' }),
        findUniqueOrThrow: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    embeddingRepo = { writeEmbedding: jest.fn().mockResolvedValue(undefined) };
    llm = { completeJson: jest.fn() };
    prompts = { getOrCreate: jest.fn().mockResolvedValue('system prompt') };

    service = new ConceptResolutionService(
      prisma as unknown as PrismaService,
      tenantPrisma as unknown as TenantPrismaClient,
      {} as unknown as EmbeddingService,
      embeddingRepo as unknown as ConceptEmbeddingRepository,
      llm as unknown as LlmService,
      prompts as unknown as PromptService,
    );
    resolveOrCreateConcept = (
      service as unknown as { resolveOrCreateConcept: ResolveOrCreatePrivate }
    ).resolveOrCreateConcept.bind(service);
  });

  it('auto-merges a non-generic mention within EXACT_MATCH_DISTANCE without calling the LLM', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([
      { id: 'concept-mppt', name: 'MPPT', aliases: [], distance: 0.02 },
    ]);

    const conceptId = await resolveOrCreateConcept(
      'maximum power point tracker',
      [0.1, 0.2],
      'org-1',
      'Inverter Manual',
    );

    expect(conceptId).toBe('concept-mppt');
    expect(llm.completeJson).not.toHaveBeenCalled();
    // Records the fast-path merge as an alias so a later differently-worded mention isn't hidden.
    expect(tenantPrisma.concept.update).toHaveBeenCalledWith({
      where: { id: 'concept-mppt', organizationId: 'org-1' },
      data: { aliases: { push: 'maximum power point tracker' } },
    });
  });

  it('never auto-merges a generic/self-referential mention even at near-zero distance -- routes to the LLM instead', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([
      { id: 'concept-doc', name: 'document', aliases: [], distance: 0.001 },
    ]);
    llm.completeJson.mockResolvedValue({ same: false });
    tenantPrisma.concept.create.mockResolvedValue({
      id: 'new-generic-concept',
    });

    const conceptId = await resolveOrCreateConcept(
      'this document',
      [0.1, 0.2],
      'org-1',
      'Cloud Storage Policy',
    );

    // Distance is well within EXACT_MATCH_DISTANCE, but the generic-mention guard forces a
    // real LLM merge decision instead of the free auto-merge.
    expect(llm.completeJson).toHaveBeenCalled();
    // The LLM said "not the same", so a fresh concept is created rather than reusing the
    // unrelated document's "document" concept.
    expect(conceptId).toBe('new-generic-concept');
  });

  it('merges a generic mention into the candidate when the LLM confirms it really is the same thing', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([
      {
        id: 'concept-scope',
        name: 'scope',
        aliases: ['Scope'],
        distance: 0.01,
      },
    ]);
    llm.completeJson.mockResolvedValue({ same: true, matchedName: 'scope' });

    const conceptId = await resolveOrCreateConcept(
      'scope',
      [0.1, 0.2],
      'org-1',
      'Data Handling Policy',
    );

    expect(conceptId).toBe('concept-scope');
    expect(llm.completeJson).toHaveBeenCalled();
  });

  it('creates a new concept when no candidate is within CANDIDATE_DISTANCE', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([
      { id: 'unrelated', name: 'PV voltage', aliases: [], distance: 0.9 },
    ]);

    const conceptId = await resolveOrCreateConcept(
      'battery voltage',
      [0.1, 0.2],
      'org-1',
      'Battery Manual',
    );

    expect(conceptId).toBe('new-concept');
    expect(llm.completeJson).not.toHaveBeenCalled();
    expect(tenantPrisma.concept.create).toHaveBeenCalledWith({
      data: { name: 'battery voltage', aliases: [], organizationId: 'org-1' },
    });
    expect(embeddingRepo.writeEmbedding).toHaveBeenCalledWith(
      'new-concept',
      [0.1, 0.2],
    );
  });

  it('fails safe (no merge) when the LLM merge decision call throws', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([
      { id: 'candidate', name: 'PV voltage', aliases: [], distance: 0.2 },
    ]);
    llm.completeJson.mockRejectedValue(new Error('LLM unavailable'));

    const conceptId = await resolveOrCreateConcept(
      'panel voltage',
      [0.1, 0.2],
      'org-1',
      'Solar Manual',
    );

    // Over-merging distinct concepts is worse than leaving them separate (CLAUDE.md hard
    // rule) -- an LLM failure must default to creating a new concept, not silently merging.
    expect(conceptId).toBe('new-concept');
  });

  it('adopts an existing concept row on a unique-constraint race instead of crashing', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([]);
    const uniqueConstraintError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed',
      { code: 'P2002', clientVersion: '7.9.1' },
    );
    tenantPrisma.concept.create.mockRejectedValue(uniqueConstraintError);
    tenantPrisma.concept.findUniqueOrThrow.mockResolvedValue({
      id: 'existing-concept',
    });

    const conceptId = await resolveOrCreateConcept(
      'battery voltage',
      [0.1, 0.2],
      'org-1',
      'Battery Manual',
    );

    expect(conceptId).toBe('existing-concept');
    expect(embeddingRepo.writeEmbedding).toHaveBeenCalledWith(
      'existing-concept',
      [0.1, 0.2],
    );
  });

  it('re-throws an unrelated database error rather than silently swallowing it', async () => {
    prisma.$queryRawUnsafe.mockResolvedValue([]);
    tenantPrisma.concept.create.mockRejectedValue(
      new Error('connection reset'),
    );

    await expect(
      resolveOrCreateConcept(
        'battery voltage',
        [0.1, 0.2],
        'org-1',
        'Battery Manual',
      ),
    ).rejects.toThrow('connection reset');
  });
});
