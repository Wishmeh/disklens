import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const TARGET_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.svg',
  '.json',
  '.txt',
  '.xml',
  '.webmanifest',
]);

async function walkFiles(dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function removeIfExists(filePath) {
  try {
    await fs.unlink(filePath);
  } catch {
    // Ignore missing file
  }
}

async function main() {
  try {
    await fs.access(DIST_DIR);
  } catch {
    console.error(`[precompress] dist directory not found: ${DIST_DIR}`);
    process.exit(1);
  }

  const allFiles = await walkFiles(DIST_DIR);
  const targets = allFiles.filter((f) => {
    if (f.endsWith('.br') || f.endsWith('.gz')) return false;
    return TARGET_EXTS.has(path.extname(f).toLowerCase());
  });

  let totalRaw = 0;
  let totalGz = 0;
  let totalBr = 0;
  let compressedCount = 0;

  for (const filePath of targets) {
    const raw = await fs.readFile(filePath);
    if (raw.length < 32) continue;

    const br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
    const gz = zlib.gzipSync(raw, { level: 9 });

    const wroteBr = br.length < raw.length;
    const wroteGz = gz.length < raw.length;

    if (wroteBr) await fs.writeFile(`${filePath}.br`, br);
    else await removeIfExists(`${filePath}.br`);

    if (wroteGz) await fs.writeFile(`${filePath}.gz`, gz);
    else await removeIfExists(`${filePath}.gz`);

    totalRaw += raw.length;
    totalGz += wroteGz ? gz.length : raw.length;
    totalBr += wroteBr ? br.length : raw.length;
    compressedCount++;

    const rel = path.relative(DIST_DIR, filePath).replace(/\\/g, '/');
    const brPct = Math.round((1 - (wroteBr ? br.length : raw.length) / raw.length) * 100);
    console.log(
      `[precompress] ${rel}: raw ${raw.length} B -> gz ${gz.length} B | br ${br.length} B (-${brPct}%)`
    );
  }

  if (compressedCount > 0) {
    const totalBrPct = Math.round((1 - totalBr / totalRaw) * 100);
    const totalGzPct = Math.round((1 - totalGz / totalRaw) * 100);
    console.log(
      `[precompress] Done (${compressedCount} files): raw ${totalRaw} B -> gz ${totalGz} B (-${totalGzPct}%) | br ${totalBr} B (-${totalBrPct}%)`
    );
  } else {
    console.log('[precompress] No compressible files found in dist/.');
  }
}

main().catch((err) => {
  console.error('[precompress] Failed:', err);
  process.exit(1);
});
