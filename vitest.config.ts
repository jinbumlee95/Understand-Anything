import { defineConfig } from 'vitest/config';
import path from 'node:path';

// Single-config aggregation for the whole monorepo. Picks up:
//   - tests/**                                          — relocated skill tests (out-of-plugin so they
//                                                         do not ship via the marketplace bundle)
//   - understand-anything-plugin/src/**                 — skill TS source tests
//   - understand-anything-plugin/packages/dashboard/**  — dashboard utils tests
//
// The `@understand-anything/core` package owns its own vitest.config.ts and is
// invoked separately via `pnpm --filter @understand-anything/core test`; its
// files are excluded here to avoid double-counting.
export default defineConfig({
  // Skill scripts start with `#!/usr/bin/env node`; Vite's module wrapper
  // can't take a hashbang, so tests that import their exports would fail
  // to parse. Turn it into a comment (same line count, same positions).
  plugins: [
    {
      name: 'strip-hashbang',
      transform(code: string, id: string) {
        if (id.endsWith('.mjs') && code.startsWith('#!')) return { code: `//${code.slice(2)}`, map: null };
        return undefined;
      },
    },
  ],
  // Dashboard sources use the shadcn `@/` alias (see the dashboard's vite config).
  resolve: {
    alias: {
      '@/': `${path.resolve(__dirname, 'understand-anything-plugin/packages/dashboard/src')}/`,
    },
  },
  test: {
    include: [
      'tests/**/*.test.{js,mjs,ts}',
      'understand-anything-plugin/src/**/*.test.{js,mjs,ts}',
      'understand-anything-plugin/packages/dashboard/**/*.test.{js,mjs,ts,tsx}',
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'understand-anything-plugin/packages/core/**',
    ],
  },
});
