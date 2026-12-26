-- DropIndex
DROP INDEX "contact_methods_value_trgm";

-- CreateTable
CREATE TABLE "refinery_uploads" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "format" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "fileKeyEnc" TEXT,
    "status" TEXT NOT NULL DEFAULT 'inspecting',
    "sheets" JSONB NOT NULL DEFAULT '[]',
    "error" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "purgeAfter" TIMESTAMPTZ(3) NOT NULL,
    "purgedAt" TIMESTAMPTZ(3),

    CONSTRAINT "refinery_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refinery_jobs" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "uploadId" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "sheets" TEXT[],
    "mapping" JSONB NOT NULL,
    "rules" JSONB NOT NULL,
    "provenance" TEXT NOT NULL,
    "scoringVersion" INTEGER NOT NULL,
    "referenceTime" TIMESTAMPTZ(3) NOT NULL,
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "processedRows" INTEGER NOT NULL DEFAULT 0,
    "errorRows" INTEGER NOT NULL DEFAULT 0,
    "counters" JSONB NOT NULL DEFAULT '{}',
    "funnel" JSONB,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "ingestedAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "refinery_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refinery_records" (
    "jobId" UUID NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "sheet" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,
    "externalId" TEXT,
    "firstName" TEXT,
    "lastName" TEXT,
    "companyName" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "country" TEXT,
    "state" TEXT,
    "city" TEXT,
    "zip" TEXT,
    "serviceText" TEXT,
    "serviceCategory" TEXT,
    "inquiryStatus" TEXT,
    "leadSource" TEXT,
    "sourceDate" TIMESTAMPTZ(3),
    "consentAt" TIMESTAMPTZ(3),
    "consentSource" TEXT,
    "permPhone" BOOLEAN NOT NULL DEFAULT false,
    "permEmail" BOOLEAN NOT NULL DEFAULT false,
    "dncFlag" BOOLEAN NOT NULL DEFAULT false,
    "classification" TEXT NOT NULL,
    "classReason" TEXT NOT NULL,
    "issues" TEXT[],
    "geoOk" BOOLEAN NOT NULL,
    "serviceOk" BOOLEAN NOT NULL,
    "filterOk" BOOLEAN NOT NULL,
    "provenanceOk" BOOLEAN NOT NULL,
    "provenanceIssue" TEXT,
    "score" INTEGER NOT NULL,
    "breakdown" JSONB NOT NULL,
    "dupOfRow" INTEGER,
    "dupKind" TEXT,
    "crmCustomerId" UUID,
    "suppressed" BOOLEAN NOT NULL DEFAULT false,
    "suppressionReason" TEXT,
    "classDecision" TEXT,
    "authDecision" TEXT,
    "authChannels" TEXT[],
    "authBasis" TEXT,
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMPTZ(3),
    "outcome" TEXT NOT NULL DEFAULT 'pending',
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "rank" INTEGER,
    "ghlStatus" TEXT,
    "ghlContactId" TEXT,
    "ghlError" TEXT,
    "ghlSyncId" UUID,

    CONSTRAINT "refinery_records_pkey" PRIMARY KEY ("jobId","rowNumber")
);

-- CreateTable
CREATE TABLE "refinery_exports" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "containsPii" BOOLEAN NOT NULL DEFAULT false,
    "rowCount" INTEGER,
    "sizeBytes" INTEGER,
    "storageKey" TEXT,
    "fileKeyEnc" TEXT,
    "error" TEXT,
    "downloads" INTEGER NOT NULL DEFAULT 0,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "refinery_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refinery_syncs" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "tag" TEXT NOT NULL,
    "fieldMap" JSONB NOT NULL DEFAULT '{}',
    "campaignCheck" JSONB NOT NULL,
    "approvedById" UUID NOT NULL,
    "total" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "existing" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "refinery_syncs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "refinery_uploads_workspaceId_createdAt_idx" ON "refinery_uploads"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "refinery_uploads_workspaceId_fileSha256_idx" ON "refinery_uploads"("workspaceId", "fileSha256");

-- CreateIndex
CREATE INDEX "refinery_jobs_workspaceId_createdAt_idx" ON "refinery_jobs"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "refinery_records_jobId_outcome_idx" ON "refinery_records"("jobId", "outcome");

-- CreateIndex
CREATE INDEX "refinery_records_jobId_selected_rank_idx" ON "refinery_records"("jobId", "selected", "rank");

-- CreateIndex
CREATE INDEX "refinery_records_jobId_phone_idx" ON "refinery_records"("jobId", "phone");

-- CreateIndex
CREATE INDEX "refinery_records_jobId_email_idx" ON "refinery_records"("jobId", "email");

-- CreateIndex
CREATE INDEX "refinery_exports_workspaceId_createdAt_idx" ON "refinery_exports"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "refinery_syncs_workspaceId_createdAt_idx" ON "refinery_syncs"("workspaceId", "createdAt");

-- AddForeignKey
ALTER TABLE "refinery_jobs" ADD CONSTRAINT "refinery_jobs_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "refinery_uploads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refinery_records" ADD CONSTRAINT "refinery_records_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "refinery_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refinery_exports" ADD CONSTRAINT "refinery_exports_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "refinery_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refinery_syncs" ADD CONSTRAINT "refinery_syncs_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "refinery_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One live copy of a file per workspace: re-uploading the same bytes returns the existing upload.
CREATE UNIQUE INDEX "refinery_uploads_live_sha" ON "refinery_uploads" ("workspaceId", "fileSha256") WHERE "purgedAt" IS NULL;

ALTER TABLE "refinery_records" ADD CONSTRAINT "refinery_records_score_range" CHECK ("score" BETWEEN 0 AND 100);
ALTER TABLE "refinery_jobs" ADD CONSTRAINT "refinery_jobs_progress" CHECK ("processedRows" >= 0 AND "errorRows" >= 0);

-- New permissions, granted to the Owner and Administrator roles of existing workspaces.
-- (New workspaces get them from the permission catalog during bootstrap.)
INSERT INTO "permissions" ("key", "description") VALUES
  ('refinery.view', 'View Smart Lead Refinery jobs and results'),
  ('refinery.manage', 'Upload databases, run refinement and review records'),
  ('refinery.export', 'Export refined leads and processing reports'),
  ('refinery.sync', 'Approve pushing refined leads to GoHighLevel')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("roleId", "permissionKey")
SELECT r."id", p."key"
FROM "roles" r
CROSS JOIN (VALUES ('refinery.view'), ('refinery.manage'), ('refinery.export'), ('refinery.sync')) AS p("key")
WHERE r."key" IN ('owner', 'admin')
ON CONFLICT DO NOTHING;
