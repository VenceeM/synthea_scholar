import { randomUUID } from 'crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { memoryStorage } from 'multer';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { TENANT_PRISMA } from '../prisma/prisma.module';
import type { TenantPrismaClient } from '../prisma/prisma.module';
import { orgScopedId } from '../prisma/org-scope.util';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentVisibilityDto } from './dto/update-document-visibility.dto';
import { UpdateDocumentCollectionDto } from './dto/update-document-collection.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import {
  toDisplayStatus,
  rawStatusesForDisplay,
  isDocumentDeletable,
} from './document-status.util';
import { DocumentUploadValidationPipe } from '../common/file-upload/document-upload-validation.pipe';
import {
  MAX_ITEMS_PER_BATCH,
  MAX_UPLOAD_SIZE_BYTES,
} from '../common/file-upload/file-upload.constants';
import { sanitizeFilename } from '../common/file-upload/sanitize-filename';
import {
  INGESTION_JOBS,
  INGESTION_QUEUE,
} from './queue/ingestion-queue.constants';
import type { IngestionJobData } from './queue/ingestion-queue.constants';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ScopesGuard } from '../auth/guards/scopes.guard';
import { Scopes } from '../auth/decorators/scopes.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { canSeePrivateDocuments } from '../auth/can-see-private-documents.util';

const UPLOAD_DIR = join(process.cwd(), 'uploads');

