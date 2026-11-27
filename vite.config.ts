import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Relative asset paths, so the built page also works when packed into an .ehpk.
  base: './',
  // Local only. To load the page on a phone, run: npm run web -- --host
  server: { port: 5173, strictPort: true },
  preview: { port: 5173, strictPort: true },
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});
