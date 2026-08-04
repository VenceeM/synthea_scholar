import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';
import { MailService } from '../mail/mail.service';

const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const MEMBER_ROLE = 'member';
const PASSWORD_HASH_ROUNDS = 10;

export interface SanitizedUser {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  department: string | null;
  team: string | null;
  isPrimaryOwner: boolean;
  onboardingCompletedAt: Date | null;
}

export interface MemberSummary {
  id: string;
  email: string;
  role: string;
  department: string | null;
  team: string | null;
  createdAt: Date;
  disabledAt: Date | null;
  isPrimaryOwner: boolean;
}

export interface CreatedMember extends MemberSummary {
  temporaryPassword: string;
  emailSent: boolean;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface ApiKeySummary {
  id: string;
  name: string;
  scopes: string[];
  lastUsedAt: Date | null;
  createdAt: Date;
}

export interface CreatedApiKey extends ApiKeySummary {
  rawKey: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
  ) {}

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  async validateUser(
    email: string,
    password: string,
  ): Promise<SanitizedUser | null> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return null;
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) return null;
    // Deliberately generic (same as a wrong password) rather than a distinct error --
    // don't tell an unauthenticated caller whether an email belongs to a disabled account.
    if (user.disabledAt) return null;
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      department: user.department,
      team: user.team,
      isPrimaryOwner: user.isPrimaryOwner,
      onboardingCompletedAt: user.onboardingCompletedAt,
    };
  }

  private signAccessToken(user: SanitizedUser): string {
    return this.jwt.sign(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        organizationId: user.organizationId,
      },
      {
        secret: this.config.get<string>('JWT_ACCESS_SECRET'),
        expiresIn: ACCESS_TOKEN_TTL,
      },
    );
  }

  private async issueRefreshToken(userId: string): Promise<string> {
    const refreshToken = this.jwt.sign(
      { sub: userId, jti: randomUUID() },
      {
        secret: this.config.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: REFRESH_TOKEN_TTL_SECONDS,
      },
    );
    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: this.hashToken(refreshToken),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
      },
    });
    return refreshToken;
  }

  async login(user: SanitizedUser): Promise<TokenPair> {
    const [accessToken, refreshToken] = await Promise.all([
      this.signAccessToken(user),
      this.issueRefreshToken(user.id),
    ]);
    return { accessToken, refreshToken };
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    let payload: { sub: string };
    try {
      payload = this.jwt.verify(refreshToken, {
        secret: this.config.get<string>('JWT_REFRESH_SECRET'),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const tokenHash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
    });
    if (
      !stored ||
      stored.revokedAt ||
      stored.expiresAt < new Date() ||
      stored.userId !== payload.sub
    ) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    if (!user)
      throw new UnauthorizedException('Invalid or expired refresh token');

    // rotate: revoke the used token, issue a new pair
    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });
    return this.login({
      id: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      department: user.department,
      team: user.team,
      isPrimaryOwner: user.isPrimaryOwner,
      onboardingCompletedAt: user.onboardingCompletedAt,
    });
  }

  async logout(userId: string, refreshToken: string): Promise<void> {
    const tokenHash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
    });
    if (!stored || stored.userId !== userId) {
      // don't leak whether the token exists; logout is idempotent from the caller's perspective
      return;
    }
    if (!stored.revokedAt) {
      await this.prisma.refreshToken.update({
        where: { id: stored.id },
        data: { revokedAt: new Date() },
      });
    }
  }

  async getProfile(userId: string): Promise<SanitizedUser | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) return null;
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      department: user.department,
      team: user.team,
      isPrimaryOwner: user.isPrimaryOwner,
      onboardingCompletedAt: user.onboardingCompletedAt,
    };
  }

  async updateProfile(
    userId: string,
    organizationId: string,
    updates: { department?: string; team?: string },
  ): Promise<SanitizedUser> {
    await this.assertValidDepartmentTeam(
      organizationId,
      updates.department,
      updates.team,
    );
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { department: updates.department, team: updates.team },
    });
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      department: user.department,
      team: user.team,
      isPrimaryOwner: user.isPrimaryOwner,
      onboardingCompletedAt: user.onboardingCompletedAt,
    };
  }

  // Self-service, idempotent -- marks the first-login product tour as seen (finished or
  // dismissed, driver.js's onDestroyed fires for both) so it never shows again. A "replay
  // tutorial" action re-runs the tour client-side without calling this again.
  async completeOnboarding(userId: string): Promise<SanitizedUser> {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { onboardingCompletedAt: new Date() },
    });
    return {
      id: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
      department: user.department,
      team: user.team,
      isPrimaryOwner: user.isPrimaryOwner,
      onboardingCompletedAt: user.onboardingCompletedAt,
    };
  }

  async createMember(
    email: string,
    organizationId: string,
    profile?: { department?: string; team?: string },
  ): Promise<CreatedMember> {
    await this.assertValidDepartmentTeam(
      organizationId,
      profile?.department,
      profile?.team,
    );
    const temporaryPassword = this.generateTemporaryPassword();
    try {
      const passwordHash = await bcrypt.hash(
        temporaryPassword,
        PASSWORD_HASH_ROUNDS,
      );
      const user = await this.prisma.user.create({
        data: {
          email,
          passwordHash,
          role: MEMBER_ROLE,
          organizationId,
          department: profile?.department,
          team: profile?.team,
        },
      });
      const org = await this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
      });
      const emailSent = await this.mail.sendMemberInviteEmail({
        to: user.email,
        organizationName: org.name,
        temporaryPassword,
      });
      return {
        id: user.id,
        email: user.email,
        role: user.role,
        department: user.department,
        team: user.team,
        createdAt: user.createdAt,
        disabledAt: user.disabledAt,
        isPrimaryOwner: user.isPrimaryOwner,
        temporaryPassword,
        emailSent,
      };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('A user with this email already exists');
      }
      throw err;
    }
  }

  private generateTemporaryPassword(): string {
    return randomBytes(18).toString('base64url');
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException();

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid)
      throw new UnauthorizedException('Current password is incorrect');

    const passwordHash = await bcrypt.hash(newPassword, PASSWORD_HASH_ROUNDS);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
  }

  // Lists every user in the org (owner(s) + members), not just members -- needed so an
  // owner can see who's already an owner before promoting someone else, and see the result
  // of a promotion (a promoted user's role flips in this same list, not a separate one).
  async listMembers(organizationId: string): Promise<MemberSummary[]> {
    return this.prisma.user.findMany({
      where: { organizationId },
      select: {
        id: true,
        email: true,
        role: true,
        department: true,
        team: true,
        createdAt: true,
        disabledAt: true,
        isPrimaryOwner: true,
      },
      orderBy: [{ role: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async deleteMember(id: string, organizationId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id, organizationId },
    });
    if (!user || user.role !== MEMBER_ROLE)
      throw new NotFoundException('Member not found');

    // ApiKey.createdByUserId, Document.uploadedByUserId, Synthesis.userId, and
    // Contradiction.assignedUserId all have ON DELETE SET NULL, so that org-owned content
    // the member created/asked/was assigned survives deletion, just disconnected from the
    // now-gone user. QueryConversation.userId is the one exception -- it's required and
    // ON DELETE RESTRICT, so it must be cleared explicitly or user.delete() throws.
    // Synthesis.conversationId -> QueryConversation is itself ON DELETE SET NULL, so this
    // only ungroups the member's past questions from their conversation threads; the
    // Synthesis rows (and org history) are preserved, same spirit as the SET NULL columns.
    await this.prisma.queryConversation.deleteMany({ where: { userId: id } });
    await this.prisma.refreshToken.deleteMany({ where: { userId: id } });
    await this.prisma.user.delete({ where: { id } });
  }

  // Revokes the promoted user's existing refresh tokens so the role change takes effect on
  // their next login rather than silently after their current access token expires (same
  // "sensitive account change revokes sessions" convention as changePassword).
  async promoteMember(
    id: string,
    organizationId: string,
  ): Promise<MemberSummary> {
    const user = await this.prisma.user.findUnique({
      where: { id, organizationId },
    });
    if (!user || user.role !== MEMBER_ROLE)
      throw new NotFoundException('Member not found');

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { role: 'owner' } }),
      this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      department: updated.department,
      team: updated.team,
      createdAt: updated.createdAt,
      disabledAt: updated.disabledAt,
      isPrimaryOwner: updated.isPrimaryOwner,
    };
  }

  // Demotion complement to promoteMember. Blocks self-demotion outright -- an owner stepping
  // down should hand off to another owner first, not lose access mid-action. Also blocks
  // anyone (including other owners) from demoting the org's isPrimaryOwner -- the
  // originally-seeded owner, set only at org creation (seed.ts) and never reassigned by
  // promote/demote -- so a promoted member can't remove the org's founding owner. As a
  // defense-in-depth backstop, also blocks demoting an org's last remaining owner (relevant
  // if a caller's access token still claims 'owner' from before they themselves were demoted
  // by someone else within the last 15 minutes; there's no public /auth/register, so a
  // zero-owner org would have no one left who can manage members/API keys/audits). Same
  // refresh-token revocation convention as promoteMember/changePassword.
  async demoteMember(
    id: string,
    organizationId: string,
    currentUserId: string,
  ): Promise<MemberSummary> {
    if (id === currentUserId) {
      throw new ForbiddenException(
        'You cannot remove your own owner permissions',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id, organizationId },
    });
    if (!user || user.role !== 'owner')
      throw new NotFoundException('Owner not found');

    if (user.isPrimaryOwner) {
      throw new ForbiddenException(
        "The organization's original owner cannot be removed",
      );
    }

    const ownerCount = await this.prisma.user.count({
      where: { organizationId, role: 'owner' },
    });
    if (ownerCount <= 1) {
      throw new ConflictException(
        'Cannot demote the only owner in the organization',
      );
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { role: MEMBER_ROLE } }),
      this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      department: updated.department,
      team: updated.team,
      createdAt: updated.createdAt,
      disabledAt: updated.disabledAt,
      isPrimaryOwner: updated.isPrimaryOwner,
    };
  }

  // Soft-disable, as an alternative to deleteMember's hard delete -- blocks login
  // (validateUser) without losing the account's history/associations. Only for members, same
  // as delete/promote -- deactivating an owner isn't supported here (demote them first).
  // Revokes existing refresh tokens so it takes effect before their next request that needs
  // one, same convention as promote/demote/changePassword.
  async deactivateMember(
    id: string,
    organizationId: string,
  ): Promise<MemberSummary> {
    const user = await this.prisma.user.findUnique({
      where: { id, organizationId },
    });
    if (!user || user.role !== MEMBER_ROLE)
      throw new NotFoundException('Member not found');

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: { disabledAt: new Date() },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      department: updated.department,
      team: updated.team,
      createdAt: updated.createdAt,
      disabledAt: updated.disabledAt,
      isPrimaryOwner: updated.isPrimaryOwner,
    };
  }

  async reactivateMember(
    id: string,
    organizationId: string,
  ): Promise<MemberSummary> {
    const user = await this.prisma.user.findUnique({
      where: { id, organizationId },
    });
    if (!user || user.role !== MEMBER_ROLE)
      throw new NotFoundException('Member not found');

    const updated = await this.prisma.user.update({
      where: { id },
      data: { disabledAt: null },
    });

    return {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      department: updated.department,
      team: updated.team,
      createdAt: updated.createdAt,
      disabledAt: updated.disabledAt,
      isPrimaryOwner: updated.isPrimaryOwner,
    };
  }

  // Curated Department/Team dropdown lists -- see Organization.departments/teams. Readable by
  // any authenticated org member (everyone needs it to populate their own profile dropdown),
  // writable only by the org's primary owner.
  async getDepartmentsTeams(
    organizationId: string,
  ): Promise<{ departments: string[]; teams: string[] }> {
    const org = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
    });
    return { departments: org.departments, teams: org.teams };
  }

  async updateDepartmentsTeams(
    organizationId: string,
    currentUserId: string,
    updates: { departments?: string[]; teams?: string[] },
  ): Promise<{ departments: string[]; teams: string[] }> {
    const caller = await this.prisma.user.findUnique({
      where: { id: currentUserId, organizationId },
    });
    if (!caller?.isPrimaryOwner) {
      throw new ForbiddenException(
        "Only the organization's primary owner can manage the department/team list",
      );
    }

    const org = await this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        ...(updates.departments && {
          departments: this.sanitizeList(updates.departments),
        }),
        ...(updates.teams && { teams: this.sanitizeList(updates.teams) }),
      },
    });
    return { departments: org.departments, teams: org.teams };
  }

  private sanitizeList(values: string[]): string[] {
    return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
  }

  // Enforced here too, not just in the frontend dropdown -- a value not in the org's curated
  // list is rejected outright. Empty string still clears the field, same as before.
  private async assertValidDepartmentTeam(
    organizationId: string,
    department?: string,
    team?: string,
  ): Promise<void> {
    if (department === undefined && team === undefined) return;
    const org = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
    });
    if (
      department !== undefined &&
      department !== '' &&
      !org.departments.includes(department)
    ) {
      throw new BadRequestException(
        `"${department}" is not a configured department`,
      );
    }
    if (team !== undefined && team !== '' && !org.teams.includes(team)) {
      throw new BadRequestException(`"${team}" is not a configured team`);
    }
  }

  // Org-owned (Phase 9): an external client integrating its own frontend authenticates as
  // "the org's backend," not as a specific human -- createdByUserId is audit-trail only.
  async createApiKey(
    organizationId: string,
    createdByUserId: string,
    name: string,
    scopes: string[],
  ): Promise<CreatedApiKey> {
    const rawKey = randomBytes(32).toString('base64url');
    const keyHash = this.hashToken(rawKey);
    const apiKey = await this.tenantPrisma.apiKey.create({
      data: { organizationId, createdByUserId, name, keyHash, scopes },
    });
    return {
      id: apiKey.id,
      name: apiKey.name,
      scopes: apiKey.scopes,
      lastUsedAt: apiKey.lastUsedAt,
      createdAt: apiKey.createdAt,
      rawKey,
    };
  }

  async listApiKeys(organizationId: string): Promise<ApiKeySummary[]> {
    return this.tenantPrisma.apiKey.findMany({
      where: { organizationId, revokedAt: null },
      select: {
        id: true,
        name: true,
        scopes: true,
        lastUsedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async revokeApiKey(id: string, organizationId: string): Promise<void> {
    const apiKey = await this.tenantPrisma.apiKey.findUnique({
      where: orgScopedId(id, organizationId),
    });
    if (!apiKey || apiKey.revokedAt)
      throw new NotFoundException('API key not found');
    await this.tenantPrisma.apiKey.update({
      where: { id, organizationId },
      data: { revokedAt: new Date() },
    });
  }
}
