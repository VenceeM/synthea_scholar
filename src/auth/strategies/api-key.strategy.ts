import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-custom';
import { Request } from 'express';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../decorators/current-user.decorator';

function extractKey(req: Request): string | undefined {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.length > 0) return headerKey;

  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice('Bearer '.length);

  return undefined;
}

@Injectable()
export class ApiKeyStrategy extends PassportStrategy(Strategy, 'api-key') {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async validate(req: Request): Promise<AuthenticatedUser> {
    const key = extractKey(req);
    if (!key) throw new UnauthorizedException();

    const keyHash = createHash('sha256').update(key).digest('hex');
    const apiKey = await this.prisma.apiKey.findUnique({ where: { keyHash } });
    if (!apiKey || apiKey.revokedAt) throw new UnauthorizedException();

    // Best-effort bookkeeping -- if the key was deleted/revoked concurrently between the
    // lookup above and this update, don't fail the request over it; the auth decision
    // was already made from the row we just read.
    await this.prisma.apiKey
      .update({ where: { id: apiKey.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);

    // ApiKey is org-owned, not user-owned (Phase 9) -- org comes straight from the key,
    // and role is meaningless for API-key callers (RolesGuard short-circuits on apiKeyId).
    return {
      userId: apiKey.createdByUserId ?? '',
      apiKeyId: apiKey.id,
      organizationId: apiKey.organizationId,
      role: '',
      scopes: apiKey.scopes,
    };
  }
}
