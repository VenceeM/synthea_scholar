import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { EmbeddingService } from '../src/ingestion/embedding/embedding.service';
import { ChunkEmbeddingRepository } from '../src/ingestion/embedding/chunk-embedding.repository';
import { ConceptsService } from '../src/concepts/concepts.service';
import { ContradictionsService } from '../src/contradictions/contradictions.service';

// Exercises the document-visibility feature: an owner-toggleable private/shared flag per
// Document, filtered out of every read path that could expose private-doc-derived content
// to a member -- POST /query, GET /query/history (live re-checked, not frozen at creation
// time), and (defense-in-depth, since these routes are owner-only today) ConceptsService/
// ContradictionsService. Test fixtures are created directly via Prisma to avoid the cost of
// running the real ingestion pipeline; only the POST /query calls that actually need to
// exercise retrieval hit the real embedding/LLM providers, same convention as
// test/multi-tenancy.e2e-spec.ts.
describe('Document visibility (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let embedding: EmbeddingService;
  let chunkEmbeddingRepo: ChunkEmbeddingRepository;
  let conceptsService: ConceptsService;
  let contradictionsService: ContradictionsService;

  const orgOwnerEmail =
    process.env.SEED_ORG1_OWNER_EMAIL ?? 'owner@aurora.synthea.local';
  const orgOwnerPassword =
    process.env.SEED_ORG1_OWNER_PASSWORD ?? 'changeme123';

  let ownerToken: string;
  let memberToken: string;
  let orgId: string;

  let privateDocId: string;
  let sharedDocId: string;
  let toggleDocId: string;
  let historyDocId: string;

  const marker = randomUUID().slice(0, 8);
  const PRIVATE_MARKER = `Zephyrion-${marker} generator produces 42.7 gigawatts of output`;
  const SHARED_MARKER = `Solora-${marker} array produces 12.3 kilowatts of output`;
  const TOGGLE_MARKER = `Aurelian-${marker} turbine produces 9.4 megawatts of output`;
  const HISTORY_MARKER = `Volterra-${marker} cell produces 7.1 kilowatts of output`;

  const cleanup = {
    documentIds: [] as string[],
    userIds: [] as string[],
    apiKeyIds: [] as string[],
    synthesisIds: [] as string[],
    conceptIds: [] as string[],
    relationshipIds: [] as string[],
    contradictionIds: [] as string[],
  };

  // vector is pre-computed by the caller (one batched embedTexts() call for all fixtures
  // up front) rather than embedded here per-call -- keeps this test suite's real
  // embedding-API usage to a single request instead of one per fixture document.
  async function createDocWithClaim(
    title: string,
    isPrivate: boolean,
    text: string,
    subject: string,
    object: string,
    vector: number[],
  ) {
    const document = await prisma.document.create({
      data: {
        organizationId: orgId,
        title,
        sourceType: 'text',
        status: 'chunked',
        isPrivate,
      },
    });
    cleanup.documentIds.push(document.id);
    const chunk = await prisma.chunk.create({
      data: { documentId: document.id, content: text, order: 0 },
    });
    await chunkEmbeddingRepo.writeEmbedding(chunk.id, vector);
    const claim = await prisma.claim.create({
      data: {
        chunkId: chunk.id,
        text,
        subject,
        predicate: 'produces',
        object,
        confidence: 0.9,
      },
    });
    return { document, chunk, claim };
  }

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
    conceptsService = moduleFixture.get(ConceptsService);
    contradictionsService = moduleFixture.get(ContradictionsService);

    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: orgOwnerEmail, password: orgOwnerPassword });
    ownerToken = login.body.accessToken;

    const me = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${ownerToken}`);
    orgId = me.body.organizationId;

    const memberEmail = `doc-visibility-test-member-${randomUUID()}@aurora.synthea.local`;
    const memberCreated = await request(app.getHttpServer())
      .post('/auth/members')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: memberEmail });
    cleanup.userIds.push(memberCreated.body.id);

    const memberLogin = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: memberEmail,
        password: memberCreated.body.temporaryPassword,
      });
    memberToken = memberLogin.body.accessToken;

    // One batched embedding call for all four fixtures instead of four separate requests.
    const [privateVector, sharedVector, toggleVector, historyVector] =
      await embedding.embedTexts([
        PRIVATE_MARKER,
        SHARED_MARKER,
        TOGGLE_MARKER,
        HISTORY_MARKER,
      ]);

    const privateFixture = await createDocWithClaim(
      'Visibility Test -- Private Doc',
      true,
      PRIVATE_MARKER,
      `Zephyrion-${marker} generator`,
      '42.7 gigawatts',
      privateVector,
    );
    privateDocId = privateFixture.document.id;

    const sharedFixture = await createDocWithClaim(
      'Visibility Test -- Shared Doc',
      false,
      SHARED_MARKER,
      `Solora-${marker} array`,
      '12.3 kilowatts',
      sharedVector,
    );
    sharedDocId = sharedFixture.document.id;

    // Dedicated document for the toggle test -- kept separate from sharedDocId so a
    // failure mid-toggle can't leave sharedDocId in a dirty state for other tests.
    const toggleFixture = await createDocWithClaim(
      'Visibility Test -- Toggle Doc',
      false,
      TOGGLE_MARKER,
      `Aurelian-${marker} turbine`,
      '9.4 megawatts',
      toggleVector,
    );
    toggleDocId = toggleFixture.document.id;

    const historyFixture = await createDocWithClaim(
      'Visibility Test -- History Doc',
      false, // starts shared -- flipped private mid-test to prove live re-check
      HISTORY_MARKER,
      `Volterra-${marker} cell`,
      '7.1 kilowatts',
      historyVector,
    );
    historyDocId = historyFixture.document.id;
  }, 90_000);

  afterAll(async () => {
    await prisma.contradiction.deleteMany({
      where: { id: { in: cleanup.contradictionIds } },
    });
    await prisma.relationship.deleteMany({
      where: { id: { in: cleanup.relationshipIds } },
    });
    await prisma.conceptClaim.deleteMany({
      where: { conceptId: { in: cleanup.conceptIds } },
    });
    await prisma.concept.deleteMany({
      where: { id: { in: cleanup.conceptIds } },
    });
    // A failed /query call (e.g. embedding/LLM provider error) pushes `undefined` here --
    // filter it out so one bad id doesn't crash cleanup and mask the real test results.
    const synthesisIds = cleanup.synthesisIds.filter((id): id is string =>
      Boolean(id),
    );
    // KnowledgeGap.synthesisId is a RESTRICT fk -- must go first, or deleting a Synthesis that
    // got a gap row (an empty/low-confidence answer during the test) throws and aborts every
    // step below it, silently leaving the rest of this cleanup undone.
    await prisma.knowledgeGap.deleteMany({
      where: { synthesisId: { in: synthesisIds } },
    });
    await prisma.synthesis.deleteMany({ where: { id: { in: synthesisIds } } });
    // QueryConversation.userId is also a RESTRICT fk -- same reasoning as KnowledgeGap above,
    // must go after Synthesis (a conversation can still have syntheses pointing at it) but
    // before User, or deleting a test user who asked any query during the test throws here.
    await prisma.queryConversation.deleteMany({
      where: { userId: { in: cleanup.userIds } },
    });
    await prisma.apiKey.deleteMany({
      where: { id: { in: cleanup.apiKeyIds } },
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
    await prisma.refreshToken.deleteMany({
      where: { userId: { in: cleanup.userIds } },
    });
    await prisma.user.deleteMany({ where: { id: { in: cleanup.userIds } } });
    await app.close();
  }, 30_000);

  describe('POST /query -- private documents excluded from member retrieval', () => {
    it('owner can retrieve and cite the private document', async () => {
      const res = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          question: `What does the Zephyrion-${marker} generator produce?`,
        });
      expect(res.status).toBe(201);
      cleanup.synthesisIds.push(res.body.id);

      const citedDocIds = (res.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedDocIds).toContain(privateDocId);
    }, 240_000); // temp-bumped for local Ollama LLM (Voyage embeddings), revert to 60_000 once back on a cloud LLM

    it('member cannot retrieve or cite the same private document', async () => {
      const res = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({
          question: `What does the Zephyrion-${marker} generator produce?`,
        });
      expect(res.status).toBe(201);
      cleanup.synthesisIds.push(res.body.id);

      const citedDocIds = (res.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedDocIds).not.toContain(privateDocId);
      expect(res.body.answer).not.toContain('42.7 gigawatts');
    }, 240_000); // temp-bumped for local Ollama LLM (Voyage embeddings), revert to 60_000 once back on a cloud LLM

    it('member can retrieve and cite a shared document', async () => {
      const res = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ question: `What does the Solora-${marker} array produce?` });
      expect(res.status).toBe(201);
      cleanup.synthesisIds.push(res.body.id);

      const citedDocIds = (res.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedDocIds).toContain(sharedDocId);
    }, 240_000); // temp-bumped for local Ollama LLM (Voyage embeddings), revert to 60_000 once back on a cloud LLM
  });

  describe('PATCH /documents/:id/visibility -- toggle anytime', () => {
    it('owner can flip a shared document private, excluding it from member queries, then flip it back', async () => {
      const toPrivate = await request(app.getHttpServer())
        .patch(`/documents/${toggleDocId}/visibility`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ isPrivate: true });
      expect(toPrivate.status).toBe(200);
      expect(toPrivate.body.isPrivate).toBe(true);

      const afterToggle = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({
          question: `What does the Aurelian-${marker} turbine produce?`,
        });
      cleanup.synthesisIds.push(afterToggle.body.id);
      const citedAfterToggle = (afterToggle.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedAfterToggle).not.toContain(toggleDocId);

      const toShared = await request(app.getHttpServer())
        .patch(`/documents/${toggleDocId}/visibility`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ isPrivate: false });
      expect(toShared.status).toBe(200);
      expect(toShared.body.isPrivate).toBe(false);

      const afterRevert = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({
          question: `What does the Aurelian-${marker} turbine produce?`,
        });
      cleanup.synthesisIds.push(afterRevert.body.id);
      const citedAfterRevert = (afterRevert.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedAfterRevert).toContain(toggleDocId);
    }, 480_000); // temp-bumped for local Ollama LLM (Voyage embeddings), revert to 120_000 once back on a cloud LLM

    it("404s toggling a document that does not belong to the caller's org", async () => {
      const res = await request(app.getHttpServer())
        .patch(`/documents/${randomUUID()}/visibility`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ isPrivate: true });
      expect(res.status).toBe(404);
    }, 15_000);
  });

  describe('GET /query/history -- live re-check, not frozen at creation time', () => {
    it('a citation disappears from history once its document is made private after the fact', async () => {
      const asked = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ question: `What does the Volterra-${marker} cell produce?` });
      expect(asked.status).toBe(201);
      cleanup.synthesisIds.push(asked.body.id);
      const citedAtAskTime = (asked.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedAtAskTime).toContain(historyDocId);

      await request(app.getHttpServer())
        .patch(`/documents/${historyDocId}/visibility`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ isPrivate: true });

      const history = await request(app.getHttpServer())
        .get('/query/history')
        .set('Authorization', `Bearer ${memberToken}`);
      expect(history.status).toBe(200);
      const historyRow = history.body.find(
        (r: { id: string }) => r.id === asked.body.id,
      );
      expect(historyRow).toBeDefined();
      const citedNow = (historyRow.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedNow).not.toContain(historyDocId);
    }, 240_000); // temp-bumped for local Ollama LLM (Voyage embeddings), revert to 60_000 once back on a cloud LLM
  });

  describe('API key privacy policy -- always member-equivalent', () => {
    it('a query:read-scoped API key cannot see private-document content', async () => {
      const created = await request(app.getHttpServer())
        .post('/auth/api-keys')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: 'doc-visibility-test-key', scopes: ['query:read'] });
      expect(created.status).toBe(201);
      cleanup.apiKeyIds.push(created.body.id);

      const res = await request(app.getHttpServer())
        .post('/query')
        .set('X-API-Key', created.body.rawKey)
        .send({
          question: `What does the Zephyrion-${marker} generator produce?`,
        });
      expect(res.status).toBe(201);
      cleanup.synthesisIds.push(res.body.id);

      const citedDocIds = (res.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      expect(citedDocIds).not.toContain(privateDocId);
    }, 240_000); // temp-bumped for local Ollama LLM (Voyage embeddings), revert to 60_000 once back on a cloud LLM
  });

  describe('ConceptsService / ContradictionsService -- direct service calls (owner-only routes, exercised without HTTP)', () => {
    let privateOnlyConceptId: string;
    let mixedConceptId: string;
    let publicOnlyConceptId: string;
    let privateClaimId: string;
    let sharedClaimId: string;

    beforeAll(async () => {
      const privateClaim = await prisma.claim.findFirstOrThrow({
        where: { chunk: { documentId: privateDocId } },
      });
      const sharedClaim = await prisma.claim.findFirstOrThrow({
        where: { chunk: { documentId: sharedDocId } },
      });
      privateClaimId = privateClaim.id;
      sharedClaimId = sharedClaim.id;

      const privateOnlyConcept = await prisma.concept.create({
        data: {
          organizationId: orgId,
          name: `Visibility Test Private-Only Concept ${randomUUID()}`,
          aliases: [],
        },
      });
      const mixedConcept = await prisma.concept.create({
        data: {
          organizationId: orgId,
          name: `Visibility Test Mixed Concept ${randomUUID()}`,
          aliases: [],
        },
      });
      const publicOnlyConcept = await prisma.concept.create({
        data: {
          organizationId: orgId,
          name: `Visibility Test Public-Only Concept ${randomUUID()}`,
          aliases: [],
        },
      });
      privateOnlyConceptId = privateOnlyConcept.id;
      mixedConceptId = mixedConcept.id;
      publicOnlyConceptId = publicOnlyConcept.id;
      cleanup.conceptIds.push(
        privateOnlyConceptId,
        mixedConceptId,
        publicOnlyConceptId,
      );

      await prisma.conceptClaim.create({
        data: {
          conceptId: privateOnlyConceptId,
          claimId: privateClaimId,
          role: 'subject',
        },
      });
      await prisma.conceptClaim.create({
        data: {
          conceptId: mixedConceptId,
          claimId: privateClaimId,
          role: 'object',
        },
      });
      await prisma.conceptClaim.create({
        data: {
          conceptId: mixedConceptId,
          claimId: sharedClaimId,
          role: 'subject',
        },
      });
      await prisma.conceptClaim.create({
        data: {
          conceptId: publicOnlyConceptId,
          claimId: sharedClaimId,
          role: 'object',
        },
      });

      const privateOnlyEdge = await prisma.relationship.create({
        data: {
          organizationId: orgId,
          fromId: mixedConceptId,
          toId: privateOnlyConceptId,
          label: 'test-private-sourced-edge',
          sourceClaims: [privateClaimId],
        },
      });
      const publicEdge = await prisma.relationship.create({
        data: {
          organizationId: orgId,
          fromId: mixedConceptId,
          toId: publicOnlyConceptId,
          label: 'test-public-sourced-edge',
          sourceClaims: [sharedClaimId],
        },
      });
      cleanup.relationshipIds.push(privateOnlyEdge.id, publicEdge.id);

      const contradiction = await prisma.contradiction.create({
        data: {
          organizationId: orgId,
          conceptId: mixedConceptId,
          claimAId: privateClaimId,
          claimBId: sharedClaimId,
          explanation: 'visibility test fixture -- one claim private',
          status: 'open',
        },
      });
      cleanup.contradictionIds.push(contradiction.id);
    });

    it('list() excludes a concept whose only claim is private, includes it when canSeePrivate=true', async () => {
      const hidden = await conceptsService.list(
        undefined,
        200,
        0,
        orgId,
        false,
      );
      expect(hidden.map((c) => c.id)).not.toContain(privateOnlyConceptId);

      const visible = await conceptsService.list(
        undefined,
        200,
        0,
        orgId,
        true,
      );
      expect(visible.map((c) => c.id)).toContain(privateOnlyConceptId);
    });

    it('list() claimCount for a mixed concept only counts non-private claims when canSeePrivate=false', async () => {
      const hidden = await conceptsService.list(
        undefined,
        200,
        0,
        orgId,
        false,
      );
      const mixedHidden = hidden.find((c) => c.id === mixedConceptId);
      expect(mixedHidden?.claimCount).toBe(1);

      const visible = await conceptsService.list(
        undefined,
        200,
        0,
        orgId,
        true,
      );
      const mixedVisible = visible.find((c) => c.id === mixedConceptId);
      expect(mixedVisible?.claimCount).toBe(2);
    });

    it('getGraph() 404s a private-only root concept when canSeePrivate=false, succeeds when true', async () => {
      await expect(
        conceptsService.getGraph(privateOnlyConceptId, 1, orgId, false),
      ).rejects.toThrow();
      await expect(
        conceptsService.getGraph(privateOnlyConceptId, 1, orgId, true),
      ).resolves.toBeDefined();
    });

    it('getGraph() drops a relationship sourced entirely by private claims (and never leaves a dangling edge), keeps one with a public source claim', async () => {
      const graph = await conceptsService.getGraph(
        mixedConceptId,
        1,
        orgId,
        false,
      );
      const nodeIds = new Set(graph.nodes.map((n) => n.id));

      expect(nodeIds.has(privateOnlyConceptId)).toBe(false);
      expect(nodeIds.has(publicOnlyConceptId)).toBe(true);

      for (const edge of graph.edges) {
        expect(nodeIds.has(edge.fromId)).toBe(true);
        expect(nodeIds.has(edge.toId)).toBe(true);
      }
      expect(
        graph.edges.some((e) => e.label === 'test-private-sourced-edge'),
      ).toBe(false);
      expect(
        graph.edges.some((e) => e.label === 'test-public-sourced-edge'),
      ).toBe(true);
    });

    it('ContradictionsService.list() excludes a contradiction where either claim is private', async () => {
      const hidden = await contradictionsService.list('open', orgId, false);
      expect(hidden.some((c) => c.id === cleanup.contradictionIds[0])).toBe(
        false,
      );

      const visible = await contradictionsService.list('open', orgId, true);
      expect(visible.some((c) => c.id === cleanup.contradictionIds[0])).toBe(
        true,
      );
    });
  });

  describe('Multipart upload regression -- isPrivate as a real form field', () => {
    it('POST /documents accepts isPrivate="true" as a multipart string field', async () => {
      const res = await request(app.getHttpServer())
        .post('/documents')
        .set('Authorization', `Bearer ${ownerToken}`)
        .field('urls', 'https://example.com/doc-visibility-multipart-test')
        .field('isPrivate', 'true');
      expect(res.status).toBe(201);
      const createdId = res.body.created?.[0]?.id;
      expect(createdId).toBeDefined();
      cleanup.documentIds.push(createdId);

      const document = await prisma.document.findUniqueOrThrow({
        where: { id: createdId },
      });
      expect(document.isPrivate).toBe(true);
    }, 15_000);
  });
});
