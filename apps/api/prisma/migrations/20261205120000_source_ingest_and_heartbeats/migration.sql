-- Signed inquiry intake per lead source, and worker liveness.
ALTER TABLE "lead_sources" ADD COLUMN "ingestSecretEnc" TEXT;

CREATE TABLE "worker_heartbeats" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastBeatAt" TIMESTAMPTZ(3) NOT NULL,
    "info" JSONB NOT NULL DEFAULT '{}',
    CONSTRAINT "worker_heartbeats_pkey" PRIMARY KEY ("id")
);
