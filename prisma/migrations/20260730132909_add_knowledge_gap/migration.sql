-- CreateTable
CREATE TABLE "KnowledgeGap" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "synthesisId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'missing',
    "severity" TEXT,
    "assignedOwner" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeGap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeGap_synthesisId_key" ON "KnowledgeGap"("synthesisId");

-- CreateIndex
CREATE INDEX "KnowledgeGap_organizationId_idx" ON "KnowledgeGap"("organizationId");

-- AddForeignKey
ALTER TABLE "KnowledgeGap" ADD CONSTRAINT "KnowledgeGap_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeGap" ADD CONSTRAINT "KnowledgeGap_synthesisId_fkey" FOREIGN KEY ("synthesisId") REFERENCES "Synthesis"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: every gap-flagged Synthesis row that predates this table gets a KnowledgeGap
-- row too, so no code ever needs to special-case "no KnowledgeGap row yet."
INSERT INTO "KnowledgeGap" ("id", "organizationId", "synthesisId", "status", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, s."organizationId", s."id", 'missing', now(), now()
FROM "Synthesis" s
WHERE (s."gaps"->>'gaps') IS NOT NULL AND (s."gaps"->>'gaps') != ''
  AND NOT EXISTS (SELECT 1 FROM "KnowledgeGap" kg WHERE kg."synthesisId" = s."id");
