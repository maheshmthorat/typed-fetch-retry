import { defineConfig } from 'tsup';

// Library: ESM + CJS with bundled type declarations, minified to hold the bundle-size budget.
// `npm run build` empties dist/ first; tsup writes into it.
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm', 'cjs'],
  outDir: 'dist',
  target: 'es2022',
  platform: 'neutral',
  dts: true,
  minify: true,
  treeshake: true,
  splitting: false,
  sourcemap: false,
  clean: false,
});
