/*
  Warnings:

  - Added the required column `updatedAt` to the `Contradiction` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "Contradiction" ADD COLUMN     "assignedOwner" TEXT,
ADD COLUMN     "severity" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3),
ALTER COLUMN "status" SET DEFAULT 'open';

-- Backfill: existing rows get updatedAt = createdAt (no real update history to reconstruct).
UPDATE "Contradiction" SET "updatedAt" = "createdAt" WHERE "updatedAt" IS NULL;

ALTER TABLE "Contradiction" ALTER COLUMN "updatedAt" SET NOT NULL;

-- Defensive: 'explained' was never actually reachable through any code path (no update
-- endpoint existed before this migration), but remap it just in case a row was ever set
-- that way through a manual DB edit.
UPDATE "Contradiction" SET status = 'under_review' WHERE status = 'explained';
