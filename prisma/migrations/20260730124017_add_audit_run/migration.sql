-- CreateTable
CREATE TABLE "AuditRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "scope" TEXT NOT NULL,
    "documentIds" TEXT[],
    "types" TEXT[],
    "documentCount" INTEGER NOT NULL,
    "claimCount" INTEGER NOT NULL,
    "contradictionCount" INTEGER NOT NULL,
    "gapCount" INTEGER NOT NULL,
    "contradictionIds" TEXT[],
    "gapSynthesisIds" TEXT[],
    "executiveSummary" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuditRun_organizationId_idx" ON "AuditRun"("organizationId");

-- AddForeignKey
ALTER TABLE "AuditRun" ADD CONSTRAINT "AuditRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditRun" ADD CONSTRAINT "AuditRun_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
