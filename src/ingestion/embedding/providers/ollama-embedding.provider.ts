import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EmbeddingProvider } from './embedding-provider.interface';

interface OllamaEmbeddingResponse {
  embeddings: number[][];
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

// Local dev embedding backend (Ollama). Currently serving qwen3-embedding:8b -- 4096 dims.
// Small batch size + generous timeout: CPU inference on an 8B model is slow, and one
// oversized batch request can exceed fetch's default timeout and lose all progress.
@Injectable()
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly maxBatchSize = 4;

  constructor(private readonly config: ConfigService) {}

  async embedBatch(texts: string[]): Promise<number[][]> {
    const baseUrl =
      this.config.get<string>('OLLAMA_EMBEDDING_URL') ??
      'http://localhost:11434';
    const model =
      this.config.get<string>('OLLAMA_EMBEDDING_MODEL') ?? 'qwen3-embedding:8b';
    const timeoutMs =
      this.config.get<number>('OLLAMA_EMBEDDING_TIMEOUT_MS') ??
      DEFAULT_TIMEOUT_MS;

    const response = await fetch(`${baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Ollama embeddings request failed (HTTP ${response.status}): ${errorBody.slice(0, 500)}`,
      );
    }

    const body = (await response.json()) as OllamaEmbeddingResponse;
    return body.embeddings;
  }
}
