export const INGESTION_QUEUE = 'ingestion';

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
