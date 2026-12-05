/**
 * Prepares the `_test` database for the browser end-to-end suite: migrate, empty, then create one workspace
 * with an owner (MFA enrolled) and a sales agent. Writes the throwaway login details to the path in argv[2].
 * Refuses to touch any database whose name does not end in `_test`.
 */
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { config } from '../src/config.js';
import { createPrisma } from '../src/db.js';
import { encryptSecret, hashPassword } from '../src/lib/crypto.js';
import { generateTotpSecret } from '../src/lib/totp.js';
import { bootstrap } from '../prisma/seed.js';

const out = process.argv[2];
if (!out) throw new Error('Usage: tsx test/e2e-seed.ts <state.json>');
if (config.APP_ENV !== 'test' || !new URL(config.DATABASE_URL).pathname.endsWith('_test')) throw new Error('Refusing to seed: APP_ENV must be test and the database name must end in _test');

// Fixture value for the throwaway test database only.
const PASSWORD = 'correct-horse-battery-9';

execSync('npx prisma migrate deploy', { env: process.env, stdio: 'pipe', timeout: 120_000 });
const db = createPrisma(config.DATABASE_URL);
try {
  const tables = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);

  const ownerEmail = 'owner@e2e.example.com';
  const ws = await bootstrap(db, { workspaceName: 'E2E Workspace', slug: 'e2e', ownerEmail, ownerPassword: PASSWORD, ownerName: 'E2E Owner' });
  const ownerTotp = generateTotpSecret();
  await db.user.update({ where: { email: ownerEmail }, data: { mfaSecretEnc: encryptSecret(ownerTotp, config.ENCRYPTION_KEY), mfaEnabledAt: new Date() } });

  const agentEmail = 'agent@e2e.example.com';
  const agentRole = await db.role.findUniqueOrThrow({ where: { workspaceId_key: { workspaceId: ws.id, key: 'sales_agent' } } });
  await db.user.create({ data: { workspaceId: ws.id, email: agentEmail, name: 'E2E Agent', passwordHash: await hashPassword(PASSWORD), roles: { create: { roleId: agentRole.id } } } });

  writeFileSync(out, JSON.stringify({ password: PASSWORD, owner: { email: ownerEmail, totpSecret: ownerTotp }, agent: { email: agentEmail } }));
} finally {
  await db.$disconnect();
}
