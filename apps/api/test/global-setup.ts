import { execSync } from 'node:child_process';
import type { TestProject } from 'vitest/node';
import { createPrisma } from '../src/db.js';

/** Brings the test database to the latest migration and empties it. Runs once per `vitest run`. */
export default async function setup(project: TestProject) {
  const url = project.config.env.DATABASE_URL as string;
  if (!new URL(url).pathname.endsWith('_test')) throw new Error('Refusing to reset a database whose name does not end in _test');
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe', timeout: 120_000 });
  const db = createPrisma(url);
  try {
    const tables = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  } finally {
    await db.$disconnect();
  }
}
