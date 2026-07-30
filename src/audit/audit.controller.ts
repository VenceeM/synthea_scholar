import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuditService } from './audit.service';
import { ListAuditQueryDto } from './dto/list-audit-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';

// Owner-only entirely -- members are restricted to Query, per product decision.
@Controller('audit')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
@Scopes('audit:read')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get('documents')
  async documents(@Query() query: ListAuditQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.audit.listDocumentAudit(user.organizationId, query.page ?? 1, query.pageSize ?? 20);
  }
}
