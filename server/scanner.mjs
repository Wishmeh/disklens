import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInsights } from './analyzer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.resolve(__dirname, '..', '.disklens-cache');
const SCAN_SCRIPT = path.join(__dirname, 'scan-drive.ps1');

const activeScans = new Map();
const scanMemoryCache = new Map(); // driveLetter -> { mtimeMs, scan, index, analysis, drivesKey }
const inspectCache = new Map(); // normPath -> { ts, data }
let drivesCache = { ts: 0, drives: null };
const DRIVES_CACHE_TTL_MS = 30000;

function buildScanIndex(scan) {
  const dirByPath = new Map();
  const childrenByParent = new Map();
  for (const d of scan.directories || []) {
    const p = d.Path || d.path || '';
    if (!p) continue;
    const pNorm = norm(p);
    const parentNorm = norm(d.Parent || d.parent || '');
    const entry = {
      name: d.Name || d.name || path.win32.basename(p),
      path: p,
      sizeBytes: Number(d.SizeBytes ?? d.sizeBytes ?? 0),
      fileCount: Number(d.FileCount ?? d.fileCount ?? 0),
      modified: (d.Modified || d.modified || '').slice(0, 10),
    };
    dirByPath.set(pNorm, entry);
    if (parentNorm) {
      let list = childrenByParent.get(parentNorm);
      if (!list) {
        list = [];
        childrenByParent.set(parentNorm, list);
      }
      list.push(entry);
    }
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => b.sizeBytes - a.sizeBytes);
  }
  return { dirByPath, childrenByParent };
}

export function slimScan(scan) {
  if (!scan) return null;
  const largeFiles = (scan.largeFiles || []).slice(0, 50).map((f) => ({
    path: f.Path || f.path || '',
    name: f.Name || f.name || '',
    sizeBytes: Number(f.SizeBytes ?? f.sizeBytes ?? 0),
    modified: (f.Modified || f.modified || '').slice(0, 10),
    ext: f.Ext || f.ext || '',
  }));
  return {
    driveLetter: scan.driveLetter,
    rootPath: scan.rootPath,
    label: scan.label,
    fileSystem: scan.fileSystem,
    scannedAt: scan.scannedAt,
    elapsedSeconds: scan.elapsedSeconds,
    totalBytes: scan.totalBytes,
    usedBytes: scan.usedBytes,
    freeBytes: scan.freeBytes,
    totalFiles: scan.totalFiles,
    largeFiles,
  };
}

function norm(p) {
  return (p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

async function ensureCacheDir() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
}

export function invalidateCaches(driveLetter) {
  drivesCache = { ts: 0, drives: null };
  inspectCache.clear();
  if (driveLetter) {
    scanMemoryCache.delete(driveLetter.toUpperCase());
  }
}

export function runPwsh(script, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('PowerShell command timed out'));
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(stderr.trim() || `PowerShell exited with code ${code}`));
      } else {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code });
      }
    });
  });
}

let drivesMetaCache = null; // [{ letter, label, fileSystem }] cached once per server run

