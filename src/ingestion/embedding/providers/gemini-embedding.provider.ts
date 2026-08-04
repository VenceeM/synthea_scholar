import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EmbeddingProvider } from './embedding-provider.interface';

const DEFAULT_MODEL = 'gemini-embedding-2'; // 3072 dims (see prisma migration resizing Chunk/Concept.embedding)
const DEFAULT_TIMEOUT_MS = 120_000;

interface GeminiBatchEmbedResponse {
  embeddings: { values: number[] }[];
}

@Injectable()
export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly maxBatchSize = 20;

  constructor(private readonly config: ConfigService) {}

  async embedBatch(texts: string[]): Promise<number[][]> {
    const apiKey = this.config.getOrThrow<string>('GEMINI_API_KEY');
    const model =
      this.config.get<string>('GEMINI_EMBEDDING_MODEL') ?? DEFAULT_MODEL;
    const timeoutMs =
      this.config.get<number>('GEMINI_EMBEDDING_TIMEOUT_MS') ??
      DEFAULT_TIMEOUT_MS;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${model}`,
            content: { parts: [{ text }] },
          })),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Gemini embeddings request failed (HTTP ${response.status}): ${errorBody.slice(0, 500)}`,
      );
    }

    const body = (await response.json()) as GeminiBatchEmbedResponse;
    return body.embeddings.map((e) => e.values);
  }
}
