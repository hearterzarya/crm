ALTER TABLE "users" DROP COLUMN IF EXISTS "mfaLastStep";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261205150000_totp_replay_guard';
