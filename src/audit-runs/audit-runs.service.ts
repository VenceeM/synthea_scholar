import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { AuditRun } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';
import { ContradictionsService, ContradictionSummary } from '../contradictions/contradictions.service';
import { SynthesisService, GapEntryResponse } from '../synthesis/synthesis.service';
import { LlmService } from '../extraction/llm/llm.service';
import { PromptService } from '../extraction/prompts/prompt.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { AUDIT_SUMMARY_PROMPT_NAME, AUDIT_SUMMARY_SYSTEM_PROMPT } from '../extraction/prompts/prompt-texts';
import { stripCodeFences } from '../extraction/parsing.util';
import { CreateAuditRunDto } from './dto/create-audit-run.dto';

const DEFAULT_TYPES = ['contradictions', 'gaps'] as const;
const EXAMPLE_CAP = 10;

// Same bands as Executive Dashboard's healthTone (src/app/executive-dashboard/page.tsx),
// mirrored here so "Risk Level" filtering means the same thing it displays as elsewhere.
const RISK_LEVEL_RANGES: Record<string, { gte?: number; lt?: number }> = {
  low: { gte: 80 },
  medium: { gte: 60, lt: 80 },
  high: { lt: 60 },
};

type CreatedBy = { email: string; department: string | null; team: string | null } | null;
type AuditRunRow = AuditRun & { createdBy: CreatedBy };

const CREATED_BY_SELECT = { select: { email: true, department: true, team: true } } as const;

export interface AuditRunSummary {
  id: string;
  number: number;
  scope: string;
  documentIds: string[];
  types: string[];
  documentCount: number;
  claimCount: number;
  contradictionCount: number;
  gapCount: number;
  healthScore: number | null;
  createdByEmail: string | null;
  department: string | null;
  team: string | null;
  createdAt: Date;
}

export interface AuditRunDetail extends AuditRunSummary {
  executiveSummary: string | null;
  contradictions: ContradictionSummary[];
  gaps: GapEntryResponse[];
}

export interface AuditTrendPoint {
  number: number;
  createdAt: Date;
  healthScore: number | null;
  contradictionCount: number;
}

@Injectable()
export class AuditRunsService {
  private readonly logger = new Logger(AuditRunsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly contradictions: ContradictionsService,
    private readonly synthesis: SynthesisService,
    private readonly llm: LlmService,
    private readonly prompts: PromptService,
    private readonly dashboard: DashboardService,
  ) {}

  async create(
    dto: CreateAuditRunDto,
    organizationId: string,
    userId: string,
    canSeePrivate: boolean,
  ): Promise<AuditRunDetail> {
    const types = dto.types && dto.types.length > 0 ? dto.types : [...DEFAULT_TYPES];

    const resolvedDocumentIds = await this.resolveDocumentScope(dto, organizationId);
    const documentCount = resolvedDocumentIds.length;

    const claimCount = resolvedDocumentIds.length
      ? await this.prisma.claim.count({ where: { chunk: { documentId: { in: resolvedDocumentIds } } } })
      : 0;

    const contradictionIds = types.includes('contradictions')
      ? await this.resolveContradictionIds(dto.scope, resolvedDocumentIds, organizationId)
      : [];
    const gapSynthesisIds = types.includes('gaps')
      ? await this.resolveGapIds(dto.scope, resolvedDocumentIds, organizationId)
      : [];

    const [contradictionDetails, gapDetails] = await Promise.all([
      this.contradictions.listByIds(contradictionIds, organizationId, canSeePrivate),
      this.synthesis.listGapsByIds(gapSynthesisIds, organizationId, canSeePrivate),
    ]);

    const executiveSummary = await this.generateExecutiveSummary(documentCount, claimCount, contradictionDetails, gapDetails);

    // Org-wide snapshot, independent of this run's own scope -- see schema comment on
    // AuditRun.healthScore: keeps the Knowledge Health trend tracking one consistent number.
    const { healthScore } = await this.dashboard.getStats(organizationId, canSeePrivate);

    const number = (await this.tenantPrisma.auditRun.count({ where: { organizationId } })) + 1;

    const run = await this.tenantPrisma.auditRun.create({
      data: {
        organizationId,
        number,
        scope: dto.scope,
        documentIds: dto.scope === 'documents' ? resolvedDocumentIds : [],
        types,
        documentCount,
        claimCount,
        contradictionCount: contradictionIds.length,
        gapCount: gapSynthesisIds.length,
        contradictionIds,
        gapSynthesisIds,
        healthScore,
        executiveSummary,
        createdByUserId: userId,
      },
      include: { createdBy: CREATED_BY_SELECT },
    });

    return this.toDetail(run, contradictionDetails, gapDetails);
  }

