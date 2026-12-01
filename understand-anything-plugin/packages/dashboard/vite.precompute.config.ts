import { defineConfig } from "vite";

/**
 * Self-contained Node bundle of `src/precompute.ts` (graph manifest + layout
 * precompute, with elkjs and the core schema inlined) for the standalone
 * viewer, which has no runtime dependencies. Built by
 * `packages/viewer/build.mjs` with `--outDir` pointing into the viewer.
 */
export default defineConfig({
  logLevel: "warn",
  publicDir: false,
  build: {
    ssr: "src/precompute.ts",
    outDir: "dist-precompute",
    emptyOutDir: false,
    target: "node18",
    minify: false,
    rollupOptions: {
      output: {
        format: "es",
        entryFileNames: "precompute.js",
        inlineDynamicImports: true,
      },
    },
  },
  ssr: { noExternal: true, target: "node" },
});
