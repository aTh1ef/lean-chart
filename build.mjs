// Build: library (ESM + IIFE for <script> tags) and the demo bundle. esbuild only.
import * as esbuild from 'esbuild';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
process.chdir(root);

const serve = process.argv.includes('--serve');
const common = { absWorkingDir: root, bundle: true, sourcemap: true, target: 'es2020', logLevel: 'info' };

const lib = [
  { ...common, entryPoints: ['src/index.ts'], format: 'esm', outfile: 'dist/lean-chart.esm.js', minify: !serve },
  { ...common, entryPoints: ['src/index.ts'], format: 'iife', globalName: 'LeanChart', outfile: 'dist/lean-chart.iife.js', minify: !serve },
];
const demo = { ...common, entryPoints: ['demo/main.ts'], format: 'esm', outfile: 'demo/dist/demo.js' };

if (serve) {
  const ctx = await esbuild.context(demo);
  await ctx.watch();
  const { port } = await ctx.serve({ servedir: root + '/demo', port: Number(process.env.PORT || 5173) });
  console.log(`demo: http://localhost:${port}`);
} else {
  for (const o of [...lib, demo]) await esbuild.build(o);
}
