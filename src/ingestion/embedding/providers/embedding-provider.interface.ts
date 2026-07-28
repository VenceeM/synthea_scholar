export interface EmbeddingProvider {
  readonly maxBatchSize: number;
  embedBatch(texts: string[]): Promise<number[][]>;
}
