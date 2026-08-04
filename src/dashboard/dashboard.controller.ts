import { Controller, Get, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { DashboardService } from './dashboard.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

// Owner-only entirely -- members are restricted to Query, per product decision.
@ApiTags('dashboard')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('dashboard')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
@Scopes('dashboard:read')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @ApiOperation({ summary: 'Get Executive Dashboard summary stats' })
  @Get('stats')
  async stats(@CurrentUser() user: AuthenticatedUser) {
    return this.dashboard.getStats(
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }
}
