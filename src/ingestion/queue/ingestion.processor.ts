import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DocumentParserService } from '../parsers/document-parser.service';
import { ChunkingService } from '../chunking/chunking.service';
import { EmbeddingService } from '../embedding/embedding.service';
import { ChunkEmbeddingRepository } from '../embedding/chunk-embedding.repository';
import { PipelineTrackingService } from './pipeline-tracking.service';
import { INGESTION_JOBS, INGESTION_QUEUE, IngestionJobData } from './ingestion-queue.constants';

@Injectable()
@Processor(INGESTION_QUEUE)
export class IngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    @InjectQueue(INGESTION_QUEUE) private readonly queue: Queue<IngestionJobData>,
    private readonly prisma: PrismaService,
    private readonly parser: DocumentParserService,
    private readonly chunking: ChunkingService,
    private readonly embedding: EmbeddingService,
    private readonly chunkEmbeddingRepo: ChunkEmbeddingRepository,
    private readonly tracking: PipelineTrackingService,
  ) {
    super();
  }

  async process(job: Job<IngestionJobData>): Promise<void> {
    switch (job.name) {
      case INGESTION_JOBS.PARSE_DOCUMENT:
        return this.handleParse(job.data);
      case INGESTION_JOBS.CHUNK_DOCUMENT:
        return this.handleChunk(job.data);
      case INGESTION_JOBS.EMBED_CHUNKS:
        return this.handleEmbed(job.data);
      default:
        throw new Error(`Unknown ingestion job: ${job.name}`);
    }
  }

  private async handleParse(data: IngestionJobData): Promise<void> {
    const { documentId, executionId } = data;
    const toolCall = await this.tracking.startToolCall(executionId, 'ParseDocument', { documentId });
    try {
      const document = await this.prisma.document.findUniqueOrThrow({ where: { id: documentId } });
      await this.prisma.document.update({ where: { id: documentId }, data: { status: 'parsing' } });

      const parsed = await this.parser.parse({
        sourceType: document.sourceType,
        filePath: document.filePath,
        sourceUrl: document.sourceUrl,
      });

      const existingMetadata = (document.metadata as Record<string, unknown> | null) ?? {};
      const parsedTitle = (parsed.metadata as Record<string, unknown> | undefined)?.title;
      const shouldAdoptParsedTitle = document.sourceType === 'web' && document.title === document.sourceUrl && typeof parsedTitle === 'string';

      await this.prisma.document.update({
        where: { id: documentId },
        data: {
          ...(shouldAdoptParsedTitle ? { title: parsedTitle as string } : {}),
          metadata: { ...existingMetadata, rawText: parsed.text, parseInfo: parsed.metadata ?? {} } as Prisma.InputJsonValue,
        },
      });

      await this.tracking.completeToolCall(toolCall.id, { charCount: parsed.text.length });
      await this.queue.add(INGESTION_JOBS.CHUNK_DOCUMENT, data);
    } catch (err) {
      await this.handleStageFailure(documentId, executionId, toolCall.id, 'ParseDocument', err);
      throw err;
    }
  }

  private async handleChunk(data: IngestionJobData): Promise<void> {
    const { documentId, executionId } = data;
    const toolCall = await this.tracking.startToolCall(executionId, 'ChunkDocument', { documentId });
    try {
      const document = await this.prisma.document.findUniqueOrThrow({ where: { id: documentId } });
      await this.prisma.document.update({ where: { id: documentId }, data: { status: 'chunking' } });

      const metadata = (document.metadata as Record<string, unknown> | null) ?? {};
      const rawText = metadata.rawText as string | undefined;
      if (!rawText) throw new Error('No parsed text found on document metadata');

      const chunkTexts = this.chunking.chunkText(rawText);
      if (chunkTexts.length === 0) throw new Error('Chunking produced zero chunks');

      // idempotent on retry: replace any chunks left over from a previous attempt
      await this.prisma.chunk.deleteMany({ where: { documentId } });
      await this.prisma.chunk.createMany({
        data: chunkTexts.map((content, order) => ({ documentId, content, order })),
      });

      await this.tracking.completeToolCall(toolCall.id, { chunkCount: chunkTexts.length });
      await this.queue.add(INGESTION_JOBS.EMBED_CHUNKS, data);
    } catch (err) {
      await this.handleStageFailure(documentId, executionId, toolCall.id, 'ChunkDocument', err);
      throw err;
    }
  }

  private async handleEmbed(data: IngestionJobData): Promise<void> {
    const { documentId, executionId } = data;
    const toolCall = await this.tracking.startToolCall(executionId, 'EmbedChunks', { documentId });
    try {
      await this.prisma.document.update({ where: { id: documentId }, data: { status: 'embedding' } });

      const chunks = await this.prisma.chunk.findMany({ where: { documentId }, orderBy: { order: 'asc' } });
      if (chunks.length === 0) throw new Error('No chunks found to embed');

      const vectors = await this.embedding.embedTexts(chunks.map((c) => c.content));
      if (vectors.length !== chunks.length) throw new Error('Embedding count did not match chunk count');

      for (let i = 0; i < chunks.length; i++) {
        await this.chunkEmbeddingRepo.writeEmbedding(chunks[i].id, vectors[i]);
      }

      await this.prisma.document.update({ where: { id: documentId }, data: { status: 'chunked' } });
      await this.tracking.completeToolCall(toolCall.id, { embeddedCount: chunks.length });
      await this.tracking.completeExecution(executionId);
    } catch (err) {
      await this.handleStageFailure(documentId, executionId, toolCall.id, 'EmbedChunks', err);
      throw err;
    }
  }

  private async handleStageFailure(
    documentId: string,
    executionId: string,
    toolCallId: string,
    stage: string,
    err: unknown,
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error(`${stage} failed for document ${documentId}: ${message}`);

    await this.tracking.failToolCall(toolCallId, message);
    await this.tracking.failExecution(executionId, message);
    await this.prisma.document
      .update({ where: { id: documentId }, data: { status: 'failed' } })
      .catch(() => undefined);
    await this.tracking.log('error', `Ingestion stage failed: ${stage}`, { documentId, stage, error: message }, executionId);
  }
}
