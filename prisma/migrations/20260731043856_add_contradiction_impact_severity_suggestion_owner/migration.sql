-- AlterTable
ALTER TABLE "Contradiction" ADD COLUMN     "assignedUserId" TEXT,
ADD COLUMN     "businessImpact" TEXT,
ADD COLUMN     "suggestedSeverity" TEXT;

-- AddForeignKey
ALTER TABLE "Contradiction" ADD CONSTRAINT "Contradiction_assignedUserId_fkey" FOREIGN KEY ("assignedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
