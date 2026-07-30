-- AlterTable
ALTER TABLE "AuditRun" ADD COLUMN     "healthScore" INTEGER;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "department" TEXT,
ADD COLUMN     "team" TEXT;
