import 'dotenv/config';
import {
  ConflictException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { createHash, randomBytes } from 'crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuthService } from '../src/auth/auth.service';

describe('Auth (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authService: AuthService;

  const ownerEmail =
    process.env.SEED_ORG1_OWNER_EMAIL ?? 'owner@aurora.synthea.local';
  const ownerPassword = process.env.SEED_ORG1_OWNER_PASSWORD ?? 'changeme123';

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
    authService = moduleFixture.get(AuthService);
  });

  afterAll(async () => {
    // clean up any refresh tokens this test run created for the seeded owner
    const owner = await prisma.user.findUnique({
      where: { email: ownerEmail },
    });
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

    const me = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.email).toBe(ownerEmail);

    const badToken = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(badToken.status).toBe(401);

    const refreshed = await request(app.getHttpServer())
      .post('/auth/refresh')
      .send({ refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refreshToken).not.toBe(refreshToken);

    // the rotated-out refresh token must no longer work
    const reuseOld = await request(app.getHttpServer())
      .post('/auth/refresh')
      .send({ refreshToken });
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
    const res = await request(app.getHttpServer())
      .post('/auth/logout')
      .send({ refreshToken: 'anything' });
    expect(res.status).toBe(401);
  });

  it('GET /auth/me accepts a valid API key via X-API-Key and Bearer, rejects a revoked one', async () => {
    const owner = await prisma.user.findUniqueOrThrow({
      where: { email: ownerEmail },
    });
    const rawKey = 'sk_e2e_' + randomBytes(24).toString('hex');
    const keyHash = createHash('sha256').update(rawKey).digest('hex');
    const apiKey = await prisma.apiKey.create({
      data: {
        organizationId: owner.organizationId,
        createdByUserId: owner.id,
        name: 'e2e-test-key',
        keyHash,
      },
    });

    const viaHeader = await request(app.getHttpServer())
      .get('/auth/me')
      .set('X-API-Key', rawKey);
    expect(viaHeader.status).toBe(200);

    const viaBearer = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${rawKey}`);
    expect(viaBearer.status).toBe(200);

    await prisma.apiKey.update({
      where: { id: apiKey.id },
      data: { revokedAt: new Date() },
    });

    const revoked = await request(app.getHttpServer())
      .get('/auth/me')
      .set('X-API-Key', rawKey);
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
      await prisma.user.update({
        where: { id: memberId },
        data: { role: 'member' },
      });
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

    it('an owner cannot demote themselves', async () => {
      const owner = await prisma.user.findUniqueOrThrow({
        where: { email: ownerEmail },
      });
      const res = await request(app.getHttpServer())
        .patch(`/auth/members/${owner.id}/demote`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(res.status).toBe(403);

      const stillOwner = await prisma.user.findUniqueOrThrow({
        where: { id: owner.id },
      });
      expect(stillOwner.role).toBe('owner');
    });

    it('the last-owner guard still blocks demoting the sole remaining owner', async () => {
      const owner = await prisma.user.findUniqueOrThrow({
        where: { email: ownerEmail },
      });

      // isPrimaryOwner demotion is now blocked unconditionally (see the primary-owner test
      // below), so this backstop can no longer be exercised against the seed owner -- it
      // would always hit the primary-owner check first. Construct a non-primary "sole
      // owner" scenario instead: temporarily promote the disposable test member (writing the
      // role directly, bypassing HTTP/self-check) and demote every real owner in the org, so
      // the test member is the only, non-primary owner left.
      const otherOwnerIds = (
        await prisma.user.findMany({
          where: {
            organizationId: owner.organizationId,
            role: 'owner',
            id: { not: memberId },
          },
          select: { id: true },
        })
      ).map((u) => u.id);

      await prisma.user.update({
        where: { id: memberId },
        data: { role: 'owner' },
      });
      if (otherOwnerIds.length > 0) {
        await prisma.user.updateMany({
          where: { id: { in: otherOwnerIds } },
          data: { role: 'member' },
        });
      }

      try {
        // The controller always rejects self-demotion before this guard is ever reached over
        // HTTP (see the test above), so this backstop is only reachable by calling the
        // service directly with a currentUserId distinct from the target -- simulating the
        // one case where it still matters: a caller whose access token still claims 'owner'
        // from before their own role was changed within the last 15 minutes. owner.id is
        // just an arbitrary distinct id here -- its own current role doesn't matter since
        // this bypasses the RolesGuard that would normally check it.
        await expect(
          authService.demoteMember(memberId, owner.organizationId, owner.id),
        ).rejects.toBeInstanceOf(ConflictException);

        const stillOwner = await prisma.user.findUniqueOrThrow({
          where: { id: memberId },
        });
        expect(stillOwner.role).toBe('owner');
      } finally {
        await prisma.user.update({
          where: { id: memberId },
          data: { role: 'member' },
        });
        if (otherOwnerIds.length > 0) {
          await prisma.user.updateMany({
            where: { id: { in: otherOwnerIds } },
            data: { role: 'owner' },
          });
        }
      }
    });

    it("even another owner cannot demote the organization's primary/original owner", async () => {
      const promoted = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/promote`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(promoted.status).toBe(200);

      const promotedOwner = await prisma.user.findUniqueOrThrow({
        where: { id: memberId },
      });
      // authService.login() bypasses the throttled HTTP /auth/login route -- see the
      // deactivate/reactivate block below for why.
      const promotedOwnerTokens = await authService.login({
        id: promotedOwner.id,
        email: promotedOwner.email,
        role: promotedOwner.role,
        organizationId: promotedOwner.organizationId,
        department: promotedOwner.department,
        team: promotedOwner.team,
        isPrimaryOwner: promotedOwner.isPrimaryOwner,
      });

      const primaryOwner = await prisma.user.findUniqueOrThrow({
        where: { email: ownerEmail },
      });
      const res = await request(app.getHttpServer())
        .patch(`/auth/members/${primaryOwner.id}/demote`)
        .set('Authorization', `Bearer ${promotedOwnerTokens.accessToken}`);
      expect(res.status).toBe(403);

      const stillOwner = await prisma.user.findUniqueOrThrow({
        where: { id: primaryOwner.id },
      });
      expect(stillOwner.role).toBe('owner');
    });
  });

  // Placed before the rate-limit test for the same reason as the promote/demote block, but
  // with an added constraint: the /auth/login route's 5-req/60s throttle bucket is shared
  // across this *entire file*, and by this point the earlier tests plus the promote/demote
  // block's own logins have already used most of that budget. Login-gating is exactly what
  // this block needs to exercise, so instead of spending more of a nearly-exhausted shared
  // budget on real HTTP /auth/login calls, it drives AuthService.login()/validateUser()
  // directly -- throttling is applied at the controller (@Throttle on the route handler), not
  // the service, so this exercises the same code LocalStrategy calls without touching the
  // HTTP route at all.
  describe('member deactivate/reactivate', () => {
    const memberEmail = `e2e-deactivate-${Date.now()}@aurora.synthea.local`;
    let ownerAccessToken: string;
    let memberId: string;
    let memberPassword: string;

    beforeAll(async () => {
      const owner = await prisma.user.findUniqueOrThrow({
        where: { email: ownerEmail },
      });
      const ownerTokens = await authService.login({
        id: owner.id,
        email: owner.email,
        role: owner.role,
        organizationId: owner.organizationId,
        department: owner.department,
        team: owner.team,
        isPrimaryOwner: owner.isPrimaryOwner,
      });
      ownerAccessToken = ownerTokens.accessToken;

      const created = await request(app.getHttpServer())
        .post('/auth/members')
        .set('Authorization', `Bearer ${ownerAccessToken}`)
        .send({ email: memberEmail });
      expect(created.status).toBe(201);
      memberId = created.body.id;
      memberPassword = created.body.temporaryPassword;
    });

    afterAll(async () => {
      // Same undefined-id guard as the promote/demote block -- see the comment there.
      if (!memberId) return;
      await request(app.getHttpServer())
        .delete(`/auth/members/${memberId}`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
    });

    it('a non-owner cannot deactivate or reactivate', async () => {
      const member = await prisma.user.findUniqueOrThrow({
        where: { id: memberId },
      });
      const memberTokens = await authService.login({
        id: member.id,
        email: member.email,
        role: member.role,
        organizationId: member.organizationId,
        department: member.department,
        team: member.team,
        isPrimaryOwner: member.isPrimaryOwner,
      });

      const deactivateAttempt = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/deactivate`)
        .set('Authorization', `Bearer ${memberTokens.accessToken}`);
      expect(deactivateAttempt.status).toBe(403);

      const reactivateAttempt = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/reactivate`)
        .set('Authorization', `Bearer ${memberTokens.accessToken}`);
      expect(reactivateAttempt.status).toBe(403);
    });

    it('owner deactivates a member, blocking their login and revoking active sessions, then reactivates them', async () => {
      const preActive = await authService.validateUser(
        memberEmail,
        memberPassword,
      );
      expect(preActive).not.toBeNull();

      const member = await prisma.user.findUniqueOrThrow({
        where: { id: memberId },
      });
      const preTokens = await authService.login({
        id: member.id,
        email: member.email,
        role: member.role,
        organizationId: member.organizationId,
        department: member.department,
        team: member.team,
        isPrimaryOwner: member.isPrimaryOwner,
      });

      const deactivated = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/deactivate`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(deactivated.status).toBe(200);
      expect(deactivated.body.disabledAt).toEqual(expect.any(String));

      const list = await request(app.getHttpServer())
        .get('/auth/members')
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      const entry = list.body.find((m: { id: string }) => m.id === memberId);
      expect(entry.disabledAt).not.toBeNull();

      const disabledValidation = await authService.validateUser(
        memberEmail,
        memberPassword,
      );
      expect(disabledValidation).toBeNull();

      // /auth/refresh has its own separate throttle bucket (10 req/60s), so this HTTP call is safe.
      const refreshWhileDisabled = await request(app.getHttpServer())
        .post('/auth/refresh')
        .send({ refreshToken: preTokens.refreshToken });
      expect(refreshWhileDisabled.status).toBe(401);

      const reactivated = await request(app.getHttpServer())
        .patch(`/auth/members/${memberId}/reactivate`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(reactivated.status).toBe(200);
      expect(reactivated.body.disabledAt).toBeNull();

      const reactivatedValidation = await authService.validateUser(
        memberEmail,
        memberPassword,
      );
      expect(reactivatedValidation).not.toBeNull();
    });

    it('deactivating a non-member (e.g. an owner) 404s', async () => {
      const owner = await prisma.user.findUniqueOrThrow({
        where: { email: ownerEmail },
      });
      const res = await request(app.getHttpServer())
        .patch(`/auth/members/${owner.id}/deactivate`)
        .set('Authorization', `Bearer ${ownerAccessToken}`);
      expect(res.status).toBe(404);

      const stillActive = await prisma.user.findUniqueOrThrow({
        where: { id: owner.id },
      });
      expect(stillActive.disabledAt).toBeNull();
    });
  });

  it('rate limits repeated /auth/login attempts', async () => {
    const results = [];
    for (let i = 0; i < 7; i++) {
      results.push(
        await request(app.getHttpServer())
          .post('/auth/login')
          .send({ email: ownerEmail, password: 'wrong' }),
      );
    }
    const statusCodes = results.map((r) => r.status);
    expect(statusCodes).toContain(429);
  }, 30_000);
});
