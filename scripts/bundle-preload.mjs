/**
 * Bundle Electron preload scripts into single CommonJS files so renderer windows can run with
 * `sandbox: true`. Sandboxed preloads cannot `require()` relative local modules, and Electron 45's
 * GPU `sharedTexture` receiver requires a sandboxed renderer to keep `ipcRenderer` push channels
 * working.
 *
 * Outputs separate `*.bundle.js` files so `tsc --watch` in `npm run dev` never overwrites them.
 * Pass `--watch` to keep rebuilding incrementally during development.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');

const options = {
  entryPoints: {
    'preload.bundle': path.join(projectRoot, 'src', 'preload', 'preload.ts'),
    'migration-preload.bundle': path.join(projectRoot, 'src', 'preload', 'migration-preload.ts'),
  },
  outdir: path.join(projectRoot, 'dist', 'preload'),
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'info',
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  const stop = async () => {
    await ctx.dispose();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
} else {
  await esbuild.build(options);
}
