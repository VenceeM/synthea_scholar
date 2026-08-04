import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VoyageEmbeddingProvider } from './providers/voyage-embedding.provider';
import { OllamaEmbeddingProvider } from './providers/ollama-embedding.provider';
import { GeminiEmbeddingProvider } from './providers/gemini-embedding.provider';
import type { EmbeddingProvider } from './providers/embedding-provider.interface';

const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 2000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly provider: EmbeddingProvider;

  constructor(
    config: ConfigService,
    voyageProvider: VoyageEmbeddingProvider,
    ollamaProvider: OllamaEmbeddingProvider,
    geminiProvider: GeminiEmbeddingProvider,
  ) {
    const providerName = config.get<string>('EMBEDDING_PROVIDER') ?? 'voyage';
    this.provider =
      providerName === 'ollama'
        ? ollamaProvider
        : providerName === 'gemini'
          ? geminiProvider
          : voyageProvider;
  }

  /** Embeds texts in batches (sized per-provider), preserving input order in the returned array. */
  async embedTexts(texts: string[]): Promise<number[][]> {
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += this.provider.maxBatchSize) {
      const batch = texts.slice(i, i + this.provider.maxBatchSize);
      results.push(...(await this.embedBatchWithRetry(batch)));
    }
    return results;
  }

  // Local/network embedding backends can hit transient connection errors under load;
  // retry with backoff before giving up and failing the whole ingestion stage.
  private async embedBatchWithRetry(batch: string[]): Promise<number[][]> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this.provider.embedBatch(batch);
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Embedding batch attempt ${attempt}/${MAX_RETRIES} failed: ${message}`,
        );
        if (attempt < MAX_RETRIES) {
          await sleep(RETRY_BASE_DELAY_MS * attempt);
        }
      }
    }
    throw lastError;
  }
}
