import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AuditRun, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';
import {
  ContradictionsService,
  ContradictionSummary,
} from '../contradictions/contradictions.service';
import {
  SynthesisService,
  GapEntryResponse,
} from '../synthesis/synthesis.service';
import { LlmService } from '../extraction/llm/llm.service';
import { PromptService } from '../extraction/prompts/prompt.service';
import {
  DashboardService,
  HealthScoreFactor,
} from '../dashboard/dashboard.service';
import {
  AUDIT_SUMMARY_PROMPT_NAME,
  AUDIT_SUMMARY_SYSTEM_PROMPT,
} from '../extraction/prompts/prompt-texts';
import { stripCodeFences } from '../extraction/parsing.util';
import { CreateAuditRunDto } from './dto/create-audit-run.dto';

const DEFAULT_TYPES = ['contradictions', 'gaps', 'outdated'] as const;
const EXAMPLE_CAP = 10;

// A document is flagged "outdated" purely against its OWN stated "Effective [date]" header
// (e.g. "Effective 2026-01-01") -- never by comparing it to another, newer document. That
// distinction matters: the project's hard rule against asserting which of two conflicting
// claims is "correct" applies here too, even though this heuristic isn't LLM-based -- picking
// the newer of two conflicting documents as "right" would be exactly that kind of assertion.
// 180 days (~6 months) is a business default for HR/policy content, not empirically tuned --
// same "confirmed against real data, revisit if it looks off" posture as the concept-merge
// distance thresholds in concept-resolution.service.ts.
const OUTDATED_DOCUMENT_THRESHOLD_DAYS = 180;
const EFFECTIVE_DATE_PATTERN = /Effective\s+(\d{4}-\d{2}-\d{2})/i;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Same bands as Executive Dashboard's healthTone (src/app/executive-dashboard/page.tsx),
// mirrored here so "Risk Level" filtering means the same thing it displays as elsewhere.
const RISK_LEVEL_RANGES: Record<string, { gte?: number; lt?: number }> = {
  low: { gte: 80 },
  medium: { gte: 60, lt: 80 },
  high: { lt: 60 },
};

type CreatedBy = {
  email: string;
  department: string | null;
  team: string | null;
} | null;
type AuditRunRow = AuditRun & { createdBy: CreatedBy };

const CREATED_BY_SELECT = {
  select: { email: true, department: true, team: true },
} as const;

export interface OutdatedDocumentSummary {
  id: string;
  title: string;
  effectiveDate: string; // ISO date (YYYY-MM-DD), as stated in the document itself
  daysSinceEffective: number;
}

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
  outdatedCount: number;
  healthScore: number | null;
  createdByEmail: string | null;
  department: string | null;
  team: string | null;
  createdAt: Date;
}

// Gap-flagged Synthesis rows asking the same (normalized) question are consolidated into one
// GapFindingGroup rather than listed once per occurrence -- a client asking "how many leave do
// I have?" three times should read as one finding, not three identical report entries. Extends
// GapEntryResponse (using the most recent occurrence's full detail: citations, contradictions,
// etc.) plus a synthesized headline and how many times it was actually asked.
export interface GapFindingGroup extends GapEntryResponse {
  findingTitle: string;
  occurrenceCount: number;
}

interface StoredGapFindingGroup {
  findingTitle: string;
  synthesisIds: string[];
}

export interface AuditRunDetail extends AuditRunSummary {
  executiveSummary: string | null;
  contradictions: ContradictionSummary[];
  gaps: GapFindingGroup[];
  outdatedDocuments: OutdatedDocumentSummary[];
  healthScoreBreakdown: HealthScoreFactor[];
}

function normalizeQuestion(question: string): string {
  return question
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[?.!]+$/, '');
}

