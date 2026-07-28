-- AlterTable: track which side of a claim (subject/object) a ConceptClaim resolves.
-- Safe because the table is empty (cleared as part of this fix -- Phase 4 dev test data only).
ALTER TABLE "ConceptClaim" ADD COLUMN "role" TEXT NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "ConceptClaim_claimId_role_key" ON "ConceptClaim"("claimId", "role");
