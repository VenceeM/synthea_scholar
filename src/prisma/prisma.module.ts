import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { tenantScopeExtension } from './tenant-scope.extension';

export const TENANT_PRISMA = Symbol('TENANT_PRISMA');

function extendWithTenantScope(prisma: PrismaService) {
  return prisma.$extends(tenantScopeExtension);
}

/** Type for `@Inject(TENANT_PRISMA) private readonly prisma: TenantPrismaClient`. */
export type TenantPrismaClient = ReturnType<typeof extendWithTenantScope>;

@Global()
@Module({
  providers: [
    PrismaService,
    {
      provide: TENANT_PRISMA,
      useFactory: extendWithTenantScope,
      inject: [PrismaService],
    },
  ],
  exports: [PrismaService, TENANT_PRISMA],
})
export class PrismaModule {}
