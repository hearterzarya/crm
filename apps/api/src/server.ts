import { config } from './config.js';
import { createPrisma } from './db.js';
import { buildApp } from './http/app.js';

const db = createPrisma(config.DATABASE_URL);
const app = await buildApp({ db, config });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await db.$disconnect();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: config.PORT, host: config.APP_ENV === 'development' ? '127.0.0.1' : '0.0.0.0' });
