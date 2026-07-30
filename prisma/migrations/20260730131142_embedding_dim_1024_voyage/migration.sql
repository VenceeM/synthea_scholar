-- AlterTable: switch embedding dimension from 3072 (gemini-embedding-2) to 1024
-- (voyage-4-lite) -- switching the active embedding provider to Voyage AI.
-- Existing embeddings are the wrong dimension for the new column type and must be cleared --
-- affected documents need to be re-ingested (re-embedded + re-resolved) to be searchable again.
UPDATE "Chunk" SET embedding = NULL WHERE embedding IS NOT NULL;
UPDATE "Concept" SET embedding = NULL WHERE embedding IS NOT NULL;

ALTER TABLE "Chunk" ALTER COLUMN "embedding" TYPE vector(1024);
ALTER TABLE "Concept" ALTER COLUMN "embedding" TYPE vector(1024);
