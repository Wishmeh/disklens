import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_DIR, inspectPath, runPwsh } from './scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const LOG_FILE = path.join(CACHE_DIR, 'activity-log.json');

const USER_PROFILE = (process.env.USERPROFILE || 'C:\\Users\\Default').toLowerCase();
const LOCAL_APPDATA = (process.env.LOCALAPPDATA || `${USER_PROFILE}\\appdata\\local`).toLowerCase();
const ROAMING_APPDATA = (process.env.APPDATA || `${USER_PROFILE}\\appdata\\roaming`).toLowerCase();

// Hard blocklist of critical OS / root paths that can NEVER be deleted or moved by the app
const BLOCKED_EXACT = new Set([
  'c:',
  'c:\\',
  'd:',
  'd:\\',
  'e:',
  'e:\\',
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\users',
  'c:\\system volume information',
  'c:\\recovery',
  'c:\\pagefile.sys',
  'c:\\swapfile.sys',
  'c:\\hiberfil.sys',
  'c:\\$recycle.bin',
  USER_PROFILE,
  `${USER_PROFILE}\\appdata`,
  LOCAL_APPDATA,
  ROAMING_APPDATA,
  `${USER_PROFILE}\\desktop`,
  `${USER_PROFILE}\\documents`,
  APP_ROOT.toLowerCase(),
]);

const BLOCKED_PREFIXES = [
  'c:\\windows\\',
  'c:\\program files\\',
  'c:\\program files (x86)\\',
  'c:\\programdata\\microsoft\\',
  'c:\\system volume information\\',
  'c:\\recovery\\',
  `${APP_ROOT.toLowerCase()}\\`,
];

export const ALLOWLISTED_COMMANDS = {
  empty_recycle_bin: {
    label: 'Empty Windows Recycle Bin',
    description: 'Permanently empties items currently sitting in the Recycle Bin.',
    risk: 'safe',
    needsAdmin: false,
  },
  npm_cache_clean: {
    label: 'Clean npm cache',
    description: 'Runs `npm cache clean --force` to clear cached npm tarballs.',
    risk: 'safe',
    needsAdmin: false,
  },
  pnpm_store_prune: {
    label: 'Prune unused pnpm store packages',
    description: 'Runs `pnpm store prune` to remove unreferenced packages from the pnpm store.',
    risk: 'safe',
    needsAdmin: false,
  },
  pip_cache_purge: {
    label: 'Purge Python pip cache',
    description: 'Runs `python -m pip cache purge` to clear downloaded wheel/source caches.',
    risk: 'safe',
    needsAdmin: false,
  },
  docker_builder_prune: {
    label: 'Prune Docker build cache',
    description: 'Runs `docker builder prune -f` to reclaim unused Docker build cache (frees space on your Docker data drive).',
    risk: 'safe',
    needsAdmin: false,
  },
  disable_hibernation: {
    label: 'Disable Windows Hibernation (frees hiberfil.sys)',
    description: 'Requests Administrator approval (UAC) to run `powercfg -h off`, removing C:\\hiberfil.sys. Sleep still works.',
    risk: 'moderate',
    needsAdmin: true,
  },
  reduce_hibernation: {
    label: 'Reduce Hibernation file size (~50% smaller)',
    description: 'Requests Administrator approval (UAC) to run `powercfg /h /type reduced`, keeping Fast Startup while cutting hiberfil.sys size.',
    risk: 'moderate',
    needsAdmin: true,
  },
  open_disk_cleanup: {
    label: 'Open Windows Disk Cleanup',
    description: 'Launches built-in Windows Disk Cleanup (`cleanmgr.exe`) so you can safely remove old GPU driver packages and Windows Update files.',
    risk: 'safe',
    needsAdmin: false,
  },
  open_storage_settings: {
    label: 'Open Windows Storage Settings',
    description: 'Opens Windows Settings → System → Storage to inspect Store apps and System Restore.',
    risk: 'safe',
    needsAdmin: false,
  },
};

