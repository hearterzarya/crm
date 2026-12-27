// Bundles the API, worker and bootstrap script into dist/ for production.
// Third-party dependencies stay external (installed by `pnpm deploy --prod`); workspace code and the generated
// Prisma client are bundled. The built web app is copied to dist/web, which the API serves on the same origin.
import { build } from 'esbuild';
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies).filter((d) => !d.startsWith('@everthere/'));

rmSync('dist', { recursive: true, force: true });
const options = {
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: external.flatMap((d) => [d, `${d}/*`]),
  // Bundled CommonJS helpers (from workspace deps) may call require(); give ESM output a real one.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
};
await build({ ...options, entryPoints: { server: 'src/server.ts', worker: 'src/worker.ts', seed: 'prisma/seed.ts' } });
// Vercel's loader refuses require() of an ES module, which @fastify/static does; bundling it avoids the call.
await build({ ...options, entryPoints: { vercel: 'src/vercel.ts' }, external: options.external.filter((d) => !d.startsWith('@fastify/static')) });

const web = new URL('../web/dist', import.meta.url);
if (existsSync(web)) cpSync(web, 'dist/web', { recursive: true });
else console.warn('apps/web/dist not found: build the web app first to serve it from the API');
