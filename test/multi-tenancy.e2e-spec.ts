import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

// Exercises Phase 9's "done when" bar: two orgs, zero cross-org visibility of
// concepts/contradictions/synthesis/citations, no cross-org member access, and
// scope-limited API keys rejected outside their scope/org. Reuses the two orgs
// prisma/seed.ts creates (Aurora Solar Co. / Helios Energy Ltd.) rather than creating
// fresh Organizations -- avoids the cascade/cleanup complexity of standing up (and
// tearing down) whole orgs just for this suite. Concept/Contradiction fixtures are
// created directly via Prisma (not through the real ingestion pipeline) to avoid
// unnecessary billable LLM/embedding calls; only the two POST /query calls that
// actually need to exercise retrieval scoping hit the real embedding/LLM providers.
describe('Multi-tenancy (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  const orgAOwnerEmail =
    process.env.SEED_ORG1_OWNER_EMAIL ?? 'owner@aurora.synthea.local';
  const orgAOwnerPassword =
    process.env.SEED_ORG1_OWNER_PASSWORD ?? 'changeme123';
  const orgBOwnerEmail =
    process.env.SEED_ORG2_OWNER_EMAIL ?? 'owner@helios.synthea.local';
  const orgBOwnerPassword =
    process.env.SEED_ORG2_OWNER_PASSWORD ?? 'changeme123';

  let orgAToken: string;
  let orgBToken: string;
  let orgAId: string;
  let orgBId: string;
  let orgADocumentIds: string[];
  let orgBDocumentIds: string[];

  let orgAConceptId: string;
  let orgBConceptId: string;
  let orgAContradictionId: string;
  let orgBContradictionId: string;

  const cleanup = {
    concepts: [] as string[],
    contradictions: [] as string[],
    syntheses: [] as string[],
    apiKeys: [] as string[],
    users: [] as string[],
  };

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

    const loginA = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: orgAOwnerEmail, password: orgAOwnerPassword });
    orgAToken = loginA.body.accessToken;

    const loginB = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: orgBOwnerEmail, password: orgBOwnerPassword });
    orgBToken = loginB.body.accessToken;

    const meA = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${orgAToken}`);
    orgAId = meA.body.organizationId;
    const meB = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${orgBToken}`);
    orgBId = meB.body.organizationId;

    const orgADocs = await prisma.document.findMany({
      where: { organizationId: orgAId },
      select: { id: true },
    });
    orgADocumentIds = orgADocs.map((d) => d.id);
    const orgBDocs = await prisma.document.findMany({
      where: { organizationId: orgBId },
      select: { id: true },
    });
    orgBDocumentIds = orgBDocs.map((d) => d.id);

    // Same concept name in both orgs -- proves @@unique([organizationId, name]) keeps
    // them as separate rows instead of colliding onto one (the exact WP5 bug fix).
    const sharedName = `MPPT Controller (multi-tenancy test ${randomUUID()})`;
    const conceptA = await prisma.concept.create({
      data: { organizationId: orgAId, name: sharedName, aliases: [] },
    });
    const conceptB = await prisma.concept.create({
      data: { organizationId: orgBId, name: sharedName, aliases: [] },
    });
    orgAConceptId = conceptA.id;
    orgBConceptId = conceptB.id;
    cleanup.concepts.push(conceptA.id, conceptB.id);

    const orgAClaim = await prisma.claim.findFirstOrThrow({
      where: { chunk: { documentId: { in: orgADocumentIds } } },
    });
    const orgBClaim = await prisma.claim.findFirstOrThrow({
      where: { chunk: { documentId: { in: orgBDocumentIds } } },
    });

    const contradictionA = await prisma.contradiction.create({
      data: {
        organizationId: orgAId,
        conceptId: conceptA.id,
        claimAId: orgAClaim.id,
        claimBId: orgAClaim.id,
        explanation: 'multi-tenancy test fixture',
        status: 'open',
      },
    });
    const contradictionB = await prisma.contradiction.create({
      data: {
        organizationId: orgBId,
        conceptId: conceptB.id,
        claimAId: orgBClaim.id,
        claimBId: orgBClaim.id,
        explanation: 'multi-tenancy test fixture',
        status: 'open',
      },
    });
    orgAContradictionId = contradictionA.id;
    orgBContradictionId = contradictionB.id;
    cleanup.contradictions.push(contradictionA.id, contradictionB.id);
  }, 30_000);

  afterAll(async () => {
    await prisma.contradiction.deleteMany({
      where: { id: { in: cleanup.contradictions } },
    });
    await prisma.concept.deleteMany({
      where: { id: { in: cleanup.concepts } },
    });
    // KnowledgeGap.synthesisId is a RESTRICT fk -- must go first, or deleting a Synthesis that
    // got a gap row (an empty/low-confidence answer during the test) throws and aborts every
    // step below it, silently leaving the rest of this cleanup undone.
    await prisma.knowledgeGap.deleteMany({
      where: { synthesisId: { in: cleanup.syntheses } },
    });
    await prisma.synthesis.deleteMany({
      where: { id: { in: cleanup.syntheses } },
    });
    await prisma.apiKey.deleteMany({ where: { id: { in: cleanup.apiKeys } } });
    await prisma.refreshToken.deleteMany({
      where: { userId: { in: cleanup.users } },
    });
    await prisma.user.deleteMany({ where: { id: { in: cleanup.users } } });
    await app.close();
  });

  describe('Concept isolation', () => {
    it("GET /concepts never returns the other org's concept, even with the same name", async () => {
      const asOrgA = await request(app.getHttpServer())
        .get('/concepts?limit=200')
        .set('Authorization', `Bearer ${orgAToken}`);
      expect(asOrgA.status).toBe(200);
      const idsA = asOrgA.body.map((c: { id: string }) => c.id);
      expect(idsA).toContain(orgAConceptId);
      expect(idsA).not.toContain(orgBConceptId);

      const asOrgB = await request(app.getHttpServer())
        .get('/concepts?limit=200')
        .set('Authorization', `Bearer ${orgBToken}`);
      const idsB = asOrgB.body.map((c: { id: string }) => c.id);
      expect(idsB).toContain(orgBConceptId);
      expect(idsB).not.toContain(orgAConceptId);
    });

    it('GET /concepts/:id/graph 404s for a concept belonging to another org', async () => {
      const res = await request(app.getHttpServer())
        .get(`/concepts/${orgBConceptId}/graph`)
        .set('Authorization', `Bearer ${orgAToken}`);
      expect(res.status).toBe(404);
    });
  });

  describe('Contradiction isolation', () => {
    it("GET /contradictions never returns the other org's contradiction", async () => {
      const asOrgA = await request(app.getHttpServer())
        .get('/contradictions?status=open')
        .set('Authorization', `Bearer ${orgAToken}`);
      const idsA = asOrgA.body.map((c: { id: string }) => c.id);
      expect(idsA).toContain(orgAContradictionId);
      expect(idsA).not.toContain(orgBContradictionId);
    });
  });

  describe('Synthesis + retrieval isolation', () => {
    it("POST /query only cites the caller's own org's documents, and GET /synthesis/:id 404s cross-org", async () => {
      const query = await request(app.getHttpServer())
        .post('/query')
        .set('Authorization', `Bearer ${orgAToken}`)
        .send({
          question:
            'What voltage does the MPPT controller regulate charging to?',
        });
      expect(query.status).toBe(201); // NestJS default status for POST is 201 unless overridden
      cleanup.syntheses.push(query.body.id);

      const citedDocumentIds = (query.body.citations ?? []).map(
        (c: { documentId: string }) => c.documentId,
      );
      for (const docId of citedDocumentIds) {
        expect(orgADocumentIds).toContain(docId);
        expect(orgBDocumentIds).not.toContain(docId);
      }

      const asOwnOrg = await request(app.getHttpServer())
        .get(`/synthesis/${query.body.id}`)
        .set('Authorization', `Bearer ${orgAToken}`);
      expect(asOwnOrg.status).toBe(200);

      const asOtherOrg = await request(app.getHttpServer())
        .get(`/synthesis/${query.body.id}`)
        .set('Authorization', `Bearer ${orgBToken}`);
      expect(asOtherOrg.status).toBe(404);
    }, 60_000);
  });

  describe('Referential integrity across orgs (structural regression guard)', () => {
    it("every Relationship's organizationId matches both its from/to Concept's organizationId", async () => {
      const relationships = await prisma.relationship.findMany({
        include: { from: true, to: true },
      });
      for (const rel of relationships) {
        expect(rel.organizationId).toBe(rel.from.organizationId);
        expect(rel.organizationId).toBe(rel.to.organizationId);
      }
    });

    it("every ConceptClaim's concept and claim ultimately belong to the same organization", async () => {
      const links = await prisma.conceptClaim.findMany({
        include: {
          concept: true,
          claim: { include: { chunk: { include: { document: true } } } },
        },
      });
      for (const link of links) {
        expect(link.concept.organizationId).toBe(
          link.claim.chunk.document.organizationId,
        );
      }
    });
  });

  describe('Member isolation', () => {
    let orgBMemberId: string;

    beforeAll(async () => {
      const created = await request(app.getHttpServer())
        .post('/auth/members')
        .set('Authorization', `Bearer ${orgBToken}`)
        .send({
          email: `multi-tenancy-test-member-${randomUUID()}@helios.synthea.local`,
        });
      orgBMemberId = created.body.id;
      cleanup.users.push(orgBMemberId);
    });

    it("GET /auth/members (org A) never lists org B's member", async () => {
      const res = await request(app.getHttpServer())
        .get('/auth/members')
        .set('Authorization', `Bearer ${orgAToken}`);
      const ids = res.body.map((m: { id: string }) => m.id);
      expect(ids).not.toContain(orgBMemberId);
    });

    it("DELETE /auth/members/:id (org A) 404s for org B's member id", async () => {
      const res = await request(app.getHttpServer())
        .delete(`/auth/members/${orgBMemberId}`)
        .set('Authorization', `Bearer ${orgAToken}`);
      expect(res.status).toBe(404);
    });
  });

  describe('API key org + scope isolation', () => {
    it('a query:read-scoped key can POST /query but is rejected on POST /documents', async () => {
      const created = await request(app.getHttpServer())
        .post('/auth/api-keys')
        .set('Authorization', `Bearer ${orgAToken}`)
        .send({ name: 'multi-tenancy-test-query-key', scopes: ['query:read'] });
      expect(created.status).toBe(201);
      cleanup.apiKeys.push(created.body.id);
      const rawKey = created.body.rawKey;

      const query = await request(app.getHttpServer())
        .post('/query')
        .set('X-API-Key', rawKey)
        .send({
          question:
            'What voltage does the MPPT controller regulate charging to?',
        });
      expect(query.status).toBe(201);
      cleanup.syntheses.push(query.body.id);

      const upload = await request(app.getHttpServer())
        .post('/documents')
        .set('X-API-Key', rawKey)
        .field('urls', 'https://example.com/should-be-rejected');
      expect(upload.status).toBe(403);
    }, 60_000);

    it("a documents:read-scoped key from org A cannot fetch org B's document by id", async () => {
      const created = await request(app.getHttpServer())
        .post('/auth/api-keys')
        .set('Authorization', `Bearer ${orgAToken}`)
        .send({
          name: 'multi-tenancy-test-docread-key',
          scopes: ['documents:read'],
        });
      cleanup.apiKeys.push(created.body.id);
      const rawKey = created.body.rawKey;

      const res = await request(app.getHttpServer())
        .get(`/documents/${orgBDocumentIds[0]}`)
        .set('X-API-Key', rawKey);
      expect(res.status).toBe(404);
    });
  });
});
