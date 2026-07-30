-- AlterTable: switch embedding dimension from 3072 (gemini-embedding-2) back to 4096
-- (qwen3-embedding:8b, local Ollama) -- temporarily testing locally while Gemini's
-- free-tier embedding quota is exhausted.
-- Existing embeddings are the wrong dimension for the new column type and must be cleared --
-- affected documents need to be re-ingested (re-embedded + re-resolved) to be searchable again.
UPDATE "Chunk" SET embedding = NULL WHERE embedding IS NOT NULL;
UPDATE "Concept" SET embedding = NULL WHERE embedding IS NOT NULL;

ALTER TABLE "Chunk" ALTER COLUMN "embedding" TYPE vector(4096);
ALTER TABLE "Concept" ALTER COLUMN "embedding" TYPE vector(4096);
