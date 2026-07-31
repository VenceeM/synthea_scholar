-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "departments" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "teams" TEXT[] DEFAULT ARRAY[]::TEXT[];
