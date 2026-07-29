import { randomUUID } from 'crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Res,
  StreamableFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { memoryStorage } from 'multer';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { DocumentUploadValidationPipe } from '../common/file-upload/document-upload-validation.pipe';
import { MAX_ITEMS_PER_BATCH, MAX_UPLOAD_SIZE_BYTES } from '../common/file-upload/file-upload.constants';
import { sanitizeFilename } from '../common/file-upload/sanitize-filename';
import { INGESTION_JOBS, INGESTION_QUEUE } from './queue/ingestion-queue.constants';
import type { IngestionJobData } from './queue/ingestion-queue.constants';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';

const UPLOAD_DIR = join(process.cwd(), 'uploads');

const MIME_TO_SOURCE_TYPE: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/plain': 'txt',
};

const SOURCE_TYPE_TO_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
};

const SOURCE_TYPE_TO_EXT: Record<string, string> = {
  pdf: '.pdf',
  docx: '.docx',
  txt: '.txt',
};

interface NewDocumentInput {
  title: string;
  sourceType: string;
  filePath: string | null;
  sourceUrl: string | null;
}

interface CreatedDocumentSummary {
  id: string;
  title: string;
  status: string;
  taskId: string;
}

interface BatchUploadResponse {
  created: (CreatedDocumentSummary & { source: string })[];
  failed: { source: string; error: string }[];
}

// Owner-only entirely -- members are restricted to Query, per product decision.
@Controller('documents')
@UseGuards(RolesGuard)
@Roles('owner')
export class IngestionController {
  private readonly uploadValidationPipe = new DocumentUploadValidationPipe();

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(INGESTION_QUEUE) private readonly queue: Queue<IngestionJobData>,
  ) {}

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FilesInterceptor('files', MAX_ITEMS_PER_BATCH, { storage: memoryStorage(), limits: { fileSize: MAX_UPLOAD_SIZE_BYTES } }))
  async create(
    @UploadedFiles() files: Express.Multer.File[] | undefined,
    @Body() dto: CreateDocumentDto,
  ): Promise<BatchUploadResponse> {
    const uploadedFiles = files ?? [];
    const urls = dto.urls ?? [];

    if (uploadedFiles.length === 0 && urls.length === 0) {
      throw new BadRequestException('Provide at least one file upload or url');
    }
    if (uploadedFiles.length + urls.length > MAX_ITEMS_PER_BATCH) {
      throw new BadRequestException(`Provide at most ${MAX_ITEMS_PER_BATCH} files/urls per request`);
    }

    // A custom title only makes sense when the whole batch is a single item -- for
    // multiple items each one falls back to its own filename/url as the title.
    const isSingleItem = uploadedFiles.length + urls.length === 1;

    const created: BatchUploadResponse['created'] = [];
    const failed: BatchUploadResponse['failed'] = [];

    for (const file of uploadedFiles) {
      try {
        const validated = this.uploadValidationPipe.transform(file);
        const sourceType = MIME_TO_SOURCE_TYPE[validated.mimetype];
        if (!sourceType) throw new BadRequestException(`Unsupported file type: ${validated.mimetype}`);

        await mkdir(UPLOAD_DIR, { recursive: true });
        const filePath = join(UPLOAD_DIR, `${randomUUID()}-${validated.originalname}`);
        await writeFile(filePath, validated.buffer);

        const summary = await this.createDocumentAndEnqueue({
          title: isSingleItem ? (dto.title ?? validated.originalname) : validated.originalname,
          sourceType,
          filePath,
          sourceUrl: null,
        });
        created.push({ source: file.originalname, ...summary });
      } catch (err) {
        failed.push({ source: file.originalname, error: err instanceof Error ? err.message : 'Upload failed' });
      }
    }

    for (const url of urls) {
      try {
        const summary = await this.createDocumentAndEnqueue({
          title: isSingleItem ? (dto.title ?? url) : url,
          sourceType: 'web',
          filePath: null,
          sourceUrl: url,
        });
        created.push({ source: url, ...summary });
      } catch (err) {
        failed.push({ source: url, error: err instanceof Error ? err.message : 'Upload failed' });
      }
    }

    return { created, failed };
  }

  private async createDocumentAndEnqueue(input: NewDocumentInput): Promise<CreatedDocumentSummary> {
    const document = await this.prisma.document.create({
      data: {
        title: input.title,
        sourceType: input.sourceType,
        filePath: input.filePath,
        sourceUrl: input.sourceUrl,
        status: 'pending',
      },
    });

    const task = await this.prisma.task.create({
      data: { type: 'IngestDocument', status: 'running', input: { documentId: document.id } },
    });
    const execution = await this.prisma.execution.create({ data: { taskId: task.id } });

    await this.queue.add(INGESTION_JOBS.PARSE_DOCUMENT, {
      documentId: document.id,
      taskId: task.id,
      executionId: execution.id,
    });

    return { id: document.id, title: document.title, status: document.status, taskId: task.id };
  }

  @Get()
  async findAll() {
    return this.prisma.document.findMany({
      orderBy: { createdAt: 'desc' },
      select: { id: true, title: true, sourceType: true, sourceUrl: true, status: true, createdAt: true },
    });
  }

  @Get(':id')
  async findOne(@Param('id') id: string) {
    const document = await this.prisma.document.findUnique({ where: { id } });
    if (!document) throw new NotFoundException('Document not found');

    // don't dump the full parsed raw text blob into a status-check response
    const metadata = document.metadata as Record<string, unknown> | null;
    const { rawText: _rawText, ...safeMetadata } = metadata ?? {};

    return { ...document, metadata: metadata ? safeMetadata : null };
  }

  @Get(':id/file')
  async downloadFile(@Param('id') id: string, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const document = await this.prisma.document.findUnique({ where: { id } });
    if (!document) throw new NotFoundException('Document not found');
    if (!document.filePath) throw new NotFoundException('No source file is stored for this document');

    try {
      await access(document.filePath);
    } catch {
      throw new NotFoundException('Source file is no longer available');
    }

    const mimeType = SOURCE_TYPE_TO_MIME[document.sourceType] ?? 'application/octet-stream';
    const ext = SOURCE_TYPE_TO_EXT[document.sourceType] ?? '';
    const filename = `${sanitizeFilename(document.title)}${ext}`;

    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    });

    return new StreamableFile(createReadStream(document.filePath));
  }

  @Get(':id/chunks')
  async findChunks(@Param('id') id: string) {
    const document = await this.prisma.document.findUnique({ where: { id } });
    if (!document) throw new NotFoundException('Document not found');

    return this.prisma.chunk.findMany({
      where: { documentId: id },
      orderBy: { order: 'asc' },
      select: { id: true, order: true, content: true, createdAt: true },
    });
  }
}
