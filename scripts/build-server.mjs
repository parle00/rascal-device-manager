// Bundles the server into a single ESM file. Runtime npm packages stay external
// (installed with `npm ci --omit=dev` on the device); shared code and JSON are inlined.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/server/index.ts'],
  outfile: 'dist/server/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  sourcemap: true,
  tsconfig: 'tsconfig.server.json',
  legalComments: 'none',
  logLevel: 'info',
});
