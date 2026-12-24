import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { detectProviders, loadSettings, runAiChat, sanitizeSettings, saveSettings } from './ai.mjs';
import {
  ALLOWLISTED_COMMANDS,
  executeApprovedAction,
  getActivityLog,
  openInExplorer,
  verifyAction,
} from './executor.mjs';
import {
  browsePath,
  getCachedScan,
  getScanStatus,
  inspectPath,
  invalidateCaches,
  listDrives,
  searchPaths,
  slimScan,
  startScan,
} from './scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const PORT = Number(process.env.DISKLENS_PORT || 4310);

const COMPRESS_THRESHOLD = 256;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function acceptedEncodings(req) {
  const raw = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!raw) return { br: false, gzip: false, prefer: 'identity' };
  let brQ = 0;
  let gzQ = 0;
  for (const part of raw.split(',')) {
    const [encRaw, ...params] = part.trim().split(';');
    const enc = encRaw.trim();
    if (enc !== 'br' && enc !== 'gzip') continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    if (Number.isNaN(q) || q <= 0) continue;
    if (enc === 'br' && q > brQ) brQ = q;
    if (enc === 'gzip' && q > gzQ) gzQ = q;
  }
  const br = brQ > 0;
  const gzip = gzQ > 0;
  const prefer = br && brQ >= gzQ ? 'br' : gzip ? 'gzip' : 'identity';
  return { br, gzip, prefer };
}

function makeShortEtag(buf, suffix = '') {
  const hash = crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 11);
  return `"${hash}${suffix}"`;
}

function stripWeak(tag) {
  return tag.trim().replace(/^W\//i, '');
}

function matchesIfNoneMatch(req, etag) {
  const inm = req.headers['if-none-match'];
  if (!inm) return false;
  const target = stripWeak(etag);
  for (const part of String(inm).split(',')) {
    const trimmed = part.trim();
    if (trimmed === '*' || stripWeak(trimmed) === target) return true;
  }
  return false;
}

const app = express();
app.disable('x-powered-by');
app.disable('etag');

// Localhost-only security guard (prevents DNS rebinding & cross-site CSRF from external web pages)
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, '127.0.0.1:5173', 'localhost:5173']);
const LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase();
  if (host && !ALLOWED_HOSTS.has(host)) {
    return res.status(403).type('text/plain').send('Forbidden: invalid Host header');
  }

  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN_RE.test(String(origin))) {
    return res.status(403).type('text/plain').send('Forbidden: cross-origin request blocked');
  }

  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return res.status(403).type('text/plain').send('Forbidden: cross-site request blocked');
  }

  // Defense-in-depth: block non-JSON browser form POSTs to state-changing routes
  if (
    req.method === 'POST' &&
    /^\/api\/(actions\/execute|settings|open-explorer|ai\/chat)/.test(req.path)
  ) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return res.status(415).type('text/plain').send('Unsupported Media Type: application/json required');
    }
  }

  next();
});

app.use(express.json({ limit: '25mb' }));

// Dynamic Brotli/Gzip compression + ETag / 304 Not Modified for all /api JSON routes
const apiCompressedCache = new Map(); // etag -> Buffer
const MAX_API_COMPRESSED_CACHE = 32;

function putApiCompressedCache(key, buf) {
  if (apiCompressedCache.has(key)) apiCompressedCache.delete(key);
  apiCompressedCache.set(key, buf);
  if (apiCompressedCache.size > MAX_API_COMPRESSED_CACHE) {
    const oldest = apiCompressedCache.keys().next().value;
    if (oldest) apiCompressedCache.delete(oldest);
  }
}

app.use('/api', (req, res, next) => {
  res.json = function sendOptimizedJson(payload) {
    if (res.headersSent) return res;
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const encInfo = rawBuf.length > COMPRESS_THRESHOLD ? acceptedEncodings(req) : { prefer: 'identity' };
    const enc = encInfo.prefer;
    const isCacheableGet = (req.method === 'GET' || req.method === 'HEAD') && res.statusCode === 200;

    let etag = null;
    if (isCacheableGet) {
      const encSuffix = enc === 'br' ? 'b' : enc === 'gzip' ? 'g' : '';
      etag = makeShortEtag(rawBuf, encSuffix);
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('ETag', etag);
      if (rawBuf.length > COMPRESS_THRESHOLD) {
        res.setHeader('Vary', 'Accept-Encoding');
      }
      if (matchesIfNoneMatch(req, etag)) {
        res.statusCode = 304;
        return res.end();
      }
    }

    res.setHeader('Content-Type', 'application/json');

    const finish = (outBuf, appliedEnc) => {
      if (res.writableEnded || res.headersSent) return;
      if (appliedEnc && outBuf.length < rawBuf.length) {
        if (etag) putApiCompressedCache(etag, outBuf);
        res.setHeader('Content-Encoding', appliedEnc);
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', outBuf.length);
        res.end(req.method === 'HEAD' ? undefined : outBuf);
      } else {
        res.setHeader('Content-Length', rawBuf.length);
        res.end(req.method === 'HEAD' ? undefined : rawBuf);
      }
    };

    if (etag && (enc === 'br' || enc === 'gzip')) {
      const cachedBuf = apiCompressedCache.get(etag);
      if (cachedBuf) {
        putApiCompressedCache(etag, cachedBuf);
        return finish(cachedBuf, enc), res;
      }
    }

    if (enc === 'br') {
      zlib.brotliCompress(
        rawBuf,
        {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
            [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBuf.length,
          },
        },
        (err, out) => finish(err ? rawBuf : out, err ? null : 'br')
      );
    } else if (enc === 'gzip') {
      zlib.gzip(rawBuf, { level: 6 }, (err, out) => finish(err ? rawBuf : out, err ? null : 'gzip'));
    } else {
      finish(rawBuf, null);
    }

    return res;
  };
  next();
});

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, app: 'DiskLens', port: PORT });
});

