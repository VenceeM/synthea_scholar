export const INGESTION_QUEUE = 'ingestion';

export const INGESTION_JOBS = {
  PARSE_DOCUMENT: 'parse-document',
  CHUNK_DOCUMENT: 'chunk-document',
  EMBED_CHUNKS: 'embed-chunks',
} as const;

export interface IngestionJobData {
  documentId: string;
  taskId: string;
  executionId: string;
}
