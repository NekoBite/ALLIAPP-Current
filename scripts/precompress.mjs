#!/usr/bin/env node
// Writes a Brotli (.br) and a gzip (.gz) copy next to every script, stylesheet, wasm module, font and
// JSON file in the web builds. src/app.js serves them with `preCompressed: true`: a browser that sends
// `Accept-Encoding: br` gets the .br file, one that only takes gzip gets the .gz, and anything else gets
// the original. The server itself never compresses at request time.
//
// Called by scripts/build-web.sh after each build; it can also be run on its own:
//
//   node scripts/precompress.mjs web/app web/demo
//
// Why: the site sends what Expo builds as it is. The app's main script is 3.4 MB (0.7 MB as Brotli), and
// the Garden's CanvasKit wasm is 8.1 MB (2.5 MB). On a slow phone connection that is the difference between
// the garden tree appearing after about 18 s and about 6 s.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const EXTENSIONS = new Set(['.js', '.css', '.wasm', '.ttf', '.otf', '.json', '.svg']);
// Below this, compression saves too little to be worth a request header's difference.
const MIN_BYTES = 1024;

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full);
    else if (EXTENSIONS.has(path.extname(entry.name))) yield full;
  }
}

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error('usage: node scripts/precompress.mjs <dir> [<dir>...]');
  process.exit(1);
}

let raw = 0;
let br = 0;
let count = 0;
for (const dir of dirs) {
  for (const file of files(dir)) {
    const body = readFileSync(file);
    if (body.length < MIN_BYTES) continue;
    const brotli = brotliCompressSync(body, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
      },
    });
    const gzip = gzipSync(body, { level: 9 });
    // A compressed copy that is not smaller would only cost bandwidth: leave the original alone.
    if (brotli.length < body.length) writeFileSync(`${file}.br`, brotli);
    if (gzip.length < body.length) writeFileSync(`${file}.gz`, gzip);
    raw += body.length;
    br += Math.min(brotli.length, body.length);
    count += 1;
  }
}

const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
console.log(`precompressed ${count} files: ${mb(raw)} -> ${mb(br)} as Brotli (${dirs.join(', ')})`);
