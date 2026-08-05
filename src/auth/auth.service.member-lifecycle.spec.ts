import {
  ForbiddenException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { MailService } from '../mail/mail.service';

// Covers the member-lifecycle rules CLAUDE.md calls out explicitly: the org's isPrimaryOwner
// can never be demoted or deactivated by anyone (including themselves), no one can demote
// their own account, and deleteMember must clear QueryConversation rows before deleting the
// user row (2026-08-04 regression: that FK is required+RESTRICT, unlike every other User FK).
describe('AuthService member lifecycle', () => {
  let service: AuthService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      delete: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
    };
    refreshToken: { deleteMany: jest.Mock; updateMany: jest.Mock };
    queryConversation: { deleteMany: jest.Mock };
    $transaction: jest.Mock;
  };

  const ORG_ID = 'org-1';

  function makeUser(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: 'user-1',
      email: 'member@example.com',
      role: 'member',
      organizationId: ORG_ID,
      department: null,
      team: null,
      createdAt: new Date(),
      disabledAt: null,
      isPrimaryOwner: false,
      ...overrides,
    };
  }

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        delete: jest.fn().mockResolvedValue({}),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ ...makeUser(), ...data }),
          ),
        count: jest.fn(),
      },
      refreshToken: {
        deleteMany: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({}),
      },
      queryConversation: { deleteMany: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    };

    service = new AuthService(
      prisma as unknown as PrismaService,
      {} as unknown as TenantPrismaClient,
      {} as unknown as JwtService,
      {} as unknown as ConfigService,
      {} as unknown as MailService,
    );
  });

  describe('deleteMember', () => {
    it('clears QueryConversation rows before deleting the user (required+RESTRICT FK)', async () => {
      prisma.user.findUnique.mockResolvedValue(makeUser());

      await service.deleteMember('user-1', ORG_ID);

      const queryConversationCall =
        prisma.queryConversation.deleteMany.mock.invocationCallOrder[0];
      const userDeleteCall = prisma.user.delete.mock.invocationCallOrder[0];
      expect(prisma.queryConversation.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
      });
      expect(queryConversationCall).toBeLessThan(userDeleteCall);
    });

    it('rejects deleting a non-member (e.g. an owner) as not found', async () => {
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ role: 'owner', isPrimaryOwner: true }),
      );

      await expect(service.deleteMember('user-1', ORG_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it('rejects deleting a member that does not exist in this organization', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.deleteMember('nope', ORG_ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('demoteMember', () => {
    it('blocks self-demotion outright', async () => {
      await expect(
        service.demoteMember('user-1', ORG_ID, 'user-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it("blocks demoting the organization's primary owner, even by another owner", async () => {
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ id: 'owner-2', role: 'owner', isPrimaryOwner: true }),
      );

      await expect(
        service.demoteMember('owner-2', ORG_ID, 'owner-1-caller'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('blocks demoting the last remaining owner as a defense-in-depth backstop', async () => {
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ id: 'owner-2', role: 'owner', isPrimaryOwner: false }),
      );
      prisma.user.count.mockResolvedValue(1);

      await expect(
        service.demoteMember('owner-2', ORG_ID, 'someone-else'),
      ).rejects.toThrow(ConflictException);
    });

    it('allows demoting a non-primary owner when another owner remains', async () => {
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ id: 'owner-2', role: 'owner', isPrimaryOwner: false }),
      );
      prisma.user.count.mockResolvedValue(2);

      const result = await service.demoteMember(
        'owner-2',
        ORG_ID,
        'someone-else',
      );

      expect(result.role).toBe('member');
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'owner-2', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('rejects demoting a target that is not currently an owner', async () => {
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ id: 'user-2', role: 'member' }),
      );

      await expect(
        service.demoteMember('user-2', ORG_ID, 'someone-else'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('deactivateMember / reactivateMember', () => {
    it('deactivates a member and revokes their active refresh tokens', async () => {
      prisma.user.findUnique.mockResolvedValue(makeUser());

      const result = await service.deactivateMember('user-1', ORG_ID);

      expect(result.disabledAt).toBeInstanceOf(Date);
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('cannot deactivate an owner through the member-only deactivate path (isPrimaryOwner protection by construction)', async () => {
      // deactivateMember only matches role === MEMBER_ROLE, so an owner (primary or not) can
      // never be deactivated through this method -- there is no separate "deactivate an owner"
      // path at all, which is what actually enforces the "no one can deactivate an owner,
      // including themselves" rule structurally rather than via an extra runtime check.
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ id: 'owner-1', role: 'owner', isPrimaryOwner: true }),
      );

      await expect(service.deactivateMember('owner-1', ORG_ID)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('reactivates a previously disabled member', async () => {
      prisma.user.findUnique.mockResolvedValue(
        makeUser({ disabledAt: new Date('2026-01-01') }),
      );
      prisma.user.update.mockResolvedValue(makeUser({ disabledAt: null }));

      const result = await service.reactivateMember('user-1', ORG_ID);

      expect(result.disabledAt).toBeNull();
    });
  });

  describe('promoteMember', () => {
    it('promotes a member to owner and revokes their active refresh tokens', async () => {
      prisma.user.findUnique.mockResolvedValue(makeUser());

      const result = await service.promoteMember('user-1', ORG_ID);

      expect(result.role).toBe('owner');
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    it('rejects promoting a target that is already an owner', async () => {
      prisma.user.findUnique.mockResolvedValue(makeUser({ role: 'owner' }));

      await expect(service.promoteMember('user-1', ORG_ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
