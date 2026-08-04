import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TENANT_PRISMA } from '../../prisma/prisma.module';
import type { TenantPrismaClient } from '../../prisma/prisma.module';

/**
 * Thin wrapper around the framework's Task/Execution/ToolCall/Log models so pipeline
 * stages don't reimplement this bookkeeping. Log metadata must stay free of secrets/raw
 * payloads (Phase 2 logging discipline) -- callers pass already-sanitized metadata.
 *
 * Execution/ToolCall/Log/Tool have no organizationId column of their own -- they inherit
 * tenancy through Task, same as Chunk/Claim inherit through Document -- so the plain client
 * is correct for those. Task itself IS tenant-scoped, so completeExecution/failExecution take
 * organizationId explicitly and go through tenantPrisma for the Task update.
 */
@Injectable()
export class PipelineTrackingService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
  ) {}

  async getOrCreateTool(name: string) {
    const existing = await this.prisma.tool.findUnique({ where: { name } });
    if (existing) return existing;
    return this.prisma.tool.create({ data: { name } });
  }

  async startToolCall(
    executionId: string,
    toolName: string,
    input?: Prisma.InputJsonValue,
  ) {
    const tool = await this.getOrCreateTool(toolName);
    return this.prisma.toolCall.create({
      data: { executionId, toolId: tool.id, status: 'running', input },
    });
  }

  async completeToolCall(toolCallId: string, output?: Prisma.InputJsonValue) {
    await this.prisma.toolCall.update({
      where: { id: toolCallId },
      data: { status: 'succeeded', output, finishedAt: new Date() },
    });
  }

  async failToolCall(toolCallId: string, error: string) {
    await this.prisma.toolCall.update({
      where: { id: toolCallId },
      data: { status: 'failed', error, finishedAt: new Date() },
    });
  }

  async completeExecution(executionId: string, organizationId: string) {
    const execution = await this.prisma.execution.update({
      where: { id: executionId },
      data: { status: 'succeeded', finishedAt: new Date() },
    });
    await this.tenantPrisma.task.update({
      where: { id: execution.taskId, organizationId },
      data: { status: 'completed' },
    });
  }

  async failExecution(
    executionId: string,
    error: string,
    organizationId: string,
  ) {
    const execution = await this.prisma.execution.update({
      where: { id: executionId },
      data: { status: 'failed', error, finishedAt: new Date() },
    });
    await this.tenantPrisma.task.update({
      where: { id: execution.taskId, organizationId },
      data: { status: 'failed' },
    });
  }

  async log(
    level: 'info' | 'warn' | 'error',
    message: string,
    metadata: Prisma.InputJsonValue,
    executionId?: string,
  ) {
    await this.prisma.log.create({
      data: { level, message, metadata, executionId },
    });
  }
}
