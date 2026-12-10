-- Why an extraction failed, and how many automatic retries it has had.
ALTER TABLE "Article" ADD COLUMN "extractionError" TEXT;
ALTER TABLE "Article" ADD COLUMN "extractionAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Article" ADD COLUMN "extractionAttemptedAt" TIMESTAMP(3);

-- One daily retry run per installation, and which extractor those attempts
-- were counted against.
ALTER TABLE "SystemSettings" ADD COLUMN "extractionRetryAt" TIMESTAMP(3);
ALTER TABLE "SystemSettings" ADD COLUMN "extractionRevision" TEXT;
