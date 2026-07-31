import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { createHash, randomBytes } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

describe('Auth (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  const ownerEmail = process.env.SEED_ORG1_OWNER_EMAIL ?? 'owner@aurora.synthea.local';
  const ownerPassword = process.env.SEED_ORG1_OWNER_PASSWORD ?? 'changeme123';

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    prisma = moduleFixture.get(PrismaService);
  });

  afterAll(async () => {
    // clean up any refresh tokens this test run created for the seeded owner
    const owner = await prisma.user.findUnique({ where: { email: ownerEmail } });
    if (owner) {
      await prisma.refreshToken.deleteMany({ where: { userId: owner.id } });
    }
    await app.close();
  });

  it('GET /health is reachable without auth', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /auth/me without a token is rejected', async () => {
    const res = await request(app.getHttpServer()).get('/auth/me');
    expect(res.status).toBe(401);
  });

  it('POST /auth/login with wrong credentials is rejected', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: ownerEmail, password: 'definitely-wrong' });
    expect(res.status).toBe(401);
  });

  it('POST /auth/login rejects unwhitelisted body fields', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: ownerEmail, password: ownerPassword, isAdmin: true });
    expect(res.status).toBe(400);
  });

  it('full login -> access -> refresh (rotation) -> logout flow', async () => {
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: ownerEmail, password: ownerPassword });
    expect(login.status).toBe(200);
    expect(login.body.accessToken).toEqual(expect.any(String));
    expect(login.body.refreshToken).toEqual(expect.any(String));

    const { accessToken, refreshToken } = login.body;

    const me = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.email).toBe(ownerEmail);

    const badToken = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(badToken.status).toBe(401);

    const refreshed = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refreshToken).not.toBe(refreshToken);

    // the rotated-out refresh token must no longer work
    const reuseOld = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken });
    expect(reuseOld.status).toBe(401);

    const newAccessToken = refreshed.body.accessToken;
    const newRefreshToken = refreshed.body.refreshToken;

    const logout = await request(app.getHttpServer())
      .post('/auth/logout')
      .set('Authorization', `Bearer ${newAccessToken}`)
      .send({ refreshToken: newRefreshToken });
    expect(logout.status).toBe(204);

    const useAfterLogout = await request(app.getHttpServer())
      .post('/auth/refresh')
      .send({ refreshToken: newRefreshToken });
    expect(useAfterLogout.status).toBe(401);
  });

  it('POST /auth/logout without auth is rejected', async () => {
    const res = await request(app.getHttpServer()).post('/auth/logout').send({ refreshToken: 'anything' });
    expect(res.status).toBe(401);
  });

  it('GET /auth/me accepts a valid API key via X-API-Key and Bearer, rejects a revoked one', async () => {
    const owner = await prisma.user.findUniqueOrThrow({ where: { email: ownerEmail } });
    const rawKey = 'sk_e2e_' + randomBytes(24).toString('hex');
    const keyHash = createHash('sha256').update(rawKey).digest('hex');
    const apiKey = await prisma.apiKey.create({
      data: { organizationId: owner.organizationId, createdByUserId: owner.id, name: 'e2e-test-key', keyHash },
    });

    const viaHeader = await request(app.getHttpServer()).get('/auth/me').set('X-API-Key', rawKey);
    expect(viaHeader.status).toBe(200);

    const viaBearer = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${rawKey}`);
    expect(viaBearer.status).toBe(200);

    await prisma.apiKey.update({ where: { id: apiKey.id }, data: { revokedAt: new Date() } });

    const revoked = await request(app.getHttpServer()).get('/auth/me').set('X-API-Key', rawKey);
    expect(revoked.status).toBe(401);

    await prisma.apiKey.delete({ where: { id: apiKey.id } });
  });

  // Placed before the rate-limit test below, which deliberately exhausts the /auth/login
  // throttle (5 req/60s) -- this block's beforeAll needs two more successful logins, and once
  // the throttle trips every login in the window 429s regardless of credentials.
  describe('member promote/demote', () => {
    const memberEmail = `e2e-promote-demote-${Date.now()}@aurora.synthea.local`;
    let ownerAccessToken: string;
    let memberId: string;
    let memberAccessToken: string;
    let memberRefreshToken: string;

    beforeAll(async () => {
      const login = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: ownerEmail, password: ownerPassword });
      ownerAccessToken = login.body.accessToken;

      const created = await request(app.getHttpServer())
        .post('/auth/members')
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .send({ email: memberEmail });
      expect(created.status).toBe(201);
      memberId = created.body.id;

      const memberLogin = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: memberEmail, password: created.body.temporaryPassword });
      memberAccessToken = memberLogin.body.accessToken;
      memberRefreshToken = memberLogin.body.refreshToken;
    });

    afterAll(async () => {
      // Bail out if beforeAll didn't get far enough to create the test account -- an
      // unguarded `where: { id: memberId }` with memberId undefined drops the filter
      // entirely in Prisma and would touch every user in the database.
      if (!memberId) return;

      // deleteMember only allows role 'member' -- ensure the test account is demoted before cleanup
      // in case an earlier assertion in this block failed mid-way and left it promoted.
      await prisma.user.update({ where: { id: memberId }, data: { role: 'member' } });
      await request(app.getHttpServer())
        .delete(`/auth/members/${memberId}`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
    });

    it('a non-owner cannot promote or demote', async () => {
      const promoteAttempt = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/promote`)
        .set('Authorization', `Bearer ${memberAccessToken}`);
      expect(promoteAttempt.status).toBe(403);

      const demoteAttempt = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/demote`)
        .set('Authorization', `Bearer ${memberAccessToken}`);
      expect(demoteAttempt.status).toBe(403);
    });

    it('owner promotes a member to owner, and the promotion revokes their existing refresh tokens', async () => {
      const promoted = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/promote`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(promoted.status).toBe(200);
      expect(promoted.body.role).toBe('owner');

      const list = await request(app.getHttpServer())
        .get('/auth/members')
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(list.status).toBe(200);
      const entry = list.body.find((m: { id: string }) => m.id === memberId);
      expect(entry.role).toBe('owner');

      const refreshAfterPromote = await request(app.getHttpServer())
        .post('/auth/refresh')
        .send({ refreshToken: memberRefreshToken });
      expect(refreshAfterPromote.status).toBe(401);
    });

    it('promoting an already-promoted (non-member) account 404s', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/promote`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(res.status).toBe(404);
    });

    it('owner demotes the promoted account back to member', async () => {
      const demoted = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/demote`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(demoted.status).toBe(200);
      expect(demoted.body.role).toBe('member');

      const list = await request(app.getHttpServer())
        .get('/auth/members')
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      const entry = list.body.find((m: { id: string }) => m.id === memberId);
      expect(entry.role).toBe('member');
    });

    it('cannot demote the organization\'s last remaining owner', async () => {
      const owner = await prisma.user.findUniqueOrThrow({ where: { email: ownerEmail } });

      // The seed org may already have other owners (e.g. from prior promote testing), so
      // isolating the "only one owner left" case means temporarily demoting them for the
      // duration of this test, not assuming ownerEmail is the sole owner. Always restore
      // via finally -- these are real, persistent org accounts, not test fixtures.
      const otherOwnerIds = (
        await prisma.user.findMany({
          where: { organizationId: owner.organizationId, role: 'owner', id: { not: owner.id } },
          select: { id: true },
        })
      ).map((u) => u.id);

      if (otherOwnerIds.length > 0) {
        await prisma.user.updateMany({ where: { id: { in: otherOwnerIds } }, data: { role: 'member' } });
      }

      try {
        const res = await request(app.getHttpServer())
          .patch(`/auth/members/${owner.id}/demote`)
          .set('Authorization', `Bearer ${ownerAccessToken}`);
        expect(res.status).toBe(409);

        const stillOwner = await prisma.user.findUniqueOrThrow({ where: { id: owner.id } });
        expect(stillOwner.role).toBe('owner');
      } finally {
        if (otherOwnerIds.length > 0) {
          await prisma.user.updateMany({ where: { id: { in: otherOwnerIds } }, data: { role: 'owner' } });
        }
      }
    });
  });

  it('rate limits repeated /auth/login attempts', async () => {
    const results = [];
    for (let i = 0; i < 7; i++) {
      results.push(
        await request(app.getHttpServer()).post('/auth/login').send({ email: ownerEmail, password: 'wrong' }),
      );
    }
    const statusCodes = results.map((r) => r.status);
    expect(statusCodes).toContain(429);
  }, 30_000);
});
