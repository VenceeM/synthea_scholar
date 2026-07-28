import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigService } from '@nestjs/config';
import IORedis from 'ioredis';
import { INGESTION_QUEUE } from './queue/ingestion-queue.constants';
import { IngestionController } from './ingestion.controller';
import { DocumentParserService } from './parsers/document-parser.service';
import { ChunkingService } from './chunking/chunking.service';
import { EmbeddingService } from './embedding/embedding.service';
import { VoyageEmbeddingProvider } from './embedding/providers/voyage-embedding.provider';
import { OllamaEmbeddingProvider } from './embedding/providers/ollama-embedding.provider';
import { ChunkEmbeddingRepository } from './embedding/chunk-embedding.repository';
import { PipelineTrackingService } from './queue/pipeline-tracking.service';
import { IngestionProcessor } from './queue/ingestion.processor';

@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: new IORedis(config.get<string>('REDIS_URL') ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
        }),
      }),
    }),
    BullModule.registerQueue({
      name: INGESTION_QUEUE,
      defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: 500 },
    }),
  ],
  controllers: [IngestionController],
  providers: [
    DocumentParserService,
    ChunkingService,
    EmbeddingService,
    VoyageEmbeddingProvider,
    OllamaEmbeddingProvider,
    ChunkEmbeddingRepository,
    PipelineTrackingService,
    IngestionProcessor,
  ],
})
export class IngestionModule {}
