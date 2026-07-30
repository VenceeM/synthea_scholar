-- AlterTable: switch embedding dimension from 1024 (voyage-4-lite) to 4096
-- (qwen3-embedding:8b, local Ollama) -- Voyage's free tier caps at 3 RPM without
-- a payment method on file, which is too restrictive for test runs; going fully
-- local (LLM + embeddings) avoids all cloud rate limits for now.
-- Existing embeddings are the wrong dimension for the new column type and must be cleared --
-- affected documents need to be re-ingested (re-embedded + re-resolved) to be searchable again.
UPDATE "Chunk" SET embedding = NULL WHERE embedding IS NOT NULL;
UPDATE "Concept" SET embedding = NULL WHERE embedding IS NOT NULL;

ALTER TABLE "Chunk" ALTER COLUMN "embedding" TYPE vector(4096);
ALTER TABLE "Concept" ALTER COLUMN "embedding" TYPE vector(4096);
