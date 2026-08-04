import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EmbeddingProvider } from './embedding-provider.interface';

const VOYAGE_EMBEDDINGS_URL = 'https://api.voyageai.com/v1/embeddings';
const EMBEDDING_MODEL = 'voyage-4-lite'; // 1024 dims default (cheaper than voyage-3, and covered by Voyage's 200M free-token allowance for current-gen models)

interface VoyageEmbeddingResponse {
  data: { embedding: number[]; index: number }[];
}

@Injectable()
export class VoyageEmbeddingProvider implements EmbeddingProvider {
  readonly maxBatchSize = 20;

  constructor(private readonly config: ConfigService) {}

  async embedBatch(texts: string[]): Promise<number[][]> {
    const apiKey = this.config.getOrThrow<string>('VOYAGE_API_KEY');

    const response = await fetch(VOYAGE_EMBEDDINGS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        input: texts,
        model: EMBEDDING_MODEL,
        input_type: 'document',
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Voyage embeddings request failed (HTTP ${response.status}): ${errorBody.slice(0, 500)}`,
      );
    }

    const body = (await response.json()) as VoyageEmbeddingResponse;
    return body.data
      .sort((a, b) => a.index - b.index)
      .map((item) => item.embedding);
  }
}
