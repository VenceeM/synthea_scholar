import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { EmbeddingService } from '../src/ingestion/embedding/embedding.service';
import { ChunkEmbeddingRepository } from '../src/ingestion/embedding/chunk-embedding.repository';
import { RetrievalService } from '../src/synthesis/retrieval.service';

// Regression test for a real bug found while manually testing the contradiction-governance
// features against local Ollama: RetrievalService.retrieve() filtered contradictions to
// status: 'open' only, so the structured /query contradiction card silently disappeared the
// moment an owner started triaging a contradiction (open -> under_review is the very next
// step in the real workflow, and where most detected contradictions end up almost
// immediately). Fixed to exclude only the settled 'resolved'/'ignored' states. This test
// exercises RetrievalService directly rather than the full POST /query endpoint, since the
// LLM's citationIndices choice is non-deterministic with a local model -- the actual bug was
// entirely in the DB query, which this isolates deterministically.
describe('Contradiction status visibility in retrieval (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let embedding: EmbeddingService;
  let chunkEmbeddingRepo: ChunkEmbeddingRepository;
  let retrievalService: RetrievalService;

  const orgOwnerEmail =
    process.env.SEED_ORG1_OWNER_EMAIL ?? 'owner@aurora.synthea.local';
  const orgOwnerPassword =
    process.env.SEED_ORG1_OWNER_PASSWORD ?? 'changeme123';

  let orgId: string;
  const marker = randomUUID().slice(0, 8);
  const CLAIM_A_TEXT = `Regression-${marker} widgets require inspection every 30 days.`;
  const CLAIM_B_TEXT = `Regression-${marker} widgets require inspection every 90 days.`;

  const cleanup = {
    documentIds: [] as string[],
    conceptIds: [] as string[],
    contradictionIds: [] as string[],
  };

  let openContradictionId: string;
  let underReviewContradictionId: string;
  let resolvedContradictionId: string;
  let ignoredContradictionId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    prisma = moduleFixture.get(PrismaService);
    embedding = moduleFixture.get(EmbeddingService);
    chunkEmbeddingRepo = moduleFixture.get(ChunkEmbeddingRepository);
    retrievalService = moduleFixture.get(RetrievalService);

    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: orgOwnerEmail, password: orgOwnerPassword });
    const ownerToken = login.body.accessToken;

    const me = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${ownerToken}`);
    orgId = me.body.organizationId;

    const [vectorA, vectorB] = await embedding.embedTexts([
      CLAIM_A_TEXT,
      CLAIM_B_TEXT,
    ]);

    const docA = await prisma.document.create({
      data: {
        organizationId: orgId,
        title: `Regression Test Doc A ${marker}`,
        sourceType: 'text',
        status: 'chunked',
        isPrivate: false,
      },
    });
    const docB = await prisma.document.create({
      data: {
        organizationId: orgId,
        title: `Regression Test Doc B ${marker}`,
        sourceType: 'text',
        status: 'chunked',
        isPrivate: false,
      },
    });
    cleanup.documentIds.push(docA.id, docB.id);

    const chunkA = await prisma.chunk.create({
      data: { documentId: docA.id, content: CLAIM_A_TEXT, order: 0 },
    });
    const chunkB = await prisma.chunk.create({
      data: { documentId: docB.id, content: CLAIM_B_TEXT, order: 0 },
    });
    await chunkEmbeddingRepo.writeEmbedding(chunkA.id, vectorA);
    await chunkEmbeddingRepo.writeEmbedding(chunkB.id, vectorB);

    const claimA = await prisma.claim.create({
      data: {
        chunkId: chunkA.id,
        text: CLAIM_A_TEXT,
        subject: `Regression-${marker} widgets`,
        predicate: 'require inspection every',
        object: '30 days',
        confidence: 0.9,
      },
    });
    const claimB = await prisma.claim.create({
      data: {
        chunkId: chunkB.id,
        text: CLAIM_B_TEXT,
        subject: `Regression-${marker} widgets`,
        predicate: 'require inspection every',
        object: '90 days',
        confidence: 0.9,
      },
    });

    const concept = await prisma.concept.create({
      data: {
        organizationId: orgId,
        name: `Regression-${marker} widgets`,
        aliases: [],
      },
    });
    cleanup.conceptIds.push(concept.id);
    await prisma.conceptClaim.create({
      data: { conceptId: concept.id, claimId: claimA.id, role: 'subject' },
    });
    await prisma.conceptClaim.create({
      data: { conceptId: concept.id, claimId: claimB.id, role: 'subject' },
    });

    async function makeContradiction(status: string) {
      const c = await prisma.contradiction.create({
        data: {
          organizationId: orgId,
          conceptId: concept.id,
          claimAId: claimA.id,
          claimBId: claimB.id,
          explanation: 'regression test fixture',
          status,
        },
      });
      cleanup.contradictionIds.push(c.id);
      return c.id;
    }
    openContradictionId = await makeContradiction('open');
    underReviewContradictionId = await makeContradiction('under_review');
    resolvedContradictionId = await makeContradiction('resolved');
    ignoredContradictionId = await makeContradiction('ignored');
  }, 60_000);

  afterAll(async () => {
    await prisma.contradiction.deleteMany({
      where: { id: { in: cleanup.contradictionIds } },
    });
    await prisma.conceptClaim.deleteMany({
      where: { conceptId: { in: cleanup.conceptIds } },
    });
    await prisma.concept.deleteMany({
      where: { id: { in: cleanup.conceptIds } },
    });
    await prisma.claim.deleteMany({
      where: { chunk: { documentId: { in: cleanup.documentIds } } },
    });
    await prisma.chunk.deleteMany({
      where: { documentId: { in: cleanup.documentIds } },
    });
    await prisma.document.deleteMany({
      where: { id: { in: cleanup.documentIds } },
    });
    await app.close();
  });

  it('retrieve() includes open and under_review contradictions, excludes resolved and ignored', async () => {
    const result = await retrievalService.retrieve(
      `How often must Regression-${marker} widgets be inspected?`,
      orgId,
      true,
    );
    const returnedIds = result.contradictions.map((c) => c.id);

    expect(returnedIds).toContain(openContradictionId);
    expect(returnedIds).toContain(underReviewContradictionId);
    expect(returnedIds).not.toContain(resolvedContradictionId);
    expect(returnedIds).not.toContain(ignoredContradictionId);
  }, 60_000); // real embedding call for the question, no LLM call needed for this path
});
