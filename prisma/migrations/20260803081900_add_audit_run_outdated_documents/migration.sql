-- AlterTable
ALTER TABLE "AuditRun" ADD COLUMN     "outdatedCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "outdatedDocumentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
