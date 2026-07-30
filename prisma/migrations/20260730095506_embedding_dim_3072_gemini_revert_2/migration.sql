-- AlterTable: switch embedding dimension back from 4096 (qwen3-embedding:8b, local Ollama
-- diagnostic test run) to 3072 (gemini-embedding-2) -- reverting to Gemini as the active provider.
-- Existing embeddings are the wrong dimension for the new column type and must be cleared --
-- affected documents need to be re-ingested (re-embedded + re-resolved) to be searchable again.
UPDATE "Chunk" SET embedding = NULL WHERE embedding IS NOT NULL;
UPDATE "Concept" SET embedding = NULL WHERE embedding IS NOT NULL;

ALTER TABLE "Chunk" ALTER COLUMN "embedding" TYPE vector(3072);
ALTER TABLE "Concept" ALTER COLUMN "embedding" TYPE vector(3072);
