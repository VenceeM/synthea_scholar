import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { AuditRunsService } from './audit-runs.service';
import { buildAuditRunPdf, type AuditReportFormat } from './audit-run-pdf.util';
import { CreateAuditRunDto } from './dto/create-audit-run.dto';
import { ListAuditRunsQueryDto } from './dto/list-audit-runs-query.dto';
import { ExportAuditRunQueryDto } from './dto/export-audit-run-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

// Owner-only entirely -- members are restricted to Query, per product decision.
@ApiTags('audit-runs')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('audit-runs')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
export class AuditRunsController {
  constructor(private readonly auditRuns: AuditRunsService) {}

  // Throttled like POST /query -- this makes a billable LLM call for the executive summary.
  @ApiOperation({
    summary:
      'Run a new audit (point-in-time snapshot over contradictions/gaps + LLM executive summary)',
  })
  @Post()
  @Scopes('audit-runs:write')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async create(
    @Body() dto: CreateAuditRunDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.auditRuns.create(
      dto,
      user.organizationId,
      user.userId,
      canSeePrivateDocuments(user),
    );
  }

  @ApiOperation({
    summary:
      'List past audit runs (Reports), filterable by date/risk/department/team',
  })
  @Get()
  @Scopes('audit-runs:read')
  async list(
    @Query() query: ListAuditRunsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.auditRuns.list(
      user.organizationId,
      query.page ?? 1,
      query.pageSize ?? 20,
      {
        from: query.from,
        to: query.to,
        riskLevel: query.riskLevel,
        department: query.department,
        team: query.team,
      },
    );
  }

  @ApiOperation({ summary: 'Get a single audit run by id' })
  @Get(':id')
  @Scopes('audit-runs:read')
  async getById(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.auditRuns.getById(
      id,
      user.organizationId,
      canSeePrivateDocuments(user),
    );
  }

  @ApiOperation({
    summary:
      'Export an audit run as a PDF report (technical or compliance format)',
  })
  @Get(':id/pdf')
  @Scopes('audit-runs:read')
  async exportPdf(
    @Param('id') id: string,
    @Query() query: ExportAuditRunQueryDto,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StreamableFile> {
    const format: AuditReportFormat = query.format ?? 'technical';
    const [run, organizationName, trend] = await Promise.all([
      this.auditRuns.getById(
        id,
        user.organizationId,
        canSeePrivateDocuments(user),
      ),
      format === 'compliance'
        ? this.auditRuns.getOrganizationName(user.organizationId)
        : Promise.resolve(undefined),
      this.auditRuns.getTrend(user.organizationId),
    ]);
    const buffer = await buildAuditRunPdf(run, format, organizationName, trend);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="audit-${run.number}-${format}.pdf"`,
    });

    return new StreamableFile(buffer);
  }
}
