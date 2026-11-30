import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The built UI is served by the gateway. During UI development, `npm run dev`
// proxies the API to a running gateway on 127.0.0.1:8787.
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false, target: 'es2022', chunkSizeWarningLimit: 900 },
  server: {
    host: '127.0.0.1',
    proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false } },
  },
});
