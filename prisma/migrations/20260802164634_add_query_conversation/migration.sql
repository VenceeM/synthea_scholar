-- AlterTable
ALTER TABLE "Synthesis" ADD COLUMN     "conversationId" TEXT;

-- CreateTable
CREATE TABLE "QueryConversation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QueryConversation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "QueryConversation_organizationId_userId_idx" ON "QueryConversation"("organizationId", "userId");

-- AddForeignKey
ALTER TABLE "QueryConversation" ADD CONSTRAINT "QueryConversation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QueryConversation" ADD CONSTRAINT "QueryConversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Synthesis" ADD CONSTRAINT "Synthesis_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "QueryConversation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: every existing Synthesis row with a real user gets its own single-message
-- legacy conversation, so nothing predating this feature disappears from the new sidebar.
-- Deterministic id ('conv_' || synthesis id) instead of gen_random_uuid() so the follow-up
-- UPDATE needs no fragile join-by-timestamp. Rows with a null userId (predates that column,
-- or a since-deleted member) are left ungrouped -- they were already invisible to any
-- per-user history view before this migration.
INSERT INTO "QueryConversation" ("id", "organizationId", "userId", "title", "createdAt", "updatedAt")
SELECT 'conv_' || s."id", s."organizationId", s."userId", LEFT(s."question", 80), s."createdAt", s."createdAt"
FROM "Synthesis" s
WHERE s."userId" IS NOT NULL;

UPDATE "Synthesis" SET "conversationId" = 'conv_' || "id" WHERE "userId" IS NOT NULL;
