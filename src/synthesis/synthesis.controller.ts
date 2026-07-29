import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SynthesisService } from './synthesis.service';
import { CreateQueryDto } from './dto/create-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';

@Controller('query')
export class SynthesisController {
  constructor(private readonly synthesis: SynthesisService) {}

  // No @Public() -- protected by the default global guard. Throttled since this
  // triggers a billable LLM call per Phase 2's rate-limiting rule.
  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async query(@Body() dto: CreateQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.answer(dto.question, user.userId);
  }

  // Any authenticated role -- each user's own past questions/answers.
  @Get('history')
  async myHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.listHistory(user.userId);
  }

  // Owner-only audit view across every user's query history.
  @UseGuards(RolesGuard)
  @Roles('owner')
  @Get('history/all')
  async allHistory() {
    return this.synthesis.listAllHistory();
  }
}