export function validatePathSafety(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') {
    return { allowed: false, reason: 'Invalid empty path' };
  }
  const normalized = path.win32.resolve(rawPath.trim());
  const lower = normalized.toLowerCase().replace(/\\+$/, '');
  const withSlash = lower + '\\';

  if (!/^[a-z]:\\.+/.test(normalized.toLowerCase())) {
    return { allowed: false, reason: 'Cannot modify a drive root or non-absolute path' };
  }
  if (BLOCKED_EXACT.has(lower) || BLOCKED_EXACT.has(withSlash)) {
    return { allowed: false, reason: `Protected system/root path cannot be modified: ${normalized}` };
  }
  for (const prefix of BLOCKED_PREFIXES) {
    if (lower.startsWith(prefix) || withSlash.startsWith(prefix)) {
      return { allowed: false, reason: `Protected OS/application path cannot be deleted directly: ${normalized}` };
    }
  }
  return { allowed: true, normalized };
}

export async function verifyAction(action) {
  const verified = {
    id: action.id || `act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: action.type,
    title: action.title || 'Storage action',
    why: action.why || '',
    implications: action.implications || '',
    risk: action.risk || 'moderate',
    commandId: action.commandId || null,
    destination: action.destination || null,
    paths: [],
    verifiedSizeBytes: 0,
    status: 'ready',
    blockedReason: null,
  };

  if (action.type === 'command') {
    const cmd = ALLOWLISTED_COMMANDS[action.commandId];
    if (!cmd) {
      verified.status = 'blocked';
      verified.blockedReason = `Command "${action.commandId}" is not in the safety allowlist.`;
      return verified;
    }
    verified.risk = cmd.risk;
    verified.title = action.title || cmd.label;
    verified.implications = action.implications || cmd.description;
    verified.verifiedSizeBytes = Number(action.estimatedBytes || 0);
    return verified;
  }

  if (action.type === 'open_explorer') {
    const p = Array.isArray(action.paths) ? action.paths[0] : action.path;
    verified.paths = p ? [{ path: p, sizeBytes: 0, exists: true }] : [];
    return verified;
  }

  const rawPaths = Array.isArray(action.paths)
    ? action.paths.map((x) => (typeof x === 'string' ? x : x.path))
    : action.path
      ? [action.path]
      : [];

  if (rawPaths.length === 0) {
    verified.status = 'blocked';
    verified.blockedReason = 'No valid file or folder path specified.';
    return verified;
  }

  let totalBytes = 0;
  let existingCount = 0;
  for (const rp of rawPaths) {
    const check = validatePathSafety(rp);
    if (!check.allowed) {
      verified.status = 'blocked';
      verified.blockedReason = check.reason;
      verified.paths.push({ path: rp, sizeBytes: 0, exists: false, blocked: true, reason: check.reason });
      continue;
    }
    try {
      const info = await inspectPath(check.normalized);
      if (info.exists) {
        existingCount++;
        totalBytes += info.sizeBytes || 0;
        verified.paths.push({
          path: info.path,
          sizeBytes: info.sizeBytes || 0,
          exists: true,
          isDirectory: info.isDirectory,
          fileCount: info.fileCount || 0,
        });
      } else {
        verified.paths.push({ path: check.normalized, sizeBytes: 0, exists: false });
      }
    } catch {
      verified.paths.push({ path: check.normalized, sizeBytes: 0, exists: false });
    }
  }

  verified.verifiedSizeBytes = totalBytes;
  if (verified.status !== 'blocked' && existingCount === 0) {
    verified.status = 'missing';
    verified.blockedReason = 'None of the target paths exist anymore (may already be cleaned).';
  }

  if ((action.type === 'move' || action.type === 'move_with_junction') && verified.status === 'ready') {
    if (!action.destination || !/^[a-zA-Z]:\\.+/.test(action.destination)) {
      verified.status = 'blocked';
      verified.blockedReason = 'Move action requires a valid destination path (e.g. D:\\DiskLens-Moved\\FolderName).';
    } else {
      const destCheck = validatePathSafety(action.destination);
      if (!destCheck.allowed) {
        verified.status = 'blocked';
        verified.blockedReason = `Unsafe move destination: ${destCheck.reason}`;
      } else {
        const destLower = destCheck.normalized.toLowerCase();
        const srcPath = verified.paths.find((p) => p.exists)?.path?.toLowerCase();
        if (srcPath && (destLower === srcPath || destLower.startsWith(srcPath + '\\'))) {
          verified.status = 'blocked';
          verified.blockedReason = 'Destination cannot be the same as or inside the source folder.';
        }
      }
    }
  }

  return verified;
}

async function appendLog(entry) {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  let log = [];
  try {
    log = JSON.parse(await fs.readFile(LOG_FILE, 'utf8'));
    if (!Array.isArray(log)) log = [];
  } catch {
    log = [];
  }
  log.unshift({ ...entry, timestamp: new Date().toISOString() });
  await fs.writeFile(LOG_FILE, JSON.stringify(log.slice(0, 100), null, 2), 'utf8');
}

export async function getActivityLog() {
  try {
    return JSON.parse(await fs.readFile(LOG_FILE, 'utf8'));
  } catch {
    return [];
  }
}

export async function openInExplorer(targetPath) {
  if (!targetPath || typeof targetPath !== 'string' || !/^[a-zA-Z]:[\\/]/.test(targetPath.trim())) {
    throw new Error('Invalid Windows path');
  }
  const normalized = path.win32.resolve(targetPath.trim());
  const child = spawn('explorer.exe', [normalized], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { ok: true, path: normalized };
}

export async function executeApprovedAction(action) {
  const verified = await verifyAction(action);
  if (verified.status !== 'ready') {
    return { ok: false, error: verified.blockedReason || `Action status is ${verified.status}`, freedBytes: 0 };
  }

  const result = {
    ok: true,
    actionId: verified.id,
    title: verified.title,
    type: verified.type,
    freedBytes: 0,
    details: [],
    warnings: [],
  };

  try {
    if (verified.type === 'open_explorer' && verified.paths[0]) {
      await openInExplorer(verified.paths[0].path);
      result.details.push(`Opened ${verified.paths[0].path} in File Explorer.`);
      return result;
    }

    if (verified.type === 'command') {
      const cmdId = verified.commandId;
      if (cmdId === 'empty_recycle_bin') {
        await runPwsh('Clear-RecycleBin -Force -ErrorAction SilentlyContinue', 60000);
        result.freedBytes = verified.verifiedSizeBytes;
        result.details.push('Recycle Bin emptied.');
      } else if (cmdId === 'npm_cache_clean') {
        await runPwsh('npm cache clean --force', 60000);
        result.details.push('npm cache cleared.');
      } else if (cmdId === 'pnpm_store_prune') {
        await runPwsh('pnpm store prune', 60000);
        result.details.push('Unused pnpm store packages pruned.');
      } else if (cmdId === 'pip_cache_purge') {
        await runPwsh('python -m pip cache purge', 60000);
        result.details.push('pip cache purged.');
      } else if (cmdId === 'docker_builder_prune') {
        const out = await runPwsh('docker builder prune -f', 120000);
        result.details.push(out.stdout || 'Docker build cache pruned.');
      } else if (cmdId === 'disable_hibernation') {
        await runPwsh("Start-Process -FilePath 'powercfg.exe' -ArgumentList '-h','off' -Verb RunAs -Wait", 60000);
        result.freedBytes = verified.verifiedSizeBytes;
        result.details.push('Disabled hibernation via elevated powercfg.');
      } else if (cmdId === 'reduce_hibernation') {
        await runPwsh("Start-Process -FilePath 'powercfg.exe' -ArgumentList '/h','/type','reduced' -Verb RunAs -Wait", 60000);
        result.details.push('Reduced hibernation file size via elevated powercfg.');
      } else if (cmdId === 'open_disk_cleanup') {
        spawn('cleanmgr.exe', ['/d', 'C'], { detached: true, stdio: 'ignore' }).unref();
        result.details.push('Opened Windows Disk Cleanup for C:. Click "Clean up system files" to remove old GPU drivers.');
      } else if (cmdId === 'open_storage_settings') {
        spawn('cmd.exe', ['/c', 'start', 'ms-settings:storagesense'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        result.details.push('Opened Windows Storage Settings.');
      }
      await appendLog({ ...result, paths: verified.paths.map((p) => p.path) });
      return result;
    }

    if (verified.type === 'recycle') {
      for (const pObj of verified.paths.filter((x) => x.exists)) {
        const escaped = pObj.path.replace(/'/g, "''");
        const ps = `
Add-Type -AssemblyName Microsoft.VisualBasic
$p = '${escaped}'
if (Test-Path -LiteralPath $p -PathType Container) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
} elseif (Test-Path -LiteralPath $p -PathType Leaf) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
}
`;
        try {
          await runPwsh(ps, 120000);
          result.freedBytes += pObj.sizeBytes;
          result.details.push(`Sent to Recycle Bin: ${pObj.path}`);
        } catch (err) {
          result.warnings.push(`Could not recycle ${pObj.path}: ${err.message}`);
        }
      }
    } else if (verified.type === 'delete_permanent') {
      for (const pObj of verified.paths.filter((x) => x.exists)) {
        const escaped = pObj.path.replace(/'/g, "''");
        const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$p = '${escaped}'
$before = 0L
if (Test-Path -LiteralPath $p -PathType Container) {
  Get-ChildItem -LiteralPath $p -Force -Recurse -File | ForEach-Object { $before += $_.Length }
  # Delete contents gracefully (handles locked files in Temp/caches without aborting)
  Get-ChildItem -LiteralPath $p -Force | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
  # Remove folder itself if now empty and not a special root cache folder like Temp
  $remaining = @(Get-ChildItem -LiteralPath $p -Force)
  $after = 0L
  Get-ChildItem -LiteralPath $p -Force -Recurse -File | ForEach-Object { $after += $_.Length }
  if ($remaining.Count -eq 0 -and ($p -notmatch '\\\\Temp$')) {
    Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  }
  [PSCustomObject]@{ freed = [int64]($before - $after); remainingFiles = $remaining.Count } | ConvertTo-Json -Compress
} elseif (Test-Path -LiteralPath $p -PathType Leaf) {
  $len = (Get-Item -LiteralPath $p -Force).Length
  Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  $still = Test-Path -LiteralPath $p
  [PSCustomObject]@{ freed = if ($still) { 0L } else { [int64]$len }; remainingFiles = if ($still) { 1 } else { 0 } } | ConvertTo-Json -Compress
}
`;
        const { stdout } = await runPwsh(ps, 180000);
        const parsed = stdout ? JSON.parse(stdout) : { freed: pObj.sizeBytes, remainingFiles: 0 };
        result.freedBytes += Number(parsed.freed || 0);
        result.details.push(`Cleaned ${pObj.path}`);
        if (parsed.remainingFiles > 0) {
          result.warnings.push(`${parsed.remainingFiles} in-use item(s) in ${pObj.path} were safely skipped.`);
        }
      }
    } else if (verified.type === 'move' || verified.type === 'move_with_junction') {
      const pObj = verified.paths.find((x) => x.exists);
      if (!pObj) throw new Error('Source path does not exist.');
      const dest = path.win32.resolve(verified.destination);
      const srcEsc = pObj.path.replace(/'/g, "''");
      const dstEsc = dest.replace(/'/g, "''");
      const makeJunction = verified.type === 'move_with_junction' && pObj.isDirectory;

      const ps = `
$ErrorActionPreference = 'Stop'
$src = '${srcEsc}'
$dst = '${dstEsc}'
$parent = Split-Path -Parent $dst
if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
if (Test-Path -LiteralPath $src -PathType Container) {
  if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
  $null = robocopy $src $dst /E /COPY:DAT /R:1 /W:1 /MT:8 /NFL /NDL /NJH /NJS
  $rc = $LASTEXITCODE
  if ($rc -ge 8) { throw "Robocopy failed with exit code $rc" }
  Remove-Item -LiteralPath $src -Recurse -Force
  ${makeJunction ? `New-Item -ItemType Junction -Path $src -Target $dst -Force | Out-Null` : ''}
} else {
  Move-Item -LiteralPath $src -Destination $dst -Force
}
Write-Output "MOVED_OK"
`;
      await runPwsh(ps, 600000);
      result.freedBytes += pObj.sizeBytes;
      result.details.push(
        makeJunction
          ? `Moved ${pObj.path} → ${dest} and created an NTFS link so the app keeps working.`
          : `Moved ${pObj.path} → ${dest}.`
      );
    }
  } catch (err) {
    result.ok = false;
    result.error = err.message;
  }

  await appendLog({ ...result, paths: verified.paths.map((p) => p.path), destination: verified.destination });
  return result;
}
