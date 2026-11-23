import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// En desarrollo (`pnpm --filter @skylock/frontend dev`) /api se reenvía al edge del host.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    proxy: { '/api': { target: 'http://localhost:8080', rewrite: (p) => p.replace(/^\/api/, '') } },
  },
  build: { outDir: 'dist', sourcemap: true },
});
