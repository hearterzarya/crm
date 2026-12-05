DROP TABLE IF EXISTS "worker_heartbeats";
ALTER TABLE "lead_sources" DROP COLUMN IF EXISTS "ingestSecretEnc";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261205120000_source_ingest_and_heartbeats';
