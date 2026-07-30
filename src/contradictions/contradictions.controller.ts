import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ContradictionsService } from './contradictions.service';
import { ListContradictionsQueryDto } from './dto/list-contradictions-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

// Owner-only entirely -- members are restricted to Query, per product decision.
// ScopesGuard is a no-op for JWT/user callers; it only enforces on API-key callers.
@Controller('contradictions')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
@Scopes('contradictions:read')
export class ContradictionsController {
  constructor(private readonly contradictions: ContradictionsService) {}

  @Get()
  async list(@Query() query: ListContradictionsQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.contradictions.list(query.status ?? 'open', user.organizationId, canSeePrivateDocuments(user));
  }
}
