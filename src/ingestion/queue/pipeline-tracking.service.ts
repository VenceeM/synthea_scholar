import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Thin wrapper around the framework's Task/Execution/ToolCall/Log models so pipeline
 * stages don't reimplement this bookkeeping. Log metadata must stay free of secrets/raw
 * payloads (Phase 2 logging discipline) -- callers pass already-sanitized metadata.
 */
@Injectable()
export class PipelineTrackingService {
  constructor(private readonly prisma: PrismaService) {}

  async getOrCreateTool(name: string) {
    const existing = await this.prisma.tool.findUnique({ where: { name } });
    if (existing) return existing;
    return this.prisma.tool.create({ data: { name } });
  }

  async startToolCall(executionId: string, toolName: string, input?: Prisma.InputJsonValue) {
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

  async completeExecution(executionId: string) {
    const execution = await this.prisma.execution.update({
      where: { id: executionId },
      data: { status: 'succeeded', finishedAt: new Date() },
    });
    await this.prisma.task.update({
      where: { id: execution.taskId },
      data: { status: 'completed' },
    });
  }

  async failExecution(executionId: string, error: string) {
    const execution = await this.prisma.execution.update({
      where: { id: executionId },
      data: { status: 'failed', error, finishedAt: new Date() },
    });
    await this.prisma.task.update({
      where: { id: execution.taskId },
      data: { status: 'failed' },
    });
  }

  async log(level: 'info' | 'warn' | 'error', message: string, metadata: Prisma.InputJsonValue, executionId?: string) {
    await this.prisma.log.create({ data: { level, message, metadata, executionId } });
  }
}
