import { randomUUID } from 'crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { memoryStorage } from 'multer';
import { Throttle } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { DocumentUploadValidationPipe } from '../common/file-upload/document-upload-validation.pipe';
import { MAX_UPLOAD_SIZE_BYTES } from '../common/file-upload/file-upload.constants';
import { INGESTION_JOBS, INGESTION_QUEUE } from './queue/ingestion-queue.constants';
import type { IngestionJobData } from './queue/ingestion-queue.constants';

const UPLOAD_DIR = join(process.cwd(), 'uploads');

const MIME_TO_SOURCE_TYPE: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/plain': 'txt',
};

interface NewDocumentInput {
  title: string;
  sourceType: string;
  filePath: string | null;
  sourceUrl: string | null;
}

@Controller('documents')
export class IngestionController {
  private readonly uploadValidationPipe = new DocumentUploadValidationPipe();

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(INGESTION_QUEUE) private readonly queue: Queue<IngestionJobData>,
  ) {}

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_UPLOAD_SIZE_BYTES } }))
  async create(@UploadedFile() file: Express.Multer.File | undefined, @Body() dto: CreateDocumentDto) {
    if (!file && !dto.url) throw new BadRequestException('Provide either a file upload or a url');
    if (file && dto.url) throw new BadRequestException('Provide only one of file upload or url');

    if (file) {
      const validated = this.uploadValidationPipe.transform(file);
      const sourceType = MIME_TO_SOURCE_TYPE[validated.mimetype];
      if (!sourceType) throw new BadRequestException(`Unsupported file type: ${validated.mimetype}`);

      await mkdir(UPLOAD_DIR, { recursive: true });
      const filePath = join(UPLOAD_DIR, `${randomUUID()}-${validated.originalname}`);
      await writeFile(filePath, validated.buffer);

      return this.createDocumentAndEnqueue({
        title: dto.title ?? validated.originalname,
        sourceType,
        filePath,
        sourceUrl: null,
      });
    }

    return this.createDocumentAndEnqueue({
      title: dto.title ?? dto.url!,
      sourceType: 'web',
      filePath: null,
      sourceUrl: dto.url!,
    });
  }

  private async createDocumentAndEnqueue(input: NewDocumentInput) {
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
      select: { id: true, title: true, sourceType: true, status: true, createdAt: true },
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
