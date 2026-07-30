-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "documentId" TEXT,
ADD COLUMN     "organizationId" TEXT;

-- CreateIndex
CREATE INDEX "Task_organizationId_idx" ON "Task"("organizationId");

-- CreateIndex
CREATE INDEX "Task_documentId_idx" ON "Task"("documentId");