// Single-request startup bootstrap: drives + active drive scan/analysis + AI providers/settings
app.get('/api/bootstrap', async (req, res) => {
  try {
    const requestedDrive = String(req.query.drive || '').replace(/[^a-zA-Z]/g, '').toUpperCase();
    const [providerData, drives] = await Promise.all([detectProviders(false), listDrives()]);
    const drive =
      (requestedDrive && drives.some((d) => d.letter === requestedDrive) && requestedDrive) ||
      requestedDrive ||
      drives.find((d) => d.letter === 'C')?.letter ||
      drives[0]?.letter ||
      'C';
    const status = getScanStatus(drive);
    const cached = await getCachedScan(drive, drives);
    res.json({
      drive,
      drives,
      status,
      cached: Boolean(cached),
      scan: slimScan(cached?.scan),
      analysis: cached?.analysis || null,
      providers: providerData.providers,
      activeProvider: providerData.activeProvider,
      settings: providerData.settings,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List fixed drives & live free/used capacity
app.get('/api/drives', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const drives = await listDrives(force);
    res.json({ drives });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get compact cached scan + plain-English insights for a drive
app.get('/api/scan/:drive', async (req, res) => {
  try {
    const drv = req.params.drive.replace(/[^a-zA-Z]/g, '').toUpperCase() || 'C';
    const status = getScanStatus(drv);
    const cached = await getCachedScan(drv);
    res.json({
      drive: drv,
      status,
      cached: Boolean(cached),
      scan: slimScan(cached?.scan),
      analysis: cached?.analysis || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Start a background high-speed scan for a drive
app.post('/api/scan/:drive', async (req, res) => {
  try {
    const state = await startScan(req.params.drive);
    res.json({ status: state });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Poll scan status
app.get('/api/scan/:drive/status', (req, res) => {
  res.json({ status: getScanStatus(req.params.drive) });
});

// Fast search of locations on the active drive (for chat @ mention autocomplete)
app.get('/api/search-paths', async (req, res) => {
  try {
    const drive = String(req.query.drive || 'C');
    const q = String(req.query.q || '');
    const hits = await searchPaths(drive, q);
    res.json({ drive: drive.toUpperCase(), hits });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Instant folder + file browser (uses cached scan in ~1ms, live fallback for deep folders)
app.get('/api/browse', async (req, res) => {
  try {
    const targetPath = String(req.query.path || 'C:\\');
    const live = req.query.live === '1';
    const info = await browsePath(targetPath, live);
    res.json(info);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Inspect any specific folder or file live
app.get('/api/inspect', async (req, res) => {
  try {
    const targetPath = String(req.query.path || '');
    if (!targetPath) return res.status(400).json({ error: 'path query parameter required' });
    const info = await inspectPath(targetPath);
    res.json(info);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Open folder/file in Windows File Explorer
app.post('/api/open-explorer', async (req, res) => {
  try {
    const targetPath = String(req.body?.path || '');
    if (!targetPath) return res.status(400).json({ error: 'path required' });
    const out = await openInExplorer(targetPath);
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-detect all available AI providers & models
app.get('/api/ai/providers', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const data = await detectProviders(force);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get / save Settings
app.get('/api/settings', async (_req, res) => {
  try {
    const s = await loadSettings();
    res.json({ settings: sanitizeSettings(s), commands: ALLOWLISTED_COMMANDS });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', async (req, res) => {
  try {
    const saved = await saveSettings(req.body || {});
    res.json({ settings: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// AI Chat + Action Planning (server injects cached scan context & hydrates cached image IDs)
app.post('/api/ai/chat', async (req, res) => {
  try {
    const { providerId, model, messages, driveLetter, focusPath, focusPaths } = req.body || {};
    const drives = await listDrives();
    const cached = driveLetter ? await getCachedScan(driveLetter, drives) : null;
    const result = await runAiChat({
      providerId,
      model,
      messages,
      drives,
      scan: cached?.scan || null,
      analysis: cached?.analysis || null,
      focusPath: focusPath || null,
      focusPaths: Array.isArray(focusPaths) ? focusPaths : [],
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify a user-constructed action (e.g. clicking "Clean" or "Move to D:" directly on an insight row)
app.post('/api/actions/verify', async (req, res) => {
  try {
    const actions = Array.isArray(req.body?.actions) ? req.body.actions : [req.body];
    const verified = [];
    for (const a of actions) {
      verified.push(await verifyAction(a));
    }
    res.json({ actions: verified });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Execute an explicitly approved action
app.post('/api/actions/execute', async (req, res) => {
  try {
    const action = req.body?.action || req.body;
    if (!action) return res.status(400).json({ error: 'action payload required' });
    const out = await executeApprovedAction(action);
    invalidateCaches();
    const drives = await listDrives(true);
    res.json({ result: out, drives });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Execution history
app.get('/api/activity', async (_req, res) => {
  try {
    const log = await getActivityLog();
    res.json({ log });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reject unknown API endpoints as JSON 404 (never fall through to SPA HTML)
app.all('/api/{*splat}', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Pre-compressed static file server with immutable caching on /assets/* and ETag/304 on HTML
const staticFileCache = new Map(); // absPath -> { mtimeMs, size, buf, etag }

function readStaticFileCached(absPath, encSuffix) {
  let st;
  try {
    st = fs.statSync(absPath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  const hit = staticFileCache.get(absPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit;
  }
  const buf = fs.readFileSync(absPath);
  const etag = makeShortEtag(buf, encSuffix);
  const entry = { mtimeMs: st.mtimeMs, size: st.size, buf, etag };
  if (st.size <= 4 * 1024 * 1024) {
    staticFileCache.set(absPath, entry);
  }
  return entry;
}

function sendStaticAsset(req, res, origAbsPath, reqPath) {
  const ext = path.extname(origAbsPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const enc = acceptedEncodings(req);
  const skipPrecompressed = ext === '.br' || ext === '.gz';

  let chosenPath = origAbsPath;
  let appliedEnc = null;
  let encSuffix = '';
  let hasPrecompressed = false;

  if (!skipPrecompressed) {
    const brPath = `${origAbsPath}.br`;
    const gzPath = `${origAbsPath}.gz`;
    const hasBr = fs.existsSync(brPath);
    const hasGz = fs.existsSync(gzPath);
    hasPrecompressed = hasBr || hasGz;

    if (enc.prefer === 'br' && hasBr) {
      chosenPath = brPath;
      appliedEnc = 'br';
      encSuffix = 'b';
    } else if (enc.gzip && hasGz) {
      chosenPath = gzPath;
      appliedEnc = 'gzip';
      encSuffix = 'g';
    } else if (enc.br && hasBr) {
      chosenPath = brPath;
      appliedEnc = 'br';
      encSuffix = 'b';
    }
  }

  const entry = readStaticFileCached(chosenPath, encSuffix);
  if (!entry) return false;

  const isImmutableAsset = reqPath.startsWith('/assets/');
  if (isImmutableAsset) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  }

  if (hasPrecompressed) {
    res.setHeader('Vary', 'Accept-Encoding');
  }
  res.setHeader('ETag', entry.etag);

  if (matchesIfNoneMatch(req, entry.etag)) {
    res.statusCode = 304;
    res.end();
    return true;
  }

  res.setHeader('Content-Type', contentType);
  if (appliedEnc) {
    res.setHeader('Content-Encoding', appliedEnc);
  }
  res.setHeader('Content-Length', entry.buf.length);
  res.end(req.method === 'HEAD' ? undefined : entry.buf);
  return true;
}

// Serve built production frontend
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!fs.existsSync(DIST_DIR)) return next();

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(req.path);
  } catch {
    return res.status(400).end('Bad Request');
  }

  const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolved = path.resolve(DIST_DIR, relPath);
  const distPrefix = DIST_DIR.endsWith(path.sep) ? DIST_DIR : DIST_DIR + path.sep;
  if (resolved !== DIST_DIR && !resolved.startsWith(distPrefix)) {
    return res.status(403).end('Forbidden');
  }

  if (sendStaticAsset(req, res, resolved, decodedPath)) {
    return;
  }

  // Missing /assets/* or explicit file extension should 404 rather than return index.html
  if (decodedPath.startsWith('/assets/') || path.extname(decodedPath)) {
    return res.status(404).end('Not Found');
  }

  // SPA fallback -> index.html (with precompressed .br/.gz + ETag/304)
  const indexPath = path.join(DIST_DIR, 'index.html');
  if (sendStaticAsset(req, res, indexPath, '/')) {
    return;
  }
  next();
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`DiskLens server running at http://127.0.0.1:${PORT}`);
});
