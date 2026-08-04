import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { ContradictionsService } from './contradictions.service';
import { ListContradictionsQueryDto } from './dto/list-contradictions-query.dto';
import { UpdateContradictionDto } from './dto/update-contradiction.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

// Owner-only entirely -- members are restricted to Query, per product decision.
// ScopesGuard is a no-op for JWT/user callers; it only enforces on API-key callers.
@ApiTags('contradictions')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('contradictions')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
export class ContradictionsController {
  constructor(private readonly contradictions: ContradictionsService) {}

  @ApiOperation({
    summary:
      'List contradictions (Risks & Contradictions), filterable by status/severity/owner',
  })
  @Get()
  @Scopes('contradictions:read')
  async list(
    @Query() query: ListContradictionsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.contradictions.list(
      query.status ?? 'open',
      user.organizationId,
      canSeePrivateDocuments(user),
      {
        severity: query.severity,
        assignedOwner: query.assignedOwner,
        search: query.search,
      },
    );
  }

  // Triage workflow -- assign owner, set severity, change resolution status.
  @ApiOperation({
    summary:
      "Update a contradiction's triage state (assigned owner, severity, status)",
  })
  @Patch(':id')
  @Scopes('contradictions:write')
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateContradictionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.contradictions.updateWorkflow(
      id,
      user.organizationId,
      canSeePrivateDocuments(user),
      dto,
    );
  }
}