const MIME_TO_SOURCE_TYPE: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'docx',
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
  isPrivate: boolean;
  collection: string | null;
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
// ScopesGuard is a no-op for JWT/user callers; it only enforces on API-key callers.
@ApiTags('documents')
@ApiBearerAuth('jwt')
@ApiSecurity('api-key')
@Controller('documents')
@UseGuards(RolesGuard, ScopesGuard)
@Roles('owner')
export class IngestionController {
  private readonly uploadValidationPipe = new DocumentUploadValidationPipe();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(TENANT_PRISMA) private readonly tenantPrisma: TenantPrismaClient,
    @InjectQueue(INGESTION_QUEUE)
    private readonly queue: Queue<IngestionJobData>,
  ) {}

  @ApiOperation({
    summary:
      'Batch-upload files and/or URLs, enqueuing the ingestion pipeline for each',
  })
  @Post()
  @Scopes('documents:write')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(
    FilesInterceptor('files', MAX_ITEMS_PER_BATCH, {
      storage: memoryStorage(),
      limits: { fileSize: MAX_UPLOAD_SIZE_BYTES },
    }),
  )
  async create(
    @UploadedFiles() files: Express.Multer.File[] | undefined,
    @Body() dto: CreateDocumentDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<BatchUploadResponse> {
    const uploadedFiles = files ?? [];
    const urls = dto.urls ?? [];

    if (uploadedFiles.length === 0 && urls.length === 0) {
      throw new BadRequestException('Provide at least one file upload or url');
    }
    if (uploadedFiles.length + urls.length > MAX_ITEMS_PER_BATCH) {
      throw new BadRequestException(
        `Provide at most ${MAX_ITEMS_PER_BATCH} files/urls per request`,
      );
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
        if (!sourceType)
          throw new BadRequestException(
            `Unsupported file type: ${validated.mimetype}`,
          );

        await mkdir(UPLOAD_DIR, { recursive: true });
        const filePath = join(
          UPLOAD_DIR,
          `${randomUUID()}-${validated.originalname}`,
        );
        await writeFile(filePath, validated.buffer);

        const summary = await this.createDocumentAndEnqueue(
          {
            title: isSingleItem
              ? (dto.title ?? validated.originalname)
              : validated.originalname,
            sourceType,
            filePath,
            sourceUrl: null,
            isPrivate: dto.isPrivate ?? false,
            collection: dto.collection ?? null,
          },
          user.organizationId,
          user.userId,
        );
        created.push({ source: file.originalname, ...summary });
      } catch (err) {
        failed.push({
          source: file.originalname,
          error: err instanceof Error ? err.message : 'Upload failed',
        });
      }
    }

    for (const url of urls) {
      try {
        const summary = await this.createDocumentAndEnqueue(
          {
            title: isSingleItem ? (dto.title ?? url) : url,
            sourceType: 'web',
            filePath: null,
            sourceUrl: url,
            isPrivate: dto.isPrivate ?? false,
            collection: dto.collection ?? null,
          },
          user.organizationId,
          user.userId,
        );
        created.push({ source: url, ...summary });
      } catch (err) {
        failed.push({
          source: url,
          error: err instanceof Error ? err.message : 'Upload failed',
        });
      }
    }

    return { created, failed };
  }

  private async createDocumentAndEnqueue(
    input: NewDocumentInput,
    organizationId: string,
    uploadedByUserId: string,
  ): Promise<CreatedDocumentSummary> {
    const document = await this.tenantPrisma.document.create({
      data: {
        organizationId,
        title: input.title,
        sourceType: input.sourceType,
        filePath: input.filePath,
        sourceUrl: input.sourceUrl,
        isPrivate: input.isPrivate,
        collection: input.collection,
        uploadedByUserId,
        status: 'pending',
      },
    });

    const task = await this.tenantPrisma.task.create({
      data: {
        type: 'IngestDocument',
        status: 'running',
        input: { documentId: document.id },
        documentId: document.id,
        organizationId,
      },
    });
    const execution = await this.prisma.execution.create({
      data: { taskId: task.id },
    });

    await this.queue.add(INGESTION_JOBS.PARSE_DOCUMENT, {
      documentId: document.id,
      taskId: task.id,
      executionId: execution.id,
      organizationId,
    });

    return {
      id: document.id,
      title: document.title,
      status: document.status,
      taskId: task.id,
    };
  }

  @ApiOperation({
    summary:
      'List documents in the Knowledge Base, with display-status and processing state',
  })
  @Get()
  @Scopes('documents:read')
  async findAll(
    @Query() query: ListDocumentsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const rows = await this.tenantPrisma.document.findMany({
      where: {
        organizationId: user.organizationId,
        ...(query.status && {
          status: { in: rawStatusesForDisplay(query.status) },
        }),
        ...(query.collection && { collection: query.collection }),
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        title: true,
        sourceType: true,
        sourceUrl: true,
        status: true,
        isPrivate: true,
        collection: true,
        version: true,
        createdAt: true,
        updatedAt: true,
        uploadedBy: { select: { email: true } },
      },
    });

    // Every non-terminal document shows the same "processing" bucket regardless of whether a
    // worker is actually running its current stage right now or it's just waiting behind
    // other documents for a free concurrency slot (INGESTION_WORKER_CONCURRENCY) -- without
    // this, a large batch upload looks like everything is running at once. BullMQ's own
    // 'active' job list is the source of truth for which; cheap since it's bounded by the
    // worker's concurrency, not queue depth.
    const activeDocumentIds = new Set(
      (await this.queue.getJobs(['active'])).map((job) => job.data.documentId),
    );

    return rows.map(({ uploadedBy, ...row }) => ({
      ...row,
      displayStatus: toDisplayStatus(row.status),
      uploadedByEmail: uploadedBy?.email ?? null,
      isActivelyProcessing: activeDocumentIds.has(row.id),
    }));
  }

  @ApiOperation({
    summary:
      'Set whether a document is private (hidden from member-visible reads)',
  })
  @Patch(':id/visibility')
  @Scopes('documents:write')
  async setVisibility(
    @Param('id') id: string,
    @Body() dto: UpdateDocumentVisibilityDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const existing = await this.tenantPrisma.document.findUnique({
      where: orgScopedId(id, user.organizationId),
    });
    if (!existing) throw new NotFoundException('Document not found');

    const document = await this.tenantPrisma.document.update({
      where: orgScopedId(id, user.organizationId),
      data: { isPrivate: dto.isPrivate },
    });
    return { id: document.id, isPrivate: document.isPrivate };
  }

  @ApiOperation({ summary: "Set a document's collection label" })
  @Patch(':id/collection')
  @Scopes('documents:write')
  async setCollection(
    @Param('id') id: string,
    @Body() dto: UpdateDocumentCollectionDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const existing = await this.tenantPrisma.document.findUnique({
      where: orgScopedId(id, user.organizationId),
    });
    if (!existing) throw new NotFoundException('Document not found');

    const document = await this.tenantPrisma.document.update({
      where: orgScopedId(id, user.organizationId),
      data: { collection: dto.collection },
    });
    return { id: document.id, collection: document.collection };
  }

  // Hard delete -- no soft-delete flag on Document, same convention as deleteMember.
  // Cascades everything derived from this document's chunks (claims, this document's
  // concept-claim links, any contradiction resting on one of those claims, and any
  // Knowledge Map relationship whose sourceClaims cited one of those claims) since
  // Chunk/Claim/ConceptClaim have no onDelete: Cascade in the schema and would otherwise
  // block the delete with a FK violation. Concept rows are dropped too, but only once they
  // have zero remaining ConceptClaim rows left across the whole org (a shared concept still
  // backed by another document's claims survives, same as a pruned-not-deleted Relationship) --
  // otherwise the Knowledge Map keeps showing a dangling, zero-edge node for a concept that no
  // longer has any real evidence behind it (Synthesis citation lookups already tolerate a claim
  // that's since vanished -- see synthesis.service.ts's claimsById filter -- so historical
  // answers are untouched by this either way).
  @ApiOperation({
    summary:
      'Hard-delete a document and everything derived from it (chunks, claims, contradictions, relationship edges)',
  })
  @Delete(':id')
  @Scopes('documents:write')
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ id: string }> {
    const document = await this.tenantPrisma.document.findUnique({
      where: orgScopedId(id, user.organizationId),
    });
    if (!document) throw new NotFoundException('Document not found');

    // The background pipeline (ingestion.processor.ts) writes to this row at every stage --
    // deleting out from under an in-flight job races it into a "record not found" failure
    // rather than a clean cancellation. 'analyzed'/'failed' (document-status.util.ts's
    // terminal states) are always safe; a non-terminal row stuck without an update for
    // STALE_DOCUMENT_THRESHOLD_MS is treated as orphaned (job died with nothing left alive
    // to mark it 'failed') rather than genuinely in-flight, and is safe to delete too.
    if (!isDocumentDeletable(document.status, document.updatedAt)) {
      throw new ConflictException(
        'Document is still being processed -- wait for it to finish before deleting it.',
      );
    }

    const chunks = await this.prisma.chunk.findMany({
      where: { documentId: id },
      select: { id: true },
    });
    const chunkIds = chunks.map((c) => c.id);
    const claims = await this.prisma.claim.findMany({
      where: { chunkId: { in: chunkIds } },
      select: { id: true },
    });
    const claimIds = claims.map((c) => c.id);
    const claimIdSet = new Set(claimIds);

    // Relationship.sourceClaims is a bare string[] of claim ids (no FK, so the deleteMany
    // below wouldn't touch it) -- an edge left citing only this document's now-gone claims
    // would keep showing in the Knowledge Map as evidence-backed when it no longer has any
    // real evidence. Prune the dead ids out of each affected edge; drop the edge entirely if
    // that empties it, since a relationship with zero real source claims is fabricated.
    const affectedRelationships = claimIds.length
      ? await this.prisma.relationship.findMany({
          where: {
            organizationId: user.organizationId,
            sourceClaims: { hasSome: claimIds },
          },
          select: { id: true, sourceClaims: true },
        })
      : [];
    const relationshipsToDelete: string[] = [];
    const relationshipsToPrune: { id: string; sourceClaims: string[] }[] = [];
    for (const rel of affectedRelationships) {
      const remaining = rel.sourceClaims.filter(
        (claimId) => !claimIdSet.has(claimId),
      );
      if (remaining.length === 0) relationshipsToDelete.push(rel.id);
      else relationshipsToPrune.push({ id: rel.id, sourceClaims: remaining });
    }

    // Concepts whose only claims live under this document become orphaned once those claims'
    // ConceptClaim rows are deleted below -- collect the candidates before the transaction so
    // we can check afterward which ones actually ended up with zero remaining claims.
    const candidateConceptIds = claimIds.length
      ? Array.from(
          new Set(
            (
              await this.prisma.conceptClaim.findMany({
                where: { claimId: { in: claimIds } },
                select: { conceptId: true },
              })
            ).map((cc) => cc.conceptId),
          ),
        )
      : [];

    await this.prisma.$transaction([
      this.prisma.contradiction.deleteMany({
        where: {
          organizationId: user.organizationId,
          OR: [{ claimAId: { in: claimIds } }, { claimBId: { in: claimIds } }],
        },
      }),
      ...relationshipsToPrune.map((rel) =>
        this.prisma.relationship.update({
          where: { id: rel.id, organizationId: user.organizationId },
          data: { sourceClaims: rel.sourceClaims },
        }),
      ),
      ...(relationshipsToDelete.length
        ? [
            this.prisma.relationship.deleteMany({
              where: {
                id: { in: relationshipsToDelete },
                organizationId: user.organizationId,
              },
            }),
          ]
        : []),
      this.prisma.conceptClaim.deleteMany({
        where: { claimId: { in: claimIds } },
      }),
      this.prisma.claim.deleteMany({ where: { id: { in: claimIds } } }),
      this.prisma.chunk.deleteMany({ where: { documentId: id } }),
      this.prisma.document.delete({
        where: orgScopedId(id, user.organizationId),
      }),
    ]);

    // Now that the claims/conceptClaims/relationships above are gone, any candidate concept
    // that has no remaining ConceptClaim row anywhere (not just among this document's claims --
    // it may also be referenced by other documents) is truly orphaned and safe to drop. Any
    // Relationship that would have blocked this (fromId/toId FK is RESTRICT) is guaranteed
    // already gone too: a surviving edge implies a surviving sourceClaim, which implies a
    // surviving ConceptClaim on whichever concept it touches.
    if (candidateConceptIds.length) {
      const stillReferenced = new Set(
        (
          await this.prisma.conceptClaim.findMany({
            where: { conceptId: { in: candidateConceptIds } },
            select: { conceptId: true },
          })
        ).map((cc) => cc.conceptId),
      );
      const orphanedConceptIds = candidateConceptIds.filter(
        (cid) => !stillReferenced.has(cid),
      );
      if (orphanedConceptIds.length) {
        await this.prisma.concept.deleteMany({
          where: {
            organizationId: user.organizationId,
            id: { in: orphanedConceptIds },
          },
        });
      }
    }

    if (document.filePath) {
      // Best-effort -- the file may already be missing (matches the same tolerance as
      // downloadFile's "Source file is no longer available" check).
      await unlink(document.filePath).catch(() => {});
    }

    return { id };
  }

  @ApiOperation({ summary: "Get a document's status/metadata" })
  @Get(':id')
  @Scopes('documents:read')
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const document = await this.tenantPrisma.document.findUnique({
      where: orgScopedId(id, user.organizationId),
    });
    if (!document) throw new NotFoundException('Document not found');

    // don't dump the full parsed raw text blob into a status-check response
    const metadata = document.metadata as Record<string, unknown> | null;
    const { rawText: _rawText, ...safeMetadata } = metadata ?? {};

    return { ...document, metadata: metadata ? safeMetadata : null };
  }

  // Overrides the controller-level owner-only restriction: members can download a document's
  // source file too, as long as it isn't private -- e.g. a citation on a query answer they
  // asked. Checked below via canSeePrivateDocuments, same convention as Synthesis/
  // Contradictions/Concepts filtering private content out of member-visible reads. This is
  // narrower than opening up the whole controller: members still can't list/browse the
  // Knowledge Base (findAll/findOne/findChunks stay owner-only), just download a file they
  // already know the id of.
  @ApiOperation({
    summary:
      "Download a document's source file (404s for members if it's private, rather than 403ing)",
  })
  @Get(':id/file')
  @Roles('owner', 'member')
  @Scopes('documents:read')
  async downloadFile(
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StreamableFile> {
    const document = await this.tenantPrisma.document.findUnique({
      where: orgScopedId(id, user.organizationId),
    });
    // Same "act as if it doesn't exist" response for a private document a member can't see,
    // rather than a distinct 403 that would confirm a private document exists at this id.
    if (!document || (document.isPrivate && !canSeePrivateDocuments(user))) {
      throw new NotFoundException('Document not found');
    }
    if (!document.filePath)
      throw new NotFoundException('No source file is stored for this document');

    try {
      await access(document.filePath);
    } catch {
      throw new NotFoundException('Source file is no longer available');
    }

    const mimeType =
      SOURCE_TYPE_TO_MIME[document.sourceType] ?? 'application/octet-stream';
    const ext = SOURCE_TYPE_TO_EXT[document.sourceType] ?? '';
    const filename = `${sanitizeFilename(document.title)}${ext}`;

    res.set({
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    });

    return new StreamableFile(createReadStream(document.filePath));
  }

  @ApiOperation({ summary: "List a document's parsed chunks" })
  @Get(':id/chunks')
  @Scopes('documents:read')
  async findChunks(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const document = await this.tenantPrisma.document.findUnique({
      where: orgScopedId(id, user.organizationId),
    });
    if (!document) throw new NotFoundException('Document not found');

    return this.prisma.chunk.findMany({
      where: { documentId: id },
      orderBy: { order: 'asc' },
      select: { id: true, order: true, content: true, createdAt: true },
    });
  }
}
