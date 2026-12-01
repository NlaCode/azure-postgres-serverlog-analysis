// Build da UI: src/main.jsx → dist/app.js + dist/app.css (IIFE, script clássico).
// IIFE em vez de ES module: <script type="module"> não carrega via file:// no Chrome.
//   node build.mjs          → build de produção (minificado)
//   node build.mjs --watch  → rebuild a cada alteração (React em modo desenvolvimento)
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const options = {
  entryPoints: { app: 'src/main.jsx' },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020', 'chrome100', 'edge100', 'firefox100', 'safari15'],
  outdir: 'dist',
  jsx: 'automatic',
  charset: 'utf8',
  minify: !watch,
  sourcemap: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
  logLevel: 'info'
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