async function loadDriveMeta(force = false) {
  if (!force && drivesMetaCache) return drivesMetaCache;
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$vols = Get-Volume | Where-Object { $_.DriveLetter -and $_.DriveType -eq 'Fixed' -and $_.Size -gt 0 } | Sort-Object DriveLetter | ForEach-Object {
  [PSCustomObject]@{
    letter = [string]$_.DriveLetter
    label = if ($_.FileSystemLabel) { $_.FileSystemLabel } else { 'Local Disk' }
    fileSystem = if ($_.FileSystem) { $_.FileSystem } else { 'NTFS' }
  }
}
@($vols) | ConvertTo-Json -Compress
`;
  const { stdout } = await runPwsh(ps, 15000);
  let list = [];
  if (stdout) {
    const parsed = JSON.parse(stdout);
    list = Array.isArray(parsed) ? parsed : [parsed];
  }
  drivesMetaCache = list;
  return list;
}

export async function listDrives(force = false) {
  await ensureCacheDir();
  if (!force && drivesCache.drives && Date.now() - drivesCache.ts < DRIVES_CACHE_TTL_MS) {
    return drivesCache.drives.map((d) => ({
      ...d,
      scanning: Boolean(activeScans.get(d.letter)?.status === 'running'),
    }));
  }

  const metas = await loadDriveMeta(false);
  const drives = await Promise.all(
    metas.map(async (m) => {
      let totalBytes = 0;
      let freeBytes = 0;
      let usedBytes = 0;
      try {
        const st = await fs.statfs(`${m.letter}:\\`);
        totalBytes = Number(st.bsize) * Number(st.blocks);
        freeBytes = Number(st.bsize) * Number(st.bavail);
        usedBytes = Math.max(0, totalBytes - freeBytes);
      } catch {
        // Ignore temporarily unmounted drive
      }
      const cacheFile = path.join(CACHE_DIR, `scan-${m.letter}.json`);
      let hasCache = false;
      let cachedAt = null;
      try {
        const cStat = await fs.stat(cacheFile);
        hasCache = true;
        cachedAt = cStat.mtime.toISOString();
      } catch {
        // No cache yet
      }
      const active = activeScans.get(m.letter);
      return {
        letter: m.letter,
        label: m.label,
        fileSystem: m.fileSystem,
        totalBytes,
        freeBytes,
        usedBytes,
        hasCache,
        cachedAt,
        scanning: Boolean(active && active.status === 'running'),
      };
    })
  );

  drivesCache = { ts: Date.now(), drives };
  return drives;
}

async function getRawCachedScanEntry(driveLetter) {
  const drv = driveLetter.replace(/[^a-zA-Z]/g, '').toUpperCase();
  const cacheFile = path.join(CACHE_DIR, `scan-${drv}.json`);
  try {
    const stat = await fs.stat(cacheFile);
    const mem = scanMemoryCache.get(drv);
    if (mem && mem.mtimeMs === stat.mtimeMs) {
      return mem;
    }
    const raw = await fs.readFile(cacheFile, 'utf8');
    const scan = JSON.parse(raw);
    const index = buildScanIndex(scan);
    const entry = { mtimeMs: stat.mtimeMs, scan, index, analysis: null, drivesKey: '' };
    scanMemoryCache.set(drv, entry);
    return entry;
  } catch {
    return null;
  }
}

export function getScanStatus(driveLetter) {
  const drv = driveLetter.replace(/[^a-zA-Z]/g, '').toUpperCase();
  return activeScans.get(drv) || { driveLetter: drv, status: 'idle', progress: 0, filesScanned: 0, message: '' };
}

export async function getCachedScan(driveLetter, preloadedDrives = null) {
  const drv = driveLetter.replace(/[^a-zA-Z]/g, '').toUpperCase();
  const entry = await getRawCachedScanEntry(drv);
  if (!entry) return null;

  const drives = preloadedDrives || (await listDrives());
  const liveVol = drives.find((d) => d.letter === drv);
  const drivesKey = drives.map((d) => `${d.letter}:${d.usedBytes}:${d.freeBytes}`).join('|');

  if (entry.analysis && entry.drivesKey === drivesKey) {
    return { scan: entry.scan, analysis: entry.analysis, drives };
  }

  if (liveVol) {
    entry.scan.usedBytes = liveVol.usedBytes;
    entry.scan.freeBytes = liveVol.freeBytes;
    entry.scan.totalBytes = liveVol.totalBytes;
  }
  const analysis = buildInsights(entry.scan, drives);
  entry.analysis = analysis;
  entry.drivesKey = drivesKey;
  return { scan: entry.scan, analysis, drives };
}

export async function startScan(driveLetter) {
  await ensureCacheDir();
  const drv = driveLetter.replace(/[^a-zA-Z]/g, '').toUpperCase();
  const existing = activeScans.get(drv);
  if (existing && existing.status === 'running') {
    return existing;
  }

  const outFile = path.join(CACHE_DIR, `scan-${drv}.json`);
  const state = {
    driveLetter: drv,
    status: 'running',
    progress: 5,
    filesScanned: 0,
    message: `Starting scan of ${drv}:\\`,
    startedAt: Date.now(),
    error: null,
  };
  activeScans.set(drv, state);

  const child = spawn(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      SCAN_SCRIPT,
      '-DriveLetter',
      drv,
      '-OutFile',
      outFile,
    ],
    { windowsHide: true }
  );

  let stderrBuf = '';
  child.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('PROGRESS:')) {
        const [, pctStr, ...rest] = trimmed.split(':');
        const pct = Number(pctStr);
        if (!Number.isNaN(pct)) state.progress = pct;
        state.message = rest.join(':');
      } else if (trimmed.startsWith('FILES:')) {
        const count = Number(trimmed.slice(6));
        if (!Number.isNaN(count)) {
          state.filesScanned = count;
          state.progress = Math.min(86, 15 + Math.floor(Math.log10(Math.max(10, count)) * 12));
          state.message = `Scanned ${count.toLocaleString()} files on ${drv}:\\`;
        }
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString();
  });

  child.on('close', (code) => {
    if (code === 0) {
      invalidateCaches(drv);
      state.status = 'done';
      state.progress = 100;
      state.message = 'Scan complete';
      state.finishedAt = Date.now();
    } else {
      state.status = 'error';
      state.error = stderrBuf.trim() || `Scan exited with code ${code}`;
      state.message = state.error;
    }
  });

  child.on('error', (err) => {
    state.status = 'error';
    state.error = err.message;
    state.message = err.message;
  });

  return state;
}

function getTopSubsForDir(index, dirPath) {
  if (!index) return undefined;
  const subs = index.childrenByParent.get(norm(dirPath));
  if (!subs || subs.length === 0) return undefined;
  const top = [];
  for (const s of subs) {
    if (s.sizeBytes > 0) {
      top.push({ name: s.name, sizeBytes: s.sizeBytes });
      if (top.length >= 3) break;
    }
  }
  return top.length > 0 ? top : undefined;
}

function compactChild(child, index) {
  const out = {
    name: child.name,
    path: child.path,
    isDirectory: Boolean(child.isDirectory),
    sizeBytes: Number(child.sizeBytes || 0),
  };
  if (child.isReparsePoint) out.isReparsePoint = true;
  if (out.isDirectory && child.fileCount > 0) out.fileCount = Number(child.fileCount);
  const mod = (child.modified || '').slice(0, 10);
  if (mod) out.modified = mod;
  if (out.isDirectory) {
    const topSubs = child.topSubs || getTopSubsForDir(index, out.path);
    if (topSubs && topSubs.length > 0) out.topSubs = topSubs;
  }
  return out;
}

// Instant 0ms folder & file browser backed by cached scan, with parallel live fallback for deeper folders
export async function browsePath(targetPath, forceLive = false) {
  const cleanTarget = (targetPath || 'C:\\').replace(/\//g, '\\');
  const drv = cleanTarget[0]?.toUpperCase() || 'C';
  const targetNorm = norm(cleanTarget);
  const rootNorm = `${drv.toLowerCase()}:`;

  const cachedEntry = await getRawCachedScanEntry(drv);
  if (!forceLive && cachedEntry) {
    const { scan, index } = cachedEntry;
    const rawChildDirs = index.childrenByParent.get(targetNorm) || [];
    const childDirs = rawChildDirs.map((d) =>
      compactChild(
        {
          name: d.name,
          path: d.path,
          isDirectory: true,
          sizeBytes: d.sizeBytes,
          fileCount: d.fileCount,
          modified: d.modified,
        },
        index
      )
    );

    const seenFiles = new Set();
    const childFiles = [];
    const addFile = (f) => {
      const p = f.Path || f.path || '';
      const key = norm(p);
      if (!p || seenFiles.has(key)) return;
      const parent = f.Parent || f.parent || path.win32.dirname(p);
      if (norm(parent) === targetNorm) {
        seenFiles.add(key);
        childFiles.push(
          compactChild({
            name: f.Name || f.name || path.win32.basename(p),
            path: p,
            isDirectory: false,
            sizeBytes: Number(f.SizeBytes ?? f.sizeBytes ?? 0),
            modified: f.Modified || f.modified || '',
          })
        );
      }
    };

    if (targetNorm === rootNorm) {
      (scan.rootFiles || []).forEach(addFile);
    }
    (scan.largeFiles || []).forEach(addFile);
    (scan.notableFiles || []).forEach(addFile);

    // Also include immediate small files via Node fs.readdir (takes ~1ms!) so users ALWAYS see files in folders
    try {
      const diskPath = targetNorm === rootNorm ? `${drv}:\\` : cleanTarget;
      const entries = await fs.readdir(diskPath, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isFile() && !ent.isSymbolicLink()) {
          const full = diskPath.endsWith('\\') ? `${diskPath}${ent.name}` : `${diskPath}\\${ent.name}`;
          if (!seenFiles.has(norm(full))) {
            try {
              const st = await fs.stat(full);
              seenFiles.add(norm(full));
              childFiles.push(
                compactChild({
                  name: ent.name,
                  path: full,
                  isDirectory: false,
                  sizeBytes: st.size,
                  modified: st.mtime.toISOString().slice(0, 10),
                })
              );
            } catch {
              // Skip locked system files like DumpStack.log.tmp
            }
          }
        }
      }
    } catch {
      // Ignore inaccessible dirs
    }

    const selfDir =
      targetNorm === rootNorm
        ? { sizeBytes: scan.usedBytes, fileCount: scan.totalFiles, name: `${drv}:\\` }
        : index.dirByPath.get(targetNorm);

    // Use instant cached response if we have cached subfolders or we are at root/shallow depth
    const depth = targetNorm === rootNorm ? 0 : targetNorm.split('\\').length - 1;
    if (childDirs.length > 0 || depth <= 4) {
      const merged = [...childDirs, ...childFiles]
        .filter((x) => x.sizeBytes > 0 || x.isDirectory)
        .sort((a, b) => b.sizeBytes - a.sizeBytes)
        .slice(0, 60);

      const totalSz = selfDir
        ? Number(selfDir.sizeBytes ?? 0)
        : merged.reduce((s, x) => s + x.sizeBytes, 0);

      return {
        exists: true,
        source: 'cached',
        path: targetNorm === rootNorm ? `${drv}:\\` : cleanTarget,
        name: targetNorm === rootNorm ? `${drv}:\\` : path.win32.basename(cleanTarget),
        isDirectory: true,
        sizeBytes: totalSz,
        fileCount: selfDir ? Number(selfDir.fileCount ?? 0) : merged.length,
        children: merged,
      };
    }
  }

  // Fallback to fast parallel live inspection for deep folders (> depth 5) or explicit live refresh
  const live = await inspectPath(cleanTarget);
  const idx = cachedEntry?.index || null;
  return {
    ...live,
    source: 'live',
    children: Array.isArray(live.children) ? live.children.slice(0, 60).map((c) => compactChild(c, idx)) : [],
  };
}

// Fast 1-3ms search of folders & files on a specific drive for chat @ mentions
export async function searchPaths(driveLetter, rawQuery = '') {
  const drv = (driveLetter || 'C').replace(/[^a-zA-Z]/g, '').toUpperCase();
  const q = String(rawQuery || '').trim();
  const qLower = q.toLowerCase().replace(/\//g, '\\');
  const cachedEntry = await getRawCachedScanEntry(drv);
  const scan = cachedEntry?.scan || null;
  const index = cachedEntry?.index || null;

  const results = [];
  const seen = new Set();

  // If user typed a literal path on this drive (e.g. C:\Users\Name\... or \Users\...), check disk directly first
  if (q.length >= 2) {
    let candidate = null;
    if (/^[a-zA-Z]:[\\/]/.test(q) && q[0].toUpperCase() === drv) {
      candidate = q.replace(/\//g, '\\');
    } else if (q.startsWith('\\') || q.startsWith('/')) {
      candidate = `${drv}:${q.replace(/\//g, '\\')}`;
    }
    if (candidate) {
      try {
        const st = await fs.stat(candidate);
        const key = norm(candidate);
        seen.add(key);
        results.push({
          path: candidate,
          name: path.win32.basename(candidate) || `${drv}:\\`,
          sizeBytes: st.isDirectory() ? 0 : st.size,
          isDirectory: st.isDirectory(),
          modified: st.mtime.toISOString().slice(0, 10),
          score: 10000,
        });
      } catch {
        // Not an exact complete path yet; fall through to substring search
      }
    }
  }

  if (scan) {
    const pushCandidate = (entry, isDirectory) => {
      const p = entry.Path || entry.path || '';
      if (!p) return;
      const key = norm(p);
      if (seen.has(key)) return;
      const name = entry.Name || entry.name || path.win32.basename(p);
      const sizeBytes = Number(entry.SizeBytes ?? entry.sizeBytes ?? 0);
      const modified = (entry.Modified || entry.modified || '').slice(0, 10);

      if (!qLower) {
        // Default suggestions when user just types "@": top interesting folders & large files
        const depth = Number(entry.Depth ?? entry.depth ?? 1);
        if (isDirectory && depth > 4) return;
        seen.add(key);
        // Slightly prioritize non-Windows user folders so suggestions are super useful
        const userBoost = key.includes('\\users\\') && depth >= 2 ? 1.4 : 1;
        results.push({
          path: p,
          name,
          sizeBytes,
          isDirectory,
          modified,
          score: Math.log10(Math.max(10, sizeBytes)) * userBoost,
        });
        return;
      }

      const nameLower = name.toLowerCase();
      let score = 0;
      if (nameLower === qLower) score = 5000;
      else if (nameLower.startsWith(qLower)) score = 3000;
      else if (nameLower.includes(qLower)) score = 1800;
      else if (key.endsWith(qLower)) score = 1600;
      else if (key.includes(qLower)) score = 900;
      else {
        // Multi-word token match (e.g. "app models" -> matches AppData\Local\...\models)
        const tokens = qLower.split(/\s+/).filter(Boolean);
        if (tokens.length > 1 && tokens.every((t) => key.includes(t))) {
          score = 1200;
        }
      }

      if (score > 0) {
        seen.add(key);
        // Add tie-breaker based on size so larger folders bubble up first
        results.push({
          path: p,
          name,
          sizeBytes,
          isDirectory,
          modified,
          score: score + Math.log10(Math.max(10, sizeBytes)) * 15,
        });
      }
    };

    for (const d of scan.directories || []) pushCandidate(d, true);
    for (const f of scan.rootFiles || []) pushCandidate(f, false);
    for (const f of scan.largeFiles || []) pushCandidate(f, false);
    for (const f of scan.notableFiles || []) pushCandidate(f, false);

    // If user typed a literal path that matched fs.stat above and it was a directory, backfill cached size if known
    if (results.length > 0 && results[0].score === 10000 && results[0].isDirectory && results[0].sizeBytes === 0) {
      const matchDir = index?.dirByPath.get(norm(results[0].path));
      if (matchDir) results[0].sizeBytes = matchDir.sizeBytes;
    }

    // If user typed a partial real directory path like "C:\Users\Name\AppData\Local\Ch" that has subfolders not in scan,
    // check immediate siblings via fs.readdir (~1ms) so live filesystem completion works anywhere on the drive!
    if (/^[a-zA-Z]:[\\/]/.test(q) && q[0].toUpperCase() === drv) {
      const cleaned = q.replace(/\//g, '\\');
      const lastSlash = cleaned.lastIndexOf('\\');
      if (lastSlash >= 2) {
        const parentDir = cleaned.slice(0, lastSlash + 1);
        const prefix = cleaned.slice(lastSlash + 1).toLowerCase();
        try {
          const entries = await fs.readdir(parentDir, { withFileTypes: true });
          for (const ent of entries) {
            if (prefix && !ent.name.toLowerCase().startsWith(prefix)) continue;
            const full = `${parentDir}${ent.name}`;
            const key = norm(full);
            if (seen.has(key)) continue;
            seen.add(key);
            let sz = 0;
            if (!ent.isDirectory()) {
              try {
                sz = (await fs.stat(full)).size;
              } catch {}
            } else {
              const cachedD = index?.dirByPath.get(key);
              if (cachedD) sz = cachedD.sizeBytes;
            }
            results.push({
              path: full,
              name: ent.name,
              sizeBytes: sz,
              isDirectory: ent.isDirectory(),
              score: 4200 + Math.log10(Math.max(10, sz)) * 10,
            });
            if (results.length >= 40) break;
          }
        } catch {
          // Parent directory not readable yet
        }
      }
    }
  }

  results.sort((a, b) => b.score - a.score || b.sizeBytes - a.sizeBytes);
  return results.slice(0, 12).map(({ score: _score, modified, ...rest }) =>
    modified ? { ...rest, modified } : rest
  );
}

export async function inspectPath(targetPath) {
  const key = norm(targetPath);
  const hit = inspectCache.get(key);
  if (hit && Date.now() - hit.ts < 20000) {
    return hit.data;
  }

  // If caller asks to inspect a drive root like C:\, use instant cached browse instead of 30s rescan!
  if (/^[a-z]:$/.test(key)) {
    const cached = await browsePath(`${key.toUpperCase()}\\`, false);
    return cached;
  }

  const escaped = targetPath.replace(/'/g, "''");
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$p = '${escaped}'
if (-not (Test-Path -LiteralPath $p)) {
  [PSCustomObject]@{ exists = $false; path = $p } | ConvertTo-Json -Compress
  exit 0
}
$item = Get-Item -LiteralPath $p -Force
$isDir = $item.PSIsContainer
$isLink = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)

if (-not $isDir) {
  [PSCustomObject]@{
    exists = $true
    path = $item.FullName
    name = $item.Name
    isDirectory = $false
    isReparsePoint = $isLink
    sizeBytes = [int64]$item.Length
    fileCount = 1
    modified = $item.LastWriteTime.ToString('yyyy-MM-dd')
    children = @()
  } | ConvertTo-Json -Depth 4 -Compress
  exit 0
}

$cs = @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

public class FastInspectorV2 {
    private const uint DIR = 0x10, REPARSE = 0x400, CLOUD = 0x1000 | 0x00400000;
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WIN32_FIND_DATAW {
        public uint dwFileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime, ftLastAccessTime, ftLastWriteTime;
        public uint nFileSizeHigh, nFileSizeLow, dwReserved0, dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string cAlternateFileName;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindFirstFileExW(string lpFileName, int fInfoLevelId, out WIN32_FIND_DATAW lpFindFileData, int fSearchOp, IntPtr lpSearchFilter, int dwAdditionalFlags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATAW lpFindFileData);
    [DllImport("kernel32.dll")]
    private static extern bool FindClose(IntPtr hFindFile);

    public class Child {
        public string name, path, modified;
        public bool isDirectory, isReparsePoint;
        public long sizeBytes, fileCount;
    }

    private static string Iso(System.Runtime.InteropServices.ComTypes.FILETIME ft) {
        try {
            long h = (((long)ft.dwHighDateTime) << 32) | (uint)ft.dwLowDateTime;
            return h > 0 ? DateTime.FromFileTimeUtc(h).ToString("yyyy-MM-dd") : "";
        } catch { return ""; }
    }

    private static Tuple<long, long> Walk(string dir) {
        long sum = 0, cnt = 0;
        WIN32_FIND_DATAW d;
        string q = dir.StartsWith(@"\\\\?\\") ? dir : @"\\\\?\\" + dir;
        if (!q.EndsWith(@"\\")) q += @"\\";
        IntPtr h = FindFirstFileExW(q + "*", 1, out d, 0, IntPtr.Zero, 2);
        if (h == new IntPtr(-1)) return Tuple.Create(0L, 0L);
        try {
            do {
                string n = d.cFileName;
                if (n == "." || n == "..") continue;
                if ((d.dwFileAttributes & DIR) != 0) {
                    if ((d.dwFileAttributes & REPARSE) == 0) {
                        var sub = Walk(q + n);
                        sum += sub.Item1; cnt += sub.Item2;
                    }
                } else if ((d.dwFileAttributes & CLOUD) == 0) {
                    sum += ((long)d.nFileSizeHigh << 32) | d.nFileSizeLow;
                    cnt++;
                }
            } while (FindNextFileW(h, out d));
        } finally { FindClose(h); }
        return Tuple.Create(sum, cnt);
    }

    public static List<Child> InspectChildren(string root) {
        var raw = new List<Child>();
        WIN32_FIND_DATAW d;
        string clean = root.EndsWith(@"\\") ? root : root + @"\\";
        string q = clean.StartsWith(@"\\\\?\\") ? clean : @"\\\\?\\" + clean;
        IntPtr h = FindFirstFileExW(q + "*", 1, out d, 0, IntPtr.Zero, 2);
        if (h == new IntPtr(-1)) return raw;
        try {
            do {
                string n = d.cFileName;
                if (n == "." || n == "..") continue;
                bool isDir = (d.dwFileAttributes & DIR) != 0;
                bool isRep = (d.dwFileAttributes & REPARSE) != 0;
                raw.Add(new Child {
                    name = n,
                    path = clean + n,
                    modified = Iso(d.ftLastWriteTime),
                    isDirectory = isDir,
                    isReparsePoint = isRep,
                    sizeBytes = isDir ? 0 : (((d.dwFileAttributes & CLOUD) == 0) ? (((long)d.nFileSizeHigh << 32) | d.nFileSizeLow) : 0),
                    fileCount = isDir ? 0 : 1
                });
            } while (FindNextFileW(h, out d));
        } finally { FindClose(h); }

        Parallel.ForEach(raw.Where(c => c.isDirectory && !c.isReparsePoint), new ParallelOptions { MaxDegreeOfParallelism = 12 }, c => {
            var r = Walk(c.path);
            c.sizeBytes = r.Item1;
            c.fileCount = r.Item2;
        });

        return raw.OrderByDescending(c => c.sizeBytes).Take(60).ToList();
    }
}
"@
Add-Type -TypeDefinition $cs -Language CSharp
$children = [FastInspectorV2]::InspectChildren($item.FullName)
$totalBytes = ($children | Measure-Object -Property sizeBytes -Sum).Sum
$totalFiles = ($children | Measure-Object -Property fileCount -Sum).Sum

[PSCustomObject]@{
  exists = $true
  path = $item.FullName
  name = $item.Name
  isDirectory = $true
  isReparsePoint = $isLink
  sizeBytes = [int64]$totalBytes
  fileCount = [int64]$totalFiles
  modified = $item.LastWriteTime.ToString('yyyy-MM-dd')
  children = @($children)
} | ConvertTo-Json -Depth 4 -Compress
`;
  const { stdout } = await runPwsh(ps, 25000);
  const data = stdout ? JSON.parse(stdout) : { exists: false, path: targetPath };
  inspectCache.set(key, { ts: Date.now(), data });
  return data;
}
