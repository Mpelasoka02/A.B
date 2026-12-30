import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.cwd(), 'dist/MPELA/server');
let patched = 0;
for (const name of readdirSync(dir)) {
  if (!name.endsWith('.mjs')) continue;
  const p = join(dir, name);
  const s = readFileSync(p, 'utf8');
  let out = s;
  // import.meta.url / import.meta.dirname are undefined in workerd. Point
  // createRequire and Angular's isMainModule check at a stable virtual URL.
  out = out.replaceAll('import.meta.url', '"file:///worker.mjs"');
  // Workerd has no node:tty; bundled Node deps call createRequire("tty") at import time.
  out = out.replaceAll('ce("tty")', '({ isatty: () => false })');
  out = out.replaceAll('ce("node:tty")', '({ isatty: () => false })');
  // Angular CLI/esbuild minifies the createRequire helper name; patch any
  // <ident>("tty"|"node:tty") import-time probes.
  out = out.replace(/\b([A-Za-z_$][\w$]*)\("tty"\)/g, '({ isatty: () => false })');
  out = out.replace(/\b([A-Za-z_$][\w$]*)\("node:tty"\)/g, '({ isatty: () => false })');
  if (out !== s) {
    writeFileSync(p, out);
    patched++;
  }
}
console.log(`Patched ${patched} server bundle(s) for Cloudflare Workers.`);
