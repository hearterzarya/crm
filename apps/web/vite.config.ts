import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the API runs separately; the proxy keeps everything same-origin so session cookies stay first-party.
// The end-to-end suite starts its own API and web server on other ports through WEB_PORT and API_TARGET.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: Number(process.env.WEB_PORT ?? 5173), strictPort: true, proxy: { '/api': process.env.API_TARGET ?? 'http://127.0.0.1:4000' } },
  build: { outDir: 'dist', sourcemap: false },
});
