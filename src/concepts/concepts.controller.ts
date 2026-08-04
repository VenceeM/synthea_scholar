import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { ConceptsService } from './concepts.service';
import { ListConceptsQueryDto } from './dto/list-concepts-query.dto';
import { ConceptGraphQueryDto } from './dto/concept-graph-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

// Owner-only entirely -- members are restricted to Query, per product decision.
// ScopesGuard is a no-op for JWT/user callers; it only enforces on API-key callers.
@ApiTags('concepts')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('concepts')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
@Scopes('concepts:read')
export class ConceptsController {
  constructor(private readonly concepts: ConceptsService) {}

  @ApiOperation({
    summary:
      'List concepts (Knowledge Map nodes), optionally filtered by document',
  })
  @Get()
  async list(
    @Query() query: ListConceptsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const documentIds = query.documentIds
      ?.split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.concepts.list(
      documentIds,
      query.limit ?? 100,
      query.offset ?? 0,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }

  @ApiOperation({
    summary: 'Get the N-hop relationship graph around a concept',
  })
  @Get(':id/graph')
  async graph(
    @Param('id') id: string,
    @Query() query: ConceptGraphQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.concepts.getGraph(
      id,
      query.hops ?? 1,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }

  @ApiOperation({
    summary: 'Get downstream impact analysis for a concept (what relies on it)',
  })
  @Get(':id/impact')
  async impact(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.concepts.getImpact(
      id,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }
}
