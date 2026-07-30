import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SynthesisService } from './synthesis.service';
import { CreateQueryDto } from './dto/create-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

@Controller('query')
export class SynthesisController {
  constructor(private readonly synthesis: SynthesisService) {}

  // No @Public() -- protected by the default global guard. Throttled since this
  // triggers a billable LLM call per Phase 2's rate-limiting rule. ScopesGuard is a
  // no-op for JWT/user callers; it only enforces on API-key callers.
  @Post()
  @UseGuards(ScopesGuard)
  @Scopes('query:read')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async query(@Body() dto: CreateQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.answer(dto.question, user.userId, user.organizationId, canSeePrivateDocuments(user));
  }

  // Any authenticated role -- each user's own past questions/answers.
  @Get('history')
  async myHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.listHistory(user.userId, user.organizationId, canSeePrivateDocuments(user));
  }

  // Owner-only audit view across every user's query history within the caller's own org.
  @UseGuards(RolesGuard)
  @Roles('owner')
  @Get('history/all')
  async allHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.listAllHistory(user.organizationId, canSeePrivateDocuments(user));
  }
}
