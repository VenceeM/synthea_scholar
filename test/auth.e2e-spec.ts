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
