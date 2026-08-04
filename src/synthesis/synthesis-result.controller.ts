import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { SynthesisService } from './synthesis.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

// Owner-only entirely -- members are restricted to asking new questions (POST /query),
// not browsing past synthesis results, per product decision.
// ScopesGuard is a no-op for JWT/user callers; it only enforces on API-key callers.
@ApiTags('synthesis')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('synthesis')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
@Scopes('synthesis:read')
export class SynthesisResultController {
  constructor(private readonly synthesis: SynthesisService) {}

  @ApiOperation({ summary: 'Get a past synthesis result by id' })
  @Get(':id')
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.synthesis.findById(
      id,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }
}
