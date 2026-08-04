import { Inject, Injectable } from '@nestjs/common';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';

export interface AuditExecutionSummary {
  id: string;
  status: string;
  error: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  failedToolCalls: { id: string; toolId: string; error: string | null }[];
  errorLogs: { id: string; message: string; createdAt: Date }[];
}

export interface AuditTaskSummary {
  id: string;
  type: string;
  status: string;
  documentId: string | null;
  documentTitle: string | null;
  createdAt: Date;
  updatedAt: Date;
  executions: AuditExecutionSummary[];
}

@Injectable()
export class AuditService {
  constructor(
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
  ) {}

  /**
   * Owner-only document-processing audit trail. Only covers Tasks created after the
   * documentId/organizationId columns were added -- older ingestion runs won't appear
   * (documented limitation, not backfilled).
   */
  async listDocumentAudit(
    organizationId: string,
    page: number,
    pageSize: number,
  ): Promise<{
    items: AuditTaskSummary[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const where = { organizationId };
    const [tasks, total] = await Promise.all([
      this.tenantPrisma.task.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          executions: {
            include: { toolCalls: true, logs: true },
            orderBy: { startedAt: 'asc' },
          },
        },
      }),
      this.tenantPrisma.task.count({ where }),
    ]);

    const documentIds = [
      ...new Set(
        tasks.map((t) => t.documentId).filter((id): id is string => !!id),
      ),
    ];
    const documents = documentIds.length
      ? await this.tenantPrisma.document.findMany({
          where: { id: { in: documentIds }, organizationId },
          select: { id: true, title: true },
        })
      : [];
    const titleById = new Map(documents.map((d) => [d.id, d.title]));

    const items: AuditTaskSummary[] = tasks.map((task) => ({
      id: task.id,
      type: task.type,
      status: task.status,
      documentId: task.documentId,
      documentTitle: task.documentId
        ? (titleById.get(task.documentId) ?? null)
        : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      executions: task.executions.map((exec) => ({
        id: exec.id,
        status: exec.status,
        error: exec.error,
        startedAt: exec.startedAt,
        finishedAt: exec.finishedAt,
        failedToolCalls: exec.toolCalls
          .filter((tc) => tc.status === 'failed')
          .map((tc) => ({ id: tc.id, toolId: tc.toolId, error: tc.error })),
        errorLogs: exec.logs
          .filter((log) => log.level === 'error')
          .map((log) => ({
            id: log.id,
            message: log.message,
            createdAt: log.createdAt,
          })),
      })),
    }));

    return { items, total, page, pageSize };
  }
}
