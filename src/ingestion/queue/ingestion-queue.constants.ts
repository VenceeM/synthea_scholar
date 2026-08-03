export const INGESTION_QUEUE = 'ingestion';

// Back to 1 (the @nestjs/bullmq default): a local Ollama instance only has one model loaded
// at a time on typical dev hardware, so concurrent pipeline stages don't run in parallel so
// much as fight over the same GPU/CPU -- each request just gets slower, with no net
// throughput gain. Revisit raising this if/when the configured LLM_PROVIDER is a cloud one.
export const INGESTION_WORKER_CONCURRENCY = 1;

export const INGESTION_JOBS = {
  PARSE_DOCUMENT: 'parse-document',
  CHUNK_DOCUMENT: 'chunk-document',
  EMBED_CHUNKS: 'embed-chunks',
  EXTRACT_CLAIMS: 'extract-claims',
  RESOLVE_CONCEPTS: 'resolve-concepts',
  BUILD_RELATIONSHIPS: 'build-relationships',
  DETECT_CONTRADICTIONS: 'detect-contradictions',
} as const;

export interface IngestionJobData {
  documentId: string;
  taskId: string;
  executionId: string;
  organizationId: string;
}
