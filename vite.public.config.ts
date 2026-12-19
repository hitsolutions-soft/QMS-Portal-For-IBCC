import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = import.meta.dirname;

export default defineConfig({
  root: resolve(rootDir, 'public-portal'),
  envDir: rootDir,
  publicDir: false,
  plugins: [
    react(),
    {
      // Dev only: index.html loads ../src/public/main.tsx, which lies outside this root.
      name: 'public-portal-dev-src',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url?.startsWith('/src/')) req.url = `/@fs/${rootDir.replace(/\\/g, '/')}${req.url}`;
          next();
        });
      },
    },
  ],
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
    // Applicants open this on any phone: support browsers back to iOS 14 / Chrome 79 (2019–2020),
    // not just the newest ones Vite targets by default.
    target: ['es2020', 'chrome79', 'edge88', 'firefox78', 'safari14', 'ios14'],
    cssTarget: ['chrome79', 'edge88', 'firefox78', 'safari14', 'ios14'],
  },
});
