import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = import.meta.dirname;

export default defineConfig({
  root: resolve(rootDir, 'public-portal'),
  envDir: rootDir,
  publicDir: false,
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: {
      allow: [rootDir],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4174,
    strictPort: true,
  },
  build: {
    outDir: resolve(rootDir, 'public-portal', 'dist-public'),
    emptyOutDir: true,
  },
});
