import { Module } from '@nestjs/common';
import { EmbeddingService } from './embedding.service';
import { VoyageEmbeddingProvider } from './providers/voyage-embedding.provider';
import { OllamaEmbeddingProvider } from './providers/ollama-embedding.provider';
import { GeminiEmbeddingProvider } from './providers/gemini-embedding.provider';

// Standalone so both IngestionModule and ExtractionModule can depend on it without
// a circular module dependency (Ingestion also depends on Extraction to chain jobs).
@Module({
  providers: [
    EmbeddingService,
    VoyageEmbeddingProvider,
    OllamaEmbeddingProvider,
    GeminiEmbeddingProvider,
  ],
  exports: [EmbeddingService],
})
export class EmbeddingModule {}
