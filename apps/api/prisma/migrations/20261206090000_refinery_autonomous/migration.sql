-- Smart Lead Refinery V2: one-click runs. Cleaning and qualification no longer wait for the provenance declaration;
-- it is recorded separately and unlocks the qualified-lead export and GoHighLevel push.
ALTER TABLE "refinery_jobs" ALTER COLUMN "provenance" DROP NOT NULL;
ALTER TABLE "refinery_jobs" ADD COLUMN "attestedAt" TIMESTAMPTZ(3), ADD COLUMN "attestedById" UUID;

-- Cleaned street address and website domain, and a hash of the whole source row for exact-duplicate detection.
ALTER TABLE "refinery_records" ADD COLUMN "address" TEXT, ADD COLUMN "website" TEXT, ADD COLUMN "rowHash" TEXT;
CREATE INDEX "refinery_records_jobId_rowHash_idx" ON "refinery_records"("jobId", "rowHash");
