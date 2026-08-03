-- Resize Chunk.embedding and Concept.embedding from vector(4096) (local Ollama qwen3-embedding:8b)
-- to vector(1024) (production default: Voyage voyage-4-lite). Drop+recreate rather than ALTER TYPE
-- because pgvector cannot cast existing vectors across a dimension change -- this intentionally
-- discards any existing embeddings, per the dimension-mismatch warning already in .env.example.
--
-- IMPORTANT: this migration is meant to run against a fresh production database only (via
-- `prisma migrate deploy`, see render.yaml). Do NOT run it against the shared local dev database --
-- local dev intentionally stays on Ollama (4096 dims) and never applies this migration.

ALTER TABLE "Chunk" DROP COLUMN "embedding";
ALTER TABLE "Chunk" ADD COLUMN "embedding" vector(1024);

ALTER TABLE "Concept" DROP COLUMN "embedding";
ALTER TABLE "Concept" ADD COLUMN "embedding" vector(1024);