  async list(
    organizationId: string,
    page: number,
    pageSize: number,
    filters: { from?: string; to?: string; riskLevel?: string; department?: string; team?: string } = {},
  ): Promise<{ items: AuditRunSummary[]; total: number; page: number; pageSize: number }> {
    const where = this.buildListWhere(organizationId, filters);
    const [rows, total] = await Promise.all([
      this.tenantPrisma.auditRun.findMany({
        where,
        orderBy: { number: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { createdBy: CREATED_BY_SELECT },
      }),
      this.tenantPrisma.auditRun.count({ where }),
    ]);
    return { items: rows.map((r) => this.toSummary(r)), total, page, pageSize };
  }

  /** Used only for the Compliance PDF's metadata header -- not part of the general JSON API shape. */
  async getOrganizationName(organizationId: string): Promise<string | undefined> {
    const org = await this.tenantPrisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    return org?.name;
  }

  private buildListWhere(
    organizationId: string,
    filters: { from?: string; to?: string; riskLevel?: string; department?: string; team?: string },
  ) {
    const { from, to, riskLevel, department, team } = filters;
    const range = riskLevel ? RISK_LEVEL_RANGES[riskLevel] : undefined;
    return {
      organizationId,
      ...((from || to) && { createdAt: { ...(from && { gte: new Date(from) }), ...(to && { lte: new Date(to) }) } }),
      ...(range && { healthScore: range }),
      ...((department || team) && { createdBy: { is: { ...(department && { department }), ...(team && { team }) } } }),
    };
  }

  async getById(id: string, organizationId: string, canSeePrivate: boolean): Promise<AuditRunDetail> {
    const run = await this.tenantPrisma.auditRun.findUnique({
      where: orgScopedId(id, organizationId),
      include: { createdBy: CREATED_BY_SELECT },
    });
    if (!run) throw new NotFoundException('Audit run not found');
    const [contradictionDetails, gapDetails] = await Promise.all([
      this.contradictions.listByIds(run.contradictionIds, organizationId, canSeePrivate),
      this.synthesis.listGapsByIds(run.gapSynthesisIds, organizationId, canSeePrivate),
    ]);
    return this.toDetail(run, contradictionDetails, gapDetails);
  }

  /**
   * Recent org-wide health-score/contradiction-count history for the PDF's Trend Analysis
   * section -- ascending by run number so charts read left-to-right, oldest first. Org-wide
   * and scope-independent by design, same reasoning as healthScore itself (see schema comment):
   * one consistent trend line regardless of which document subset any individual run audited.
   */
  async getTrend(organizationId: string, limit = 6): Promise<AuditTrendPoint[]> {
    const rows = await this.tenantPrisma.auditRun.findMany({
      where: { organizationId },
      orderBy: { number: 'desc' },
      take: limit,
      select: { number: true, createdAt: true, healthScore: true, contradictionCount: true },
    });
    return rows.reverse();
  }

  private async resolveDocumentScope(dto: CreateAuditRunDto, organizationId: string): Promise<string[]> {
    if (dto.scope === 'all') {
      const docs = await this.tenantPrisma.document.findMany({ where: { organizationId }, select: { id: true } });
      return docs.map((d) => d.id);
    }

    const requested = dto.documentIds ?? [];
    if (requested.length === 0) {
      throw new BadRequestException('documentIds is required when scope is "documents"');
    }
    const docs = await this.tenantPrisma.document.findMany({
      where: { id: { in: requested }, organizationId },
      select: { id: true },
    });
    if (docs.length !== requested.length) {
      throw new BadRequestException('One or more documentIds do not belong to your organization');
    }
    return docs.map((d) => d.id);
  }

  // scope="all": every open contradiction in the org, unfiltered (matches Reports/Executive
  // Dashboard behavior). scope="documents": only ones where at least one side's source
  // document is in the selected set.
  private async resolveContradictionIds(scope: string, resolvedDocumentIds: string[], organizationId: string): Promise<string[]> {
    const openContradictions = await this.tenantPrisma.contradiction.findMany({
      where: { organizationId, status: 'open' },
      select: { id: true, claimAId: true, claimBId: true },
    });
    if (scope === 'all') return openContradictions.map((c) => c.id);

    const claimIds = [...new Set(openContradictions.flatMap((c) => [c.claimAId, c.claimBId]))];
    const docIdByClaim = await this.claimDocumentMap(claimIds);
    const scopeSet = new Set(resolvedDocumentIds);
    return openContradictions
      .filter((c) => scopeSet.has(docIdByClaim.get(c.claimAId) ?? '') || scopeSet.has(docIdByClaim.get(c.claimBId) ?? ''))
      .map((c) => c.id);
  }

  // scope="all": every gap-flagged query in the org, unfiltered -- including ones that cited
  // zero claims (the "no info at all" case, which by definition can't be tied to any document
  // subset). scope="documents": only ones citing a claim sourced from the selected set, which
  // means zero-citedClaims gaps can never appear here -- disclosed limitation, not a bug.
  private async resolveGapIds(scope: string, resolvedDocumentIds: string[], organizationId: string): Promise<string[]> {
    const gapRows = await this.tenantPrisma.synthesis.findMany({
      where: { organizationId, gaps: { path: ['gaps'], not: '' } },
      select: { id: true, citedClaims: true },
    });
    if (scope === 'all') return gapRows.map((r) => r.id);

    const claimIds = [...new Set(gapRows.flatMap((r) => r.citedClaims))];
    const docIdByClaim = await this.claimDocumentMap(claimIds);
    const scopeSet = new Set(resolvedDocumentIds);
    return gapRows.filter((r) => r.citedClaims.some((id) => scopeSet.has(docIdByClaim.get(id) ?? ''))).map((r) => r.id);
  }

  private async claimDocumentMap(claimIds: string[]): Promise<Map<string, string>> {
    if (claimIds.length === 0) return new Map();
    const claims = await this.prisma.claim.findMany({
      where: { id: { in: claimIds } },
      select: { id: true, chunk: { select: { documentId: true } } },
    });
    return new Map(claims.map((c) => [c.id, c.chunk.documentId]));
  }

  private async generateExecutiveSummary(
    documentCount: number,
    claimCount: number,
    contradictions: ContradictionSummary[],
    gaps: GapEntryResponse[],
  ): Promise<string> {
    const fallback = `Audited ${documentCount} document(s) and ${claimCount} claim(s). Found ${contradictions.length} open contradiction(s) and ${gaps.length} knowledge gap(s).`;
    try {
      const systemPrompt = await this.prompts.getOrCreate(AUDIT_SUMMARY_PROMPT_NAME, AUDIT_SUMMARY_SYSTEM_PROMPT);
      const contradictionExamples =
        contradictions
          .slice(0, EXAMPLE_CAP)
          .map((c) => `- ${c.concept?.name ?? 'unknown concept'}: "${c.claimA?.text ?? ''}" vs "${c.claimB?.text ?? ''}"`)
          .join('\n') || '(none)';
      const gapExamples = gaps.slice(0, EXAMPLE_CAP).map((g) => `- ${g.question}`).join('\n') || '(none)';
      const userMessage = `Documents in scope: ${documentCount}
Claims in scope: ${claimCount}

Open contradictions: ${contradictions.length}${contradictions.length > EXAMPLE_CAP ? ` (showing first ${EXAMPLE_CAP})` : ''}
${contradictionExamples}

Knowledge gaps: ${gaps.length}${gaps.length > EXAMPLE_CAP ? ` (showing first ${EXAMPLE_CAP})` : ''}
${gapExamples}`;

      const raw = await this.llm.complete(systemPrompt, userMessage);
      const parsed = JSON.parse(stripCodeFences(raw)) as { summary?: unknown };
      return typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary : fallback;
    } catch (err) {
      this.logger.warn(`Audit summary LLM call failed: ${(err as Error).message}`);
      return fallback;
    }
  }

  private toSummary(run: AuditRunRow): AuditRunSummary {
    return {
      id: run.id,
      number: run.number,
      scope: run.scope,
      documentIds: run.documentIds,
      types: run.types,
      documentCount: run.documentCount,
      claimCount: run.claimCount,
      contradictionCount: run.contradictionCount,
      gapCount: run.gapCount,
      healthScore: run.healthScore,
      createdByEmail: run.createdBy?.email ?? null,
      department: run.createdBy?.department ?? null,
      team: run.createdBy?.team ?? null,
      createdAt: run.createdAt,
    };
  }

  private toDetail(run: AuditRunRow, contradictions: ContradictionSummary[], gaps: GapEntryResponse[]): AuditRunDetail {
    return { ...this.toSummary(run), executiveSummary: run.executiveSummary, contradictions, gaps };
  }
}
