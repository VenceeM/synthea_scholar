import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TENANT_PRISMA } from '../../prisma/prisma.module';
import type { TenantPrismaClient } from '../../prisma/prisma.module';
import { DocumentParserService } from '../parsers/document-parser.service';
import { ChunkingService } from '../chunking/chunking.service';
import { EmbeddingService } from '../embedding/embedding.service';
import { ChunkEmbeddingRepository } from '../embedding/chunk-embedding.repository';
import { ExtractionService } from '../../extraction/claims/extraction.service';
import { ConceptResolutionService } from '../../extraction/concepts/concept-resolution.service';
import { ContradictionService } from '../../extraction/contradictions/contradiction.service';
import { PipelineTrackingService } from './pipeline-tracking.service';
import {
  INGESTION_JOBS,
  INGESTION_QUEUE,
  INGESTION_WORKER_CONCURRENCY,
  IngestionJobData,
} from './ingestion-queue.constants';

@Injectable()
@Processor(INGESTION_QUEUE, { concurrency: INGESTION_WORKER_CONCURRENCY })
export class IngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    @InjectQueue(INGESTION_QUEUE)
    private readonly queue: Queue<IngestionJobData>,
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    private readonly parser: DocumentParserService,
    private readonly chunking: ChunkingService,
    private readonly embedding: EmbeddingService,
    private readonly chunkEmbeddingRepo: ChunkEmbeddingRepository,
    private readonly extraction: ExtractionService,
    private readonly conceptResolution: ConceptResolutionService,
    private readonly contradiction: ContradictionService,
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
      case INGESTION_JOBS.EXTRACT_CLAIMS:
        return this.handleExtractClaims(job.data);
      case INGESTION_JOBS.RESOLVE_CONCEPTS:
        return this.handleResolveConcepts(job.data);
      case INGESTION_JOBS.BUILD_RELATIONSHIPS:
        return this.handleBuildRelationships(job.data);
      case INGESTION_JOBS.DETECT_CONTRADICTIONS:
        return this.handleDetectContradictions(job.data);
      default:
        throw new Error(`Unknown ingestion job: ${job.name}`);
    }
  }

  private async handleParse(data: IngestionJobData): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'ParseDocument',
      { documentId },
    );
    try {
      const document = await this.tenantPrisma.document.findUniqueOrThrow({
        where: { id: documentId, organizationId },
      });
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'parsing' },
      });

      const parsed = await this.parser.parse({
        sourceType: document.sourceType,
        filePath: document.filePath,
        sourceUrl: document.sourceUrl,
      });

      const existingMetadata =
        (document.metadata as Record<string, unknown> | null) ?? {};
      const parsedTitle = parsed.metadata?.title;
      const shouldAdoptParsedTitle =
        document.sourceType === 'web' &&
        document.title === document.sourceUrl &&
        typeof parsedTitle === 'string';

      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: {
          ...(shouldAdoptParsedTitle ? { title: parsedTitle } : {}),
          metadata: {
            ...existingMetadata,
            rawText: parsed.text,
            parseInfo: parsed.metadata ?? {},
          } as Prisma.InputJsonValue,
        },
      });

      await this.tracking.completeToolCall(toolCall.id, {
        charCount: parsed.text.length,
      });
      await this.queue.add(INGESTION_JOBS.CHUNK_DOCUMENT, data);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'ParseDocument',
        err,
      );
      throw err;
    }
  }

  private async handleChunk(data: IngestionJobData): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'ChunkDocument',
      { documentId },
    );
    try {
      const document = await this.tenantPrisma.document.findUniqueOrThrow({
        where: { id: documentId, organizationId },
      });
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'chunking' },
      });

      const metadata =
        (document.metadata as Record<string, unknown> | null) ?? {};
      const rawText = metadata.rawText as string | undefined;
      if (!rawText)
        throw new Error('No parsed text found on document metadata');

      const chunkTexts = this.chunking.chunkText(rawText);
      if (chunkTexts.length === 0)
        throw new Error('Chunking produced zero chunks');

      // idempotent on retry: replace any chunks left over from a previous attempt
      await this.prisma.chunk.deleteMany({ where: { documentId } });
      await this.prisma.chunk.createMany({
        data: chunkTexts.map((content, order) => ({
          documentId,
          content,
          order,
        })),
      });

      await this.tracking.completeToolCall(toolCall.id, {
        chunkCount: chunkTexts.length,
      });
      await this.queue.add(INGESTION_JOBS.EMBED_CHUNKS, data);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'ChunkDocument',
        err,
      );
      throw err;
    }
  }

  private async handleEmbed(data: IngestionJobData): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'EmbedChunks',
      { documentId },
    );
    try {
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'embedding' },
      });

      const chunks = await this.prisma.chunk.findMany({
        where: { documentId },
        orderBy: { order: 'asc' },
      });
      if (chunks.length === 0) throw new Error('No chunks found to embed');

      const vectors = await this.embedding.embedTexts(
        chunks.map((c) => c.content),
      );
      if (vectors.length !== chunks.length)
        throw new Error('Embedding count did not match chunk count');

      for (let i = 0; i < chunks.length; i++) {
        await this.chunkEmbeddingRepo.writeEmbedding(chunks[i].id, vectors[i]);
      }

      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'chunked' },
      });
      await this.tracking.completeToolCall(toolCall.id, {
        embeddedCount: chunks.length,
      });
      await this.queue.add(INGESTION_JOBS.EXTRACT_CLAIMS, data);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'EmbedChunks',
        err,
      );
      throw err;
    }
  }

  private async handleExtractClaims(data: IngestionJobData): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'ExtractClaims',
      { documentId },
    );
    try {
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'extracting_claims' },
      });

      const chunks = await this.prisma.chunk.findMany({
        where: { documentId },
        orderBy: { order: 'asc' },
      });
      let claimsExtracted = 0;
      for (const chunk of chunks) {
        claimsExtracted += await this.extraction.extractClaims(chunk.id);
      }

      await this.tracking.completeToolCall(toolCall.id, {
        chunksProcessed: chunks.length,
        claimsExtracted,
      });
      await this.queue.add(INGESTION_JOBS.RESOLVE_CONCEPTS, data);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'ExtractClaims',
        err,
      );
      throw err;
    }
  }

  private async handleResolveConcepts(data: IngestionJobData): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'ResolveConcepts',
      { documentId },
    );
    try {
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'resolving_concepts' },
      });

      const result = await this.conceptResolution.resolveConceptsForDocument(
        documentId,
        organizationId,
      );

      await this.tracking.completeToolCall(toolCall.id, result);
      await this.queue.add(INGESTION_JOBS.BUILD_RELATIONSHIPS, data);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'ResolveConcepts',
        err,
      );
      throw err;
    }
  }

  private async handleBuildRelationships(
    data: IngestionJobData,
  ): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'BuildRelationships',
      { documentId },
    );
    try {
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'building_relationships' },
      });

      const result = await this.conceptResolution.buildRelationshipsForDocument(
        documentId,
        organizationId,
      );

      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'understood' },
      });
      await this.tracking.completeToolCall(toolCall.id, result);
      await this.queue.add(INGESTION_JOBS.DETECT_CONTRADICTIONS, data);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'BuildRelationships',
        err,
      );
      throw err;
    }
  }

  private async handleDetectContradictions(
    data: IngestionJobData,
  ): Promise<void> {
    const { documentId, executionId, organizationId } = data;
    const toolCall = await this.tracking.startToolCall(
      executionId,
      'DetectContradictions',
      { documentId },
    );
    try {
      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'detecting_contradictions' },
      });

      const claims = await this.prisma.claim.findMany({
        where: { chunk: { documentId } },
        select: { id: true },
      });
      const claimIds = claims.map((c) => c.id);
      const conceptLinks = await this.prisma.conceptClaim.findMany({
        where: { claimId: { in: claimIds }, role: 'subject' },
        select: { conceptId: true },
        distinct: ['conceptId'],
      });

      let contradictionsFound = 0;
      for (const link of conceptLinks) {
        contradictionsFound += await this.contradiction.detectForConcept(
          link.conceptId,
          organizationId,
        );
      }

      await this.tenantPrisma.document.update({
        where: { id: documentId, organizationId },
        data: { status: 'analyzed' },
      });
      await this.tracking.completeToolCall(toolCall.id, {
        conceptsChecked: conceptLinks.length,
        contradictionsFound,
      });
      await this.tracking.completeExecution(executionId, organizationId);
    } catch (err) {
      await this.handleStageFailure(
        documentId,
        executionId,
        organizationId,
        toolCall.id,
        'DetectContradictions',
        err,
      );
      throw err;
    }
  }

  private async handleStageFailure(
    documentId: string,
    executionId: string,
    organizationId: string,
    toolCallId: string,
    stage: string,
    err: unknown,
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error(`${stage} failed for document ${documentId}: ${message}`);

    await this.tracking.failToolCall(toolCallId, message);
    await this.tracking.failExecution(executionId, message, organizationId);
    await this.tenantPrisma.document
      .update({
        where: { id: documentId, organizationId },
        data: { status: 'failed' },
      })
      .catch(() => undefined);
    await this.tracking.log(
      'error',
      `Ingestion stage failed: ${stage}`,
      { documentId, stage, error: message },
      executionId,
    );
  }

  // Catches failures BullMQ declares itself outside the per-stage try/catch above --
  // most notably a stalled job (e.g. the process died mid-stage and got restarted, per
  // defaultJobOptions' `attempts: 1` there's no automatic retry). Without this, the
  // Document/Execution/ToolCall rows stay stuck at their last "running" status forever,
  // even though the queue has already given up on the job. Idempotent: on the normal
  // failure path handleStageFailure already marked the document failed, so this no-ops.
  @OnWorkerEvent('failed')
  async onJobFailed(
    job: Job<IngestionJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const { documentId, executionId, taskId, organizationId } = job.data;

    const document = await this.tenantPrisma.document.findUnique({
      where: { id: documentId, organizationId },
    });
    if (!document || document.status === 'failed') return;

    const message = job.failedReason ?? error.message;
    this.logger.error(
      `Job "${job.name}" for document ${documentId} failed outside normal stage handling (likely stalled): ${message}`,
    );

    await this.prisma.toolCall.updateMany({
      where: { executionId, status: 'running' },
      data: { status: 'failed', error: message, finishedAt: new Date() },
    });
    await this.tracking.failExecution(executionId, message, organizationId);
    await this.tenantPrisma.document
      .update({
        where: { id: documentId, organizationId },
        data: { status: 'failed' },
      })
      .catch(() => undefined);
    await this.tracking.log(
      'error',
      `Ingestion job failed outside normal stage handling: ${job.name}`,
      { documentId, taskId, jobName: job.name, error: message },
      executionId,
    );
  }
}
