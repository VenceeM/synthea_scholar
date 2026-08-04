import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { SynthesisService } from './synthesis.service';
import { CreateQueryDto } from './dto/create-query.dto';
import { ListGapsQueryDto } from './dto/list-gaps-query.dto';
import { UpdateKnowledgeGapDto } from './dto/update-knowledge-gap.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

@ApiTags('query')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('query')
export class SynthesisController {
  constructor(private readonly synthesis: SynthesisService) {}

  // No @Public() -- protected by the default global guard. Throttled since this
  // triggers a billable LLM call per Phase 2's rate-limiting rule. ScopesGuard is a
  // no-op for JWT/user callers; it only enforces on API-key callers.
  @ApiOperation({
    summary:
      'Ask a question -- runs retrieval + cited synthesis over ingested documents',
  })
  @Post()
  @UseGuards(ScopesGuard)
  @Scopes('query:read')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async query(
    @Body() dto: CreateQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.synthesis.answer(
      dto.question,
      user.userId,
      user.organizationId,
      canSeePrivateDocuments(user),
      dto.conversationId,
    );
  }

  // Any authenticated role -- each user's own past questions/answers.
  @ApiOperation({ summary: "List the caller's own past questions/answers" })
  @Get('history')
  async myHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.listHistory(
      user.userId,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }

  // Ask page sidebar ("New Chat" / conversation list) -- always the caller's own
  // conversations, no owner cross-user view. Kept as separate routes from history/all so
  // that endpoint's existing consumers are unaffected.
  @ApiOperation({ summary: "List the caller's own query conversations" })
  @Get('conversations')
  async listConversations(@CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.listConversations(user.userId, user.organizationId);
  }

  @ApiOperation({
    summary: "Get the messages in one of the caller's own conversations",
  })
  @Get('conversations/:id')
  async conversationMessages(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.synthesis.getConversationMessages(
      id,
      user.userId,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }

  // Owner-only audit view across every user's query history within the caller's own org.
  @ApiOperation({
    summary: "Owner audit view across every org member's query history",
  })
  @UseGuards(RolesGuard)
  @Roles('owner')
  @Get('history/all')
  async allHistory(@CurrentUser() user: AuthenticatedUser) {
    return this.synthesis.listAllHistory(
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }

  // Owner-only register of past queries that surfaced a knowledge gap. Separate route/scope
  // from history/all so existing consumers of that endpoint are unaffected.
  @ApiOperation({
    summary:
      'List past queries that surfaced a knowledge gap (Knowledge Gaps triage register)',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('gaps:read')
  @Get('gaps')
  async gapRegister(
    @Query() query: ListGapsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.synthesis.listGapRegister(
      user.organizationId,
      canSeePrivateDocuments(user),
      query.page ?? 1,
      query.pageSize ?? 20,
      {
        status: query.status,
        severity: query.severity,
        assignedOwner: query.assignedOwner,
      },
    );
  }

  // Triage actions -- assign owner, set severity, change status (including the mockup's
  // explicit "Mark resolved" shortcut, which the frontend implements as status: 'resolved').
  @ApiOperation({
    summary:
      "Update a knowledge gap's triage state (assigned owner, severity, status)",
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('gaps:write')
  @Patch('gaps/:synthesisId')
  async updateGap(
    @Param('synthesisId') synthesisId: string,
    @Body() dto: UpdateKnowledgeGapDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.synthesis.updateGapWorkflow(
      synthesisId,
      user.organizationId,
      canSeePrivateDocuments(user),
      dto,
    );
  }

  @ApiOperation({
    summary: 'Suggest documents that might close a given knowledge gap',
  })
  @UseGuards(RolesGuard, ScopesGuard)
  @Roles('owner')
  @Scopes('gaps:read')
  @Get('gaps/:synthesisId/recommended-documents')
  async gapRecommendedDocuments(
    @Param('synthesisId') synthesisId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.synthesis.recommendedDocuments(
      synthesisId,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }
}