// Groups already-fetched gaps (expected newest-first, matching SynthesisService.listGapsByIds'
// ordering) by normalized question text. Each group is itself newest-first, so group[0] is the
// most recent occurrence -- used as the representative for citations/claims, on the same "live
// re-check, prefer freshest" convention as elsewhere. Groups are ordered by their own most
// recent occurrence, descending.
function groupGapsByQuestion(gaps: GapEntryResponse[]): GapEntryResponse[][] {
  const byKey = new Map<string, GapEntryResponse[]>();
  for (const gap of gaps) {
    const key = normalizeQuestion(gap.question);
    const list = byKey.get(key) ?? [];
    list.push(gap);
    byKey.set(key, list);
  }
  return [...byKey.values()].sort(
    (a, b) =>
      new Date(b[0].createdAt).getTime() - new Date(a[0].createdAt).getTime(),
  );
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
    const types =
      dto.types && dto.types.length > 0 ? dto.types : [...DEFAULT_TYPES];

    const resolvedDocumentIds = await this.resolveDocumentScope(
      dto,
      organizationId,
    );
    const documentCount = resolvedDocumentIds.length;

    const claimCount = resolvedDocumentIds.length
      ? await this.prisma.claim.count({
          where: { chunk: { documentId: { in: resolvedDocumentIds } } },
        })
      : 0;

    const contradictionIds = types.includes('contradictions')
      ? await this.resolveContradictionIds(
          dto.scope,
          resolvedDocumentIds,
          organizationId,
        )
      : [];
    const gapSynthesisIds = types.includes('gaps')
      ? await this.resolveGapIds(dto.scope, resolvedDocumentIds, organizationId)
      : [];
    const outdatedDocuments = types.includes('outdated')
      ? await this.resolveOutdatedDocuments(resolvedDocumentIds, organizationId)
      : [];

    const [contradictionDetails, gapDetails] = await Promise.all([
      this.contradictions.listByIds(
        contradictionIds,
        organizationId,
        canSeePrivate,
      ),
      this.synthesis.listGapsByIds(
        gapSynthesisIds,
        organizationId,
        canSeePrivate,
      ),
    ]);
    const gapGroups = groupGapsByQuestion(gapDetails);

    const { summary: executiveSummary, gapFindingTitles } =
      await this.generateExecutiveSummary(
        documentCount,
        claimCount,
        contradictionDetails,
        gapGroups,
        outdatedDocuments,
      );
    const { display: gapFindingGroups, stored: storedGapFindingGroups } =
      this.buildGapFindingGroups(gapGroups, gapFindingTitles);

    // Org-wide snapshot, independent of this run's own scope -- see schema comment on
    // AuditRun.healthScore: keeps the Knowledge Health trend tracking one consistent number.
    const { healthScore, healthScoreBreakdown } = await this.dashboard.getStats(
      organizationId,
      canSeePrivate,
    );

    const number =
      (await this.tenantPrisma.auditRun.count({ where: { organizationId } })) +
      1;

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
        // Distinct-question count, not raw occurrence count -- the same question asked N times
        // is one finding, matching what gapFindingGroups actually shows.
        gapCount: gapFindingGroups.length,
        outdatedCount: outdatedDocuments.length,
        contradictionIds,
        gapSynthesisIds,
        outdatedDocumentIds: outdatedDocuments.map((d) => d.id),
        gapFindingGroups:
          storedGapFindingGroups satisfies StoredGapFindingGroup[] as unknown as Prisma.InputJsonValue,
        healthScoreBreakdown:
          healthScoreBreakdown satisfies HealthScoreFactor[] as unknown as Prisma.InputJsonValue,
        healthScore,
        executiveSummary,
        createdByUserId: userId,
      },
      include: { createdBy: CREATED_BY_SELECT },
    });

    return this.toDetail(
      run,
      contradictionDetails,
      gapFindingGroups,
      outdatedDocuments,
      healthScoreBreakdown,
    );
  }

  async list(
    organizationId: string,
    page: number,
    pageSize: number,
    filters: {
      from?: string;
      to?: string;
      riskLevel?: string;
      department?: string;
      team?: string;
    } = {},
  ): Promise<{
    items: AuditRunSummary[];
    total: number;
    page: number;
    pageSize: number;
  }> {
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
  async getOrganizationName(
    organizationId: string,
  ): Promise<string | undefined> {
    const org = await this.tenantPrisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true },
    });
    return org?.name;
  }

  private buildListWhere(
    organizationId: string,
    filters: {
      from?: string;
      to?: string;
      riskLevel?: string;
      department?: string;
      team?: string;
    },
  ) {
    const { from, to, riskLevel, department, team } = filters;
    const range = riskLevel ? RISK_LEVEL_RANGES[riskLevel] : undefined;
    return {
      organizationId,
      ...((from || to) && {
        createdAt: {
          ...(from && { gte: new Date(from) }),
          ...(to && { lte: new Date(to) }),
        },
      }),
      ...(range && { healthScore: range }),
      ...((department || team) && {
        createdBy: {
          is: { ...(department && { department }), ...(team && { team }) },
        },
      }),
    };
  }

  async getById(
    id: string,
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<AuditRunDetail> {
    const run = await this.tenantPrisma.auditRun.findUnique({
      where: orgScopedId(id, organizationId),
      include: { createdBy: CREATED_BY_SELECT },
    });
    if (!run) throw new NotFoundException('Audit run not found');
    const [contradictionDetails, gapFindingGroups, outdatedDocuments] =
      await Promise.all([
        this.contradictions.listByIds(
          run.contradictionIds,
          organizationId,
          canSeePrivate,
        ),
        this.hydrateGapFindingGroups(
          run.gapFindingGroups,
          run.gapSynthesisIds,
          organizationId,
          canSeePrivate,
        ),
        this.hydrateOutdatedDocuments(run.outdatedDocumentIds, organizationId),
      ]);
    return this.toDetail(
      run,
      contradictionDetails,
      gapFindingGroups,
      outdatedDocuments,
      parseHealthScoreBreakdown(run.healthScoreBreakdown),
    );
  }

  /**
   * Recent org-wide health-score/contradiction-count history for the PDF's Trend Analysis
   * section -- ascending by run number so charts read left-to-right, oldest first. Org-wide
   * and scope-independent by design, same reasoning as healthScore itself (see schema comment):
   * one consistent trend line regardless of which document subset any individual run audited.
   */
  async getTrend(
    organizationId: string,
    limit = 6,
  ): Promise<AuditTrendPoint[]> {
    const rows = await this.tenantPrisma.auditRun.findMany({
      where: { organizationId },
      orderBy: { number: 'desc' },
      take: limit,
      select: {
        number: true,
        createdAt: true,
        healthScore: true,
        contradictionCount: true,
      },
    });
    return rows.reverse();
  }

  private async resolveDocumentScope(
    dto: CreateAuditRunDto,
    organizationId: string,
  ): Promise<string[]> {
    if (dto.scope === 'all') {
      const docs = await this.tenantPrisma.document.findMany({
        where: { organizationId },
        select: { id: true },
      });
      return docs.map((d) => d.id);
    }

    const requested = dto.documentIds ?? [];
    if (requested.length === 0) {
      throw new BadRequestException(
        'documentIds is required when scope is "documents"',
      );
    }
    const docs = await this.tenantPrisma.document.findMany({
      where: { id: { in: requested }, organizationId },
      select: { id: true },
    });
    if (docs.length !== requested.length) {
      throw new BadRequestException(
        'One or more documentIds do not belong to your organization',
      );
    }
    return docs.map((d) => d.id);
  }

  // scope="all": every open contradiction in the org, unfiltered (matches Reports/Executive
  // Dashboard behavior). scope="documents": only ones where at least one side's source
  // document is in the selected set.
  private async resolveContradictionIds(
    scope: string,
    resolvedDocumentIds: string[],
    organizationId: string,
  ): Promise<string[]> {
    const openContradictions = await this.tenantPrisma.contradiction.findMany({
      where: { organizationId, status: 'open' },
      select: { id: true, claimAId: true, claimBId: true },
    });
    if (scope === 'all') return openContradictions.map((c) => c.id);

    const claimIds = [
      ...new Set(openContradictions.flatMap((c) => [c.claimAId, c.claimBId])),
    ];
    const docIdByClaim = await this.claimDocumentMap(claimIds);
    const scopeSet = new Set(resolvedDocumentIds);
    return openContradictions
      .filter(
        (c) =>
          scopeSet.has(docIdByClaim.get(c.claimAId) ?? '') ||
          scopeSet.has(docIdByClaim.get(c.claimBId) ?? ''),
      )
      .map((c) => c.id);
  }

  // scope="all": every gap-flagged query in the org, unfiltered -- including ones that cited
  // zero claims (the "no info at all" case, which by definition can't be tied to any document
  // subset). scope="documents": only ones citing a claim sourced from the selected set, which
  // means zero-citedClaims gaps can never appear here -- disclosed limitation, not a bug.
  private async resolveGapIds(
    scope: string,
    resolvedDocumentIds: string[],
    organizationId: string,
  ): Promise<string[]> {
    const gapRows = await this.tenantPrisma.synthesis.findMany({
      // The KnowledgeGap relation's existence is the source of truth for "is this a genuine
      // gap" (see SynthesisService.answer's creation condition), not the raw `gaps` JSON blob.
      where: { organizationId, knowledgeGap: { isNot: null } },
      select: { id: true, citedClaims: true },
    });
    if (scope === 'all') return gapRows.map((r) => r.id);

    const claimIds = [...new Set(gapRows.flatMap((r) => r.citedClaims))];
    const docIdByClaim = await this.claimDocumentMap(claimIds);
    const scopeSet = new Set(resolvedDocumentIds);
    return gapRows
      .filter((r) =>
        r.citedClaims.some((id) => scopeSet.has(docIdByClaim.get(id) ?? '')),
      )
      .map((r) => r.id);
  }

  // Directly document-based (unlike contradictions/gaps), so resolvedDocumentIds alone is
  // already the correct scope -- no separate scope="all" branch needed. Filters to documents
  // past OUTDATED_DOCUMENT_THRESHOLD_DAYS; a document with no parseable "Effective" date is
  // silently skipped rather than flagged, since there's nothing to compare against (absence of
  // a stated date is not evidence of staleness).
  private async resolveOutdatedDocuments(
    resolvedDocumentIds: string[],
    organizationId: string,
  ): Promise<OutdatedDocumentSummary[]> {
    const all = await this.hydrateOutdatedDocuments(
      resolvedDocumentIds,
      organizationId,
    );
    return all.filter(
      (d) => d.daysSinceEffective >= OUTDATED_DOCUMENT_THRESHOLD_DAYS,
    );
  }

  // Recomputes daysSinceEffective relative to now rather than freezing it at audit-creation
  // time -- same "live re-check" convention as citation privacy/contradiction severity
  // elsewhere. Age only increases, so a document already past the threshold can never drop
  // back below it; this only needs to re-derive the display value and tolerate a document
  // having since been deleted (findMany simply returns fewer rows, same as contradictions'
  // "claim since deleted" tolerance).
  private async hydrateOutdatedDocuments(
    documentIds: string[],
    organizationId: string,
  ): Promise<OutdatedDocumentSummary[]> {
    if (documentIds.length === 0) return [];
    const documents = await this.tenantPrisma.document.findMany({
      where: { id: { in: documentIds }, organizationId },
      select: { id: true, title: true, metadata: true },
    });
    const now = Date.now();
    const results: OutdatedDocumentSummary[] = [];
    for (const doc of documents) {
      const rawText =
        (doc.metadata as { rawText?: string } | null)?.rawText ?? '';
      const match = rawText.match(EFFECTIVE_DATE_PATTERN);
      if (!match) continue;
      const effectiveDate = new Date(match[1]);
      if (Number.isNaN(effectiveDate.getTime())) continue;
      results.push({
        id: doc.id,
        title: doc.title,
        effectiveDate: match[1],
        daysSinceEffective: Math.floor(
          (now - effectiveDate.getTime()) / MS_PER_DAY,
        ),
      });
    }
    return results.sort((a, b) => b.daysSinceEffective - a.daysSinceEffective);
  }

  private async claimDocumentMap(
    claimIds: string[],
  ): Promise<Map<string, string>> {
    if (claimIds.length === 0) return new Map();
    const claims = await this.prisma.claim.findMany({
      where: { id: { in: claimIds } },
      select: { id: true, chunk: { select: { documentId: true } } },
    });
    return new Map(claims.map((c) => [c.id, c.chunk.documentId]));
  }

  // Also generates the gap finding headlines in this same call (no extra LLM pass) -- see
  // buildGapFindingGroups for the deterministic fallback applied per-group when the model
  // omits an entry, returns the wrong count, or the call fails outright.
  private async generateExecutiveSummary(
    documentCount: number,
    claimCount: number,
    contradictions: ContradictionSummary[],
    gapGroups: GapEntryResponse[][],
    outdatedDocuments: OutdatedDocumentSummary[],
  ): Promise<{ summary: string; gapFindingTitles: string[] }> {
    const fallbackSummary = `Audited ${documentCount} document(s) and ${claimCount} claim(s). Found ${contradictions.length} open contradiction(s), ${gapGroups.length} knowledge gap finding(s), and ${outdatedDocuments.length} outdated document(s).`;
    try {
      const systemPrompt = await this.prompts.getOrCreate(
        AUDIT_SUMMARY_PROMPT_NAME,
        AUDIT_SUMMARY_SYSTEM_PROMPT,
      );
      const contradictionExamples =
        contradictions
          .slice(0, EXAMPLE_CAP)
          .map(
            (c) =>
              `- ${c.concept?.name ?? 'unknown concept'}: "${c.claimA?.text ?? ''}" vs "${c.claimB?.text ?? ''}"`,
          )
          .join('\n') || '(none)';
      const cappedGapGroups = gapGroups.slice(0, EXAMPLE_CAP);
      const gapGroupLines =
        cappedGapGroups
          .map(
            (group, i) =>
              `${i}. "${group[0].question}" (asked ${group.length} time${group.length > 1 ? 's' : ''}) -- gap: ${group[0].gaps || '(no detail)'}`,
          )
          .join('\n') || '(none)';
      const outdatedExamples =
        outdatedDocuments
          .slice(0, EXAMPLE_CAP)
          .map(
            (d) =>
              `- "${d.title}" (effective ${d.effectiveDate}, ${d.daysSinceEffective} days ago)`,
          )
          .join('\n') || '(none)';
      const userMessage = `Documents in scope: ${documentCount}
Claims in scope: ${claimCount}

Open contradictions: ${contradictions.length}${contradictions.length > EXAMPLE_CAP ? ` (showing first ${EXAMPLE_CAP})` : ''}
${contradictionExamples}

Knowledge gap groups: ${gapGroups.length}${gapGroups.length > EXAMPLE_CAP ? ` (showing first ${EXAMPLE_CAP})` : ''}
${gapGroupLines}

Outdated documents (past their stated effective date by more than ${OUTDATED_DOCUMENT_THRESHOLD_DAYS} days): ${outdatedDocuments.length}${outdatedDocuments.length > EXAMPLE_CAP ? ` (showing first ${EXAMPLE_CAP})` : ''}
${outdatedExamples}`;

      const raw = await this.llm.complete(systemPrompt, userMessage);
      const parsed = JSON.parse(stripCodeFences(raw)) as {
        summary?: unknown;
        gapFindingTitles?: unknown;
      };
      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary
          : fallbackSummary;
      const gapFindingTitles = Array.isArray(parsed.gapFindingTitles)
        ? parsed.gapFindingTitles.filter(
            (t): t is string => typeof t === 'string',
          )
        : [];
      return { summary, gapFindingTitles };
    } catch (err) {
      this.logger.warn(
        `Audit summary LLM call failed: ${(err as Error).message}`,
      );
      return { summary: fallbackSummary, gapFindingTitles: [] };
    }
  }

  // Zips each group's most recent occurrence with its LLM-synthesized title, falling back to
  // the group's own "gaps" text (never invented, always truthful even if less polished) when
  // the model omitted that index, returned a non-string, or the whole call failed -- same
  // "never trust the model's own count-following, always index-check" posture used throughout
  // this pipeline (see contradiction.service.ts, synthesis.service.ts). Also returns the
  // storage-shaped snapshot (title + every occurrence's id) to persist on the AuditRun row.
  private buildGapFindingGroups(
    gapGroups: GapEntryResponse[][],
    titles: string[],
  ): { display: GapFindingGroup[]; stored: StoredGapFindingGroup[] } {
    const display: GapFindingGroup[] = [];
    const stored: StoredGapFindingGroup[] = [];
    gapGroups.forEach((group, i) => {
      const representative = group[0];
      const findingTitle =
        titles[i]?.trim() || representative.gaps || representative.question;
      display.push({
        ...representative,
        findingTitle,
        occurrenceCount: group.length,
      });
      stored.push({ findingTitle, synthesisIds: group.map((g) => g.id) });
    });
    return { display, stored };
  }

  // getById()'s counterpart to buildGapFindingGroups -- reads the persisted snapshot (titles
  // generated once at creation time, never re-queried from the model on every view) and
  // re-hydrates each group's representative with live claim/citation/privacy data via the
  // existing batched listGapsByIds, same "live re-check" convention as contradictions/citations
  // elsewhere. Runs created before this field existed have gapFindingGroups=null; falls back to
  // one ungrouped, untitled finding per occurrence rather than losing the data entirely.
  private async hydrateGapFindingGroups(
    stored: unknown,
    gapSynthesisIds: string[],
    organizationId: string,
    canSeePrivate: boolean,
  ): Promise<GapFindingGroup[]> {
    const allGaps = await this.synthesis.listGapsByIds(
      gapSynthesisIds,
      organizationId,
      canSeePrivate,
    );
    const gapsById = new Map(allGaps.map((g) => [g.id, g]));

    const groups = Array.isArray(stored)
      ? (stored as StoredGapFindingGroup[])
      : null;
    if (!groups) {
      return allGaps.map((g) => ({
        ...g,
        findingTitle: g.question,
        occurrenceCount: 1,
      }));
    }

    const result: GapFindingGroup[] = [];
    for (const group of groups) {
      // The representative (most recent occurrence) may itself have been deleted/gone private
      // since this run was created -- fall back to the next-available occurrence in the group,
      // same tolerance as a contradiction whose claim has since vanished.
      const available = group.synthesisIds
        .map((id) => gapsById.get(id))
        .filter((g): g is GapEntryResponse => Boolean(g));
      if (available.length === 0) continue;
      result.push({
        ...available[0],
        findingTitle: group.findingTitle,
        occurrenceCount: group.synthesisIds.length,
      });
    }
    return result;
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
      outdatedCount: run.outdatedCount,
      healthScore: run.healthScore,
      createdByEmail: run.createdBy?.email ?? null,
      department: run.createdBy?.department ?? null,
      team: run.createdBy?.team ?? null,
      createdAt: run.createdAt,
    };
  }

  private toDetail(
    run: AuditRunRow,
    contradictions: ContradictionSummary[],
    gaps: GapFindingGroup[],
    outdatedDocuments: OutdatedDocumentSummary[],
    healthScoreBreakdown: HealthScoreFactor[],
  ): AuditRunDetail {
    return {
      ...this.toSummary(run),
      executiveSummary: run.executiveSummary,
      contradictions,
      gaps,
      outdatedDocuments,
      healthScoreBreakdown,
    };
  }
}

// Runs created before this field existed have healthScoreBreakdown=null -- fall back to an
// empty breakdown (the UI shows just the headline score with no explanatory table) rather than
// fabricating factor values that were never actually computed for that historical run.
function parseHealthScoreBreakdown(stored: unknown): HealthScoreFactor[] {
  return Array.isArray(stored) ? (stored as HealthScoreFactor[]) : [];
}
