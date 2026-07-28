-- AlterTable: switch embedding dimension from 1024 (Voyage) to 4096 (qwen3-embedding:8b, local dev)
-- Safe because no Chunk rows have a populated embedding yet.
ALTER TABLE "Chunk" ALTER COLUMN "embedding" TYPE vector(4096);