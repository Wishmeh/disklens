const GB = 1024 ** 3;
const MB = 1024 ** 2;

function norm(p) {
  return (p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function findDir(dirMap, targetPath) {
  return dirMap.get(norm(targetPath)) || null;
}

function findBestTargetDrive(currentLetter, drives) {
  const others = (drives || [])
    .filter((d) => d.letter !== currentLetter && d.freeBytes > 5 * GB)
    .sort((a, b) => b.freeBytes - a.freeBytes);
  return others[0] || null;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(0)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export function buildInsights(scan, drives = []) {
  const dirs = scan.directories || [];
  const dirMap = new Map();
  for (const d of dirs) {
    dirMap.set(norm(d.Path || d.path), {
      path: d.Path || d.path,
      name: d.Name || d.name,
      parent: d.Parent || d.parent,
      depth: d.Depth ?? d.depth,
      sizeBytes: Number(d.SizeBytes ?? d.sizeBytes ?? 0),
      fileCount: Number(d.FileCount ?? d.fileCount ?? 0),
      modified: d.Modified || d.modified || '',
    });
  }

  const bestMoveDrive = findBestTargetDrive(scan.driveLetter, drives);
  const moveLabel = bestMoveDrive
    ? `${bestMoveDrive.letter}: (${formatBytes(bestMoveDrive.freeBytes)} free)`
    : null;

  const userProfile = scan.userProfile || '';
  const localAppData = scan.localAppData || '';
  const roamingAppData = scan.roamingAppData || '';
  const isSystemDrive = scan.driveLetter === 'C';

  const items = [];
  const claimedPaths = new Set();

  const claim = (p) => claimedPaths.add(norm(p));
  const isClaimed = (p) => {
    const np = norm(p);
    for (const c of claimedPaths) {
      if (np === c || np.startsWith(c + '\\') || c.startsWith(np + '\\')) return true;
    }
    return false;
  };

  // --- 1. SAFE TO CLEAN ITEMS ---

  if (isSystemDrive) {
    // 1a. Dev & package manager caches, Temp, crash dumps & stale updaters
    const cachePaths = [
      { p: `${localAppData}\\Temp`, note: 'Windows user temporary files' },
      { p: `${localAppData}\\npm-cache`, note: 'npm download cache' },
      { p: `${localAppData}\\pnpm`, note: 'pnpm package store' },
      { p: `${localAppData}\\pip\\cache`, note: 'Python pip download cache' },
      { p: `${localAppData}\\pip`, note: 'Python pip cache' },
      { p: `${localAppData}\\uv\\cache`, note: 'uv Python package cache' },
      { p: `${localAppData}\\Yarn\\Cache`, note: 'Yarn download cache' },
      { p: `${localAppData}\\NuGet\\v3-cache`, note: 'NuGet download cache' },
      { p: `${localAppData}\\ms-playwright`, note: 'Playwright browser binaries' },
      { p: `${localAppData}\\CrashDumps`, note: 'App crash dump files' },
      { p: `${localAppData}\\D3DSCache`, note: 'Direct3D shader cache' },
      { p: `${userProfile}\\.cache`, note: 'Local tool & package caches' },
      { p: `${userProfile}\\.gradle\\caches`, note: 'Gradle build cache' },
      { p: `${userProfile}\\.m2\\repository`, note: 'Maven local dependency cache' },
    ];

    const foundCaches = [];
    for (const c of cachePaths) {
      if (c.p.endsWith('\\pip') && foundCaches.some((x) => norm(x.path).startsWith(norm(c.p)))) continue;
      const d = findDir(dirMap, c.p);
      if (d && d.sizeBytes >= 80 * MB) {
        foundCaches.push({ path: d.path, sizeBytes: d.sizeBytes, note: c.note });
        claim(d.path);
      }
    }

    // Auto-detect stale Electron/desktop *-updater folders in AppData\Local
    const localNorm = norm(localAppData);
    for (const d of dirMap.values()) {
      if (norm(d.parent) === localNorm && /[-_]updater$/i.test(d.name) && d.sizeBytes >= 100 * MB && !isClaimed(d.path)) {
        foundCaches.push({ path: d.path, sizeBytes: d.sizeBytes, note: 'Cached desktop app updater files' });
        claim(d.path);
      }
    }

    const totalCacheBytes = foundCaches.reduce((s, x) => s + x.sizeBytes, 0);
    if (totalCacheBytes >= 200 * MB) {
      items.push({
        id: 'safe-dev-temp-caches',
        tier: 'safe',
        category: 'Caches & temp',
        title: 'Dev caches, temp files & stale updaters',
        sizeBytes: totalCacheBytes,
        whatItIs:
          'Temporary files, old app updaters, and downloaded copies of code packages kept on disk to speed up reinstalls.',
        ifDeleted:
          'Nothing breaks and no personal files are lost. Any package or tool you install later simply re-downloads automatically.',
        recommendedMode: 'delete_permanent',
        paths: foundCaches.sort((a, b) => b.sizeBytes - a.sizeBytes),
      });
    }

    // 1b. Chrome browser caches
    const cb = scan.chromeBreakdown;
    if (cb) {
      const pureCacheBytes = (cb.cacheStorageBytes || 0) + (cb.codeCacheBytes || 0) + (cb.httpCacheBytes || 0);
      if (pureCacheBytes >= 250 * MB) {
        const chromePaths = [];
        if (cb.cacheStorageBytes >= 50 * MB) {
          chromePaths.push({
            path: `${cb.basePath}\\Service Worker\\CacheStorage`,
            sizeBytes: cb.cacheStorageBytes,
            note: 'Website offline Service Worker cache',
          });
        }
        if (cb.codeCacheBytes >= 50 * MB) {
          chromePaths.push({
            path: `${cb.basePath}\\Code Cache`,
            sizeBytes: cb.codeCacheBytes,
            note: 'Compiled website JS cache',
          });
        }
        if (cb.httpCacheBytes >= 50 * MB) {
          chromePaths.push({
            path: `${cb.basePath}\\Cache`,
            sizeBytes: cb.httpCacheBytes,
            note: 'Browser HTTP cache',
          });
        }
        chromePaths.forEach((x) => claim(x.path));
        items.push({
          id: 'safe-chrome-cache',
          tier: 'safe',
          category: 'Browser data',
          title: 'Chrome web cache',
          sizeBytes: pureCacheBytes,
          whatItIs:
            'Cached scripts, images, and Service Worker files Chrome saved so websites load slightly faster.',
          ifDeleted:
            'Bookmarks, logins, and passwords stay untouched. Close Chrome before clearing; sites will simply re-fetch cached assets once.',
          recommendedMode: 'delete_permanent',
          paths: chromePaths,
        });
      }

      if ((cb.indexedDbBytes || 0) >= 500 * MB) {
        const originNames = (cb.topIndexedDb || [])
          .slice(0, 3)
          .map((s) => s.origin.replace(/^https?_/, '').replace(/^www\./, '').replace(/_0\.indexeddb\..*$/, ''));
        const topOriginsWithSize = (cb.topIndexedDb || [])
          .slice(0, 4)
          .map((s) => `${s.origin.replace(/^https?_/, '').replace(/_0\.indexeddb\..*$/, '')} (${formatBytes(s.sizeBytes)})`)
          .join(', ');
        const idbPaths = (cb.topIndexedDb || []).map((s) => ({
          path: s.path,
          sizeBytes: s.sizeBytes,
          note: `Cached site data for ${s.origin}`,
        }));
        claim(`${cb.basePath}\\IndexedDB`);
        items.push({
          id: 'review-chrome-indexeddb',
          tier: 'review',
          category: 'Browser data',
          title: originNames.length
            ? `Chrome site storage (${originNames.join(', ')})`
            : 'Chrome website offline storage (IndexedDB)',
          sizeBytes: cb.indexedDbBytes,
          whatItIs: `Offline media and database cache stored inside Chrome by websites: ${topOriginsWithSize || 'web apps'}.`,
          ifDeleted:
            'Cloud-backed accounts keep all data online, though web apps may briefly re-sync offline media or chat history when reopened.',
          recommendedMode: 'recycle',
          paths: idbPaths.length
            ? idbPaths
            : [{ path: `${cb.basePath}\\IndexedDB`, sizeBytes: cb.indexedDbBytes, note: 'Chrome IndexedDB' }],
        });
      }
    }

    // 1c. GPU Shader Caches (AMD, NVIDIA, Intel)
    const gpuCacheCandidates = [
      { p: `${localAppData}\\AMD`, note: 'AMD DirectX/Vulkan shader cache & logs' },
      { p: `${localAppData}\\NVIDIA\\DXCache`, note: 'NVIDIA DirectX shader cache' },
      { p: `${localAppData}\\NVIDIA\\GLCache`, note: 'NVIDIA OpenGL shader cache' },
      { p: `${localAppData}\\Intel\\ShaderCache`, note: 'Intel graphics shader cache' },
    ];
    const foundGpu = [];
    for (const g of gpuCacheCandidates) {
      const d = findDir(dirMap, g.p);
      if (d && d.sizeBytes >= 250 * MB && !isClaimed(d.path)) {
        foundGpu.push({ path: d.path, sizeBytes: d.sizeBytes, note: g.note });
        claim(d.path);
      }
    }
    const gpuTotal = foundGpu.reduce((s, x) => s + x.sizeBytes, 0);
    if (gpuTotal >= 300 * MB) {
      items.push({
        id: 'safe-gpu-shader-cache',
        tier: 'safe',
        category: 'Caches & temp',
        title: 'Graphics driver shader cache',
        sizeBytes: gpuTotal,
        whatItIs: 'Pre-compiled DirectX/Vulkan game shaders and logs stored by your graphics driver.',
        ifDeleted:
          'Completely safe. Games may stutter briefly for a few seconds on first launch while shaders recompile.',
        recommendedMode: 'delete_permanent',
        paths: foundGpu,
      });
    }

    // 1d. Old duplicate GPU drivers in DriverStore
    if ((scan.oldAmdDriversBytes || 0) >= 300 * MB) {
      items.push({
        id: 'safe-old-amd-drivers',
        tier: 'safe',
        category: 'System & drivers',
        title: `Old graphics driver packages (${scan.oldAmdDriverCount} superseded versions)`,
        sizeBytes: scan.oldAmdDriversBytes,
        whatItIs: 'Older versions of graphics drivers kept inside Windows DriverStore after driver updates.',
        ifDeleted:
          'Safe if your current graphics driver runs smoothly. You only lose the ability to roll back to older versions. Cleared safely via Windows Disk Cleanup.',
        recommendedMode: 'command',
        commandId: 'open_disk_cleanup',
        paths: [
          {
            path: 'C:\\Windows\\System32\\DriverStore\\FileRepository',
            sizeBytes: scan.oldAmdDriversBytes,
            note: 'Use Windows Disk Cleanup -> Device driver packages',
          },
        ],
      });
    }

    // 1e. Recycle Bin
    if ((scan.recycleBinBytes || 0) >= 100 * MB) {
      items.push({
        id: 'safe-recycle-bin',
        tier: 'safe',
        category: 'Caches & temp',
        title: `Recycle Bin (${scan.recycleBinCount} deleted items)`,
        sizeBytes: scan.recycleBinBytes,
        whatItIs: 'Files you already deleted that are still sitting in the Recycle Bin taking up disk space.',
        ifDeleted: 'Permanently removes those already-deleted files so they can no longer be restored.',
        recommendedMode: 'command',
        commandId: 'empty_recycle_bin',
        paths: [{ path: 'C:\\$Recycle.Bin', sizeBytes: scan.recycleBinBytes, note: `${scan.recycleBinCount} items` }],
      });
    }
  }

  // 1f. Project Build Artifacts (.next, target, .tmp, etc.) on ANY drive
  const buildDirs = (scan.buildDirs || []).filter((d) => !isClaimed(d.Path || d.path));
  if (buildDirs.length > 0) {
    const buildPaths = buildDirs
      .filter((d) => {
        const n = (d.Name || d.name || '').toLowerCase();
        return ['.next', 'target', '.tmp', '__pycache__', 'dist', 'build', '.turbo', '.nuxt'].includes(n);
      })
      .map((d) => ({
        path: d.Path || d.path,
        sizeBytes: Number(d.SizeBytes ?? d.sizeBytes ?? 0),
        note: `Rebuildable ${d.Name || d.name} build/temp folder`,
      }));
    const buildTotal = buildPaths.reduce((s, x) => s + x.sizeBytes, 0);
    if (buildTotal >= 400 * MB) {
      buildPaths.forEach((x) => claim(x.path));
      items.push({
        id: 'safe-project-builds',
        tier: 'safe',
        category: 'Build artifacts',
        title: `Project build & temp caches (${buildPaths.length} folders)`,
        sizeBytes: buildTotal,
        whatItIs:
          'Auto-generated compiler outputs and dev server caches (.next, Rust target, .tmp) inside your code projects.',
        ifDeleted:
          'Your source code is untouched. The next time you run or build those projects, the first build will take a couple minutes longer to recreate them.',
        recommendedMode: 'delete_permanent',
        paths: buildPaths,
      });
    }
  }

  // --- 2. REVIEW & DECIDE ITEMS (100% Generic & Dynamic) ---

  // 2a. Virtual hard disks (.vhdx) — WSL2, Docker Desktop, Hyper-V on ANY drive
  const hugeVhdx = (scan.largeFiles || []).filter(
    (f) => (f.Ext || f.ext || '').toLowerCase() === '.vhdx' && !isClaimed(f.Path || f.path)
  );
  if (hugeVhdx.length > 0) {
    const vhdxTotal = hugeVhdx.reduce((s, f) => s + Number(f.SizeBytes ?? f.sizeBytes ?? 0), 0);
    if (vhdxTotal >= 1 * GB) {
      items.push({
        id: `review-vhdx-${scan.driveLetter}`,
        tier: 'review',
        category: 'Backups & archives',
        title: `Virtual hard disks & WSL/Docker VMs (${hugeVhdx.length} .vhdx files)`,
        sizeBytes: vhdxTotal,
        whatItIs: 'Virtual machine disks (Hyper-V, WSL2, or Docker Desktop data disks) stored on this drive.',
        ifDeleted:
          'Deleting a VM or Docker disk permanently wipes its containers, volumes, or virtual OS. Ask AI to inspect which disks are active before removing.',
        recommendedMode: 'ask_ai',
        paths: hugeVhdx.map((f) => ({
          path: f.Path || f.path,
          sizeBytes: Number(f.SizeBytes ?? f.sizeBytes ?? 0),
          note: `Virtual disk (modified ${(f.Modified || f.modified || 'unknown').slice(0, 10)})`,
        })),
      });
      hugeVhdx.forEach((f) => claim(f.Path || f.path));
    }
  }

  if (isSystemDrive) {
    // 2b. AI Coding Agent Histories (generic public CLI tools)
    const agentEntries = [
      { p: `${userProfile}\\.codex\\sessions`, note: 'Codex CLI session transcripts' },
      { p: `${userProfile}\\.gemini\\antigravity-cli\\brain`, note: 'Antigravity CLI saved artifacts & workspaces' },
      { p: `${userProfile}\\.gemini\\antigravity-cli\\conversations`, note: 'Antigravity CLI conversation databases' },
      { p: `${userProfile}\\.claude\\projects`, note: 'Claude Code session logs' },
    ];
    const foundAgent = [];
    for (const a of agentEntries) {
      const d = findDir(dirMap, a.p);
      if (d && d.sizeBytes >= 250 * MB && !isClaimed(d.path)) {
        foundAgent.push({ path: d.path, sizeBytes: d.sizeBytes, note: a.note });
        claim(d.path);
      }
    }
    const agentTotal = foundAgent.reduce((s, x) => s + x.sizeBytes, 0);
    if (agentTotal >= 1 * GB) {
      items.push({
        id: 'review-ai-agent-history',
        tier: 'review',
        category: 'Agent histories',
        title: 'AI coding agent chat histories & session logs',
        sizeBytes: agentTotal,
        whatItIs: 'Saved transcripts, logs, and artifacts from past local AI coding agent sessions.',
        ifDeleted:
          'You lose old chat history you might want to revisit, while the AI tools themselves continue working normally. Ask AI to prune only older sessions.',
        recommendedMode: 'ask_ai',
        targetDrive: bestMoveDrive?.letter || null,
        paths: foundAgent,
      });
    }

    // 2c. Dynamically detect local AI model hubs (.ollama, .lmstudio, or AppData folders holding large .gguf/.onnx/.safetensors)
    const modelExts = new Set(['.gguf', '.onnx', '.safetensors', '.ckpt', '.pt', '.pth']);
    const modelRootSet = new Set();
    const localNorm = norm(localAppData);
    const profileNorm = norm(userProfile);

    for (const f of scan.largeFiles || []) {
      const ext = (f.Ext || f.ext || '').toLowerCase();
      const fPath = f.Path || f.path || '';
      const fNorm = norm(fPath);
      if (!modelExts.has(ext) && !/model.*\.bin$/i.test(fPath)) continue;
      if (fNorm.startsWith(localNorm + '\\')) {
        const seg = fPath.slice(localAppData.length + 1).split('\\')[0];
        if (seg) modelRootSet.add(`${localAppData}\\${seg}`);
      } else if (fNorm.startsWith(profileNorm + '\\')) {
        const seg = fPath.slice(userProfile.length + 1).split('\\')[0];
        if (seg && seg.toLowerCase() !== 'appdata') modelRootSet.add(`${userProfile}\\${seg}`);
      }
    }
    for (const stdModelDir of [`${userProfile}\\.ollama`, `${userProfile}\\.lmstudio`]) {
      if (findDir(dirMap, stdModelDir)) modelRootSet.add(stdModelDir);
    }

    for (const mRoot of modelRootSet) {
      const d = findDir(dirMap, mRoot);
      if (!d || d.sizeBytes < 2 * GB || isClaimed(d.path)) continue;
      const isAppData = norm(d.path).startsWith(localNorm + '\\');
      claim(d.path);
      items.push({
        id: `review-ai-models-${norm(d.name).replace(/[^a-z0-9]/g, '-')}`,
        tier: 'review',
        category: 'AI models & tools',
        title: `${d.name} (local AI models & data)`,
        sizeBytes: d.sizeBytes,
        whatItIs: `Folder containing large local AI model weights and application data (${d.fileCount.toLocaleString()} files).`,
        ifDeleted: moveLabel
          ? `Deleting means re-downloading these models to run them offline. Better option: move ${d.name} to ${moveLabel}${isAppData ? ' with a folder link so the app keeps working' : ''}.`
          : 'Deleting frees significant space, but you will need to re-download the models to use them offline again.',
        recommendedMode: bestMoveDrive ? (isAppData ? 'move_with_junction' : 'move') : 'ask_ai',
        targetDrive: bestMoveDrive?.letter || null,
        paths: [{ path: d.path, sizeBytes: d.sizeBytes, note: `Last modified ${d.modified || 'unknown'}` }],
      });
    }

    // 2d. Windows Hibernation File
    const hiber = (scan.rootFiles || []).find((f) => f.name.toLowerCase() === 'hiberfil.sys');
    if (hiber && hiber.sizeBytes >= 1 * GB) {
      items.push({
        id: 'review-hiberfil',
        tier: 'review',
        category: 'System & drivers',
        title: 'Windows Hibernation file (hiberfil.sys)',
        sizeBytes: hiber.sizeBytes,
        whatItIs: 'Reserved disk file Windows uses for Hibernate power mode and Fast Startup.',
        ifDeleted:
          'Turning off hibernation (via Windows powercfg) immediately frees this space. Sleep mode still works normally; full cold boot takes ~2-5 seconds longer.',
        recommendedMode: 'command',
        commandId: 'disable_hibernation',
        paths: [{ path: hiber.path, sizeBytes: hiber.sizeBytes, note: 'Managed via powercfg -h off (requires Admin prompt)' }],
      });
    }

    // 2e. Dynamically surface large AppData\Local & AppData\Roaming app folders (>= 1 GB, unclaimed)
    const skipAppDataNames = new Set([
      'microsoft',
      'packages',
      'google',
      'programs',
      'temp',
      'docker',
      'npm',
      'npm-cache',
      'pnpm',
      'pip',
      'yarn',
    ]);
    const roamingNorm = norm(roamingAppData);
    const largeAppFolders = [];
    for (const d of dirMap.values()) {
      const parentNorm = norm(d.parent);
      if (parentNorm !== localNorm && parentNorm !== roamingNorm) continue;
      if (skipAppDataNames.has(d.name.toLowerCase())) continue;
      if (d.sizeBytes < 1 * GB || isClaimed(d.path)) continue;
      largeAppFolders.push(d);
    }
    largeAppFolders.sort((a, b) => b.sizeBytes - a.sizeBytes);

    // Promote very large (>= 6 GB) app data folders individually, group medium (1-6 GB) ones together
    const groupedAppFolders = [];
    for (const d of largeAppFolders.slice(0, 14)) {
      if (d.sizeBytes >= 6 * GB) {
        claim(d.path);
        items.push({
          id: `review-appdata-${norm(d.name).replace(/[^a-z0-9]/g, '-')}`,
          tier: 'review',
          category: 'AI models & tools',
          title: `${d.name} app data`,
          sizeBytes: d.sizeBytes,
          whatItIs: `Large application data folder in AppData (${d.fileCount.toLocaleString()} files, last modified ${d.modified || 'unknown'}).`,
          ifDeleted: moveLabel
            ? `Deleting clears local app data, caches, or databases for ${d.name}. Ask AI to inspect what is inside, or move it to ${moveLabel} with a folder link.`
            : `Deleting clears local app data for ${d.name}. Ask AI to inspect what is inside before deleting.`,
          recommendedMode: bestMoveDrive ? 'move_with_junction' : 'ask_ai',
          targetDrive: bestMoveDrive?.letter || null,
          paths: [{ path: d.path, sizeBytes: d.sizeBytes, note: `Last modified ${d.modified || 'unknown'}` }],
        });
      } else {
        claim(d.path);
        groupedAppFolders.push({
          path: d.path,
          sizeBytes: d.sizeBytes,
          note: `${d.name} app data (modified ${d.modified || 'unknown'})`,
        });
      }
    }
    if (groupedAppFolders.length > 0) {
      const groupTotal = groupedAppFolders.reduce((s, x) => s + x.sizeBytes, 0);
      items.push({
        id: 'review-large-appdata-group',
        tier: 'review',
        category: 'AI models & tools',
        title: `Large local app data folders (${groupedAppFolders.length} apps)`,
        sizeBytes: groupTotal,
        whatItIs: 'Local caches, downloaded components, and saved workspaces stored in AppData by installed apps.',
        ifDeleted:
          'Safe to remove folders for apps you no longer use. Click @ Ref on any individual subfolder to ask AI before deleting.',
        recommendedMode: 'ask_ai',
        paths: groupedAppFolders,
      });
    }

    // 2f. Dynamically surface large user folders (Downloads, Videos, Backups, Projects >= 1 GB)
    const skipProfileNames = new Set([
      'appdata',
      'onedrive',
      '.vscode',
      '.rustup',
      '.cargo',
      '.cache',
      '.codex',
      '.gemini',
      '.claude',
      'application data',
      'local settings',
    ]);
    const userFolders = [];
    for (const d of dirMap.values()) {
      if (norm(d.parent) !== profileNorm) continue;
      if (skipProfileNames.has(d.name.toLowerCase())) continue;
      if (d.sizeBytes < 1 * GB || isClaimed(d.path)) continue;
      userFolders.push(d);
    }
    userFolders.sort((a, b) => b.sizeBytes - a.sizeBytes);

    if (userFolders.length > 0) {
      const backupFolders = userFolders.filter((d) => /backup|recovery|archive|production/i.test(d.name));
      const regularFolders = userFolders.filter((d) => !backupFolders.includes(d));

      if (backupFolders.length > 0) {
        const bTotal = backupFolders.reduce((s, x) => s + x.sizeBytes, 0);
        backupFolders.forEach((d) => claim(d.path));
        items.push({
          id: 'review-user-backups',
          tier: 'review',
          category: 'Backups & archives',
          title:
            backupFolders.length === 1
              ? `Local backups (${backupFolders[0].name})`
              : `Local backup & archive folders (${backupFolders.length})`,
          sizeBytes: bTotal,
          whatItIs: 'Local backup archives or recovery snapshots stored on your C: drive.',
          ifDeleted: moveLabel
            ? `Do not wipe blindly. Move these backups to ${moveLabel} so you keep your safety net without filling C:.`
            : 'Deleting removes local fallback copies unless they are backed up elsewhere.',
          recommendedMode: bestMoveDrive ? 'move' : 'ask_ai',
          targetDrive: bestMoveDrive?.letter || null,
          paths: backupFolders.map((d) => ({
            path: d.path,
            sizeBytes: d.sizeBytes,
            note: `Backup folder (modified ${d.modified || 'unknown'})`,
          })),
        });
      }

      if (regularFolders.length > 0) {
        const topRegular = regularFolders.slice(0, 8);
        const rTotal = topRegular.reduce((s, x) => s + x.sizeBytes, 0);
        topRegular.forEach((d) => claim(d.path));
        items.push({
          id: 'review-user-projects-media',
          tier: 'review',
          category: 'Projects & media',
          title: `Large user folders, Downloads & Videos (${topRegular.length})`,
          sizeBytes: rTotal,
          whatItIs: 'Your largest top-level user folders (projects, Downloads, Videos, Documents, or local media).',
          ifDeleted: moveLabel
            ? `Permanently removes local files unless backed up. Consider moving finished projects or videos to ${moveLabel}.`
            : 'Permanently removes local files unless backed up elsewhere.',
          recommendedMode: bestMoveDrive ? 'move' : 'ask_ai',
          targetDrive: bestMoveDrive?.letter || null,
          paths: topRegular.map((d) => ({
            path: d.path,
            sizeBytes: d.sizeBytes,
            note: `${d.fileCount.toLocaleString()} files (modified ${d.modified || 'unknown'})`,
          })),
        });
      }
    }

    // 2g. Unaccounted protected system space (System Volume Information / WindowsApps)
    const winSxS = findDir(dirMap, 'C:\\Windows\\WinSxS');
    const estimatedHardlinkOvercount =
      (scan.edgeHardlinkedBytes || 0) + (winSxS ? Math.round(winSxS.sizeBytes * 0.5) : 0);
    const actualScannedApprox = Math.max(0, (scan.scannedBytes || 0) - estimatedHardlinkOvercount);
    const unaccountedBytes = Math.max(0, (scan.usedBytes || 0) - actualScannedApprox);

    if (unaccountedBytes >= 5 * GB) {
      items.push({
        id: 'review-protected-windows-area',
        tier: 'review',
        category: 'System & drivers',
        title: 'Windows Restore Points & Microsoft Store apps (Admin area)',
        sizeBytes: unaccountedBytes,
        whatItIs:
          'Space used in Windows-protected folders (System Volume Information for Restore Points, plus Microsoft Store / Xbox apps) that require Administrator access to view.',
        ifDeleted:
          'Trimming old System Restore points or uninstalling unused Store apps via Windows Storage Settings is safe and only removes older rewind snapshots.',
        recommendedMode: 'command',
        commandId: 'open_storage_settings',
        paths: [
          {
            path: 'C:\\System Volume Information',
            sizeBytes: unaccountedBytes,
            note: 'Check via Windows Storage Settings or elevated vssadmin',
          },
        ],
      });
    }
  } else {
    // Non-system drives (D:, E:, etc.): Surface top unclaimed folders >= 1 GB
    const topDepth1 = dirs
      .filter((d) => (d.Depth ?? d.depth) === 1 && Number(d.SizeBytes ?? d.sizeBytes) >= 1 * GB && !isClaimed(d.Path || d.path))
      .slice(0, 8);
    for (const d of topDepth1) {
      const p = d.Path || d.path;
      const sz = Number(d.SizeBytes ?? d.sizeBytes);
      items.push({
        id: `review-dir-${norm(p).replace(/[^a-z0-9]/g, '-')}`,
        tier: 'review',
        category: 'Projects & media',
        title: d.Name || d.name,
        sizeBytes: sz,
        whatItIs: `Top-level folder on ${scan.driveLetter}: containing ${Number(d.FileCount ?? d.fileCount).toLocaleString()} files.`,
        ifDeleted: 'Contains your own stored files or apps. Click @ Ref to ask AI or inspect contents before deleting.',
        recommendedMode: 'ask_ai',
        paths: [{ path: p, sizeBytes: sz, note: `Last modified ${d.Modified || d.modified || 'unknown'}` }],
      });
    }
  }

  // --- 3. PROTECTED (DO NOT TOUCH) ---
  if (isSystemDrive) {
    const pagefile = (scan.rootFiles || []).find((f) => f.name.toLowerCase() === 'pagefile.sys');
    if (pagefile) {
      items.push({
        id: 'protected-pagefile',
        tier: 'protected',
        category: 'System & drivers',
        title: 'Windows Virtual Memory (pagefile.sys)',
        sizeBytes: pagefile.sizeBytes,
        whatItIs: 'Overflow memory Windows automatically manages alongside your physical RAM.',
        ifDeleted: 'Do not remove. Disabling it can cause games, browsers, and dev tools to crash when RAM spikes.',
        recommendedMode: 'keep',
        paths: [{ path: pagefile.path, sizeBytes: pagefile.sizeBytes, note: 'Managed by Windows' }],
      });
    }

    const winDir = findDir(dirMap, 'C:\\Windows');
    if (winDir) {
      items.push({
        id: 'protected-windows',
        tier: 'protected',
        category: 'System & drivers',
        title: 'Windows Operating System (C:\\Windows)',
        sizeBytes: winDir.sizeBytes,
        whatItIs: 'Core Windows OS files, system libraries, and component store (WinSxS).',
        ifDeleted: 'Do not delete manually; it will break Windows. Only clean via official Windows Disk Cleanup or DISM.',
        recommendedMode: 'keep',
        paths: [{ path: winDir.path, sizeBytes: winDir.sizeBytes, note: 'Core OS (includes hardlinked WinSxS)' }],
      });
    }

    const pf = findDir(dirMap, 'C:\\Program Files');
    const pf86 = findDir(dirMap, 'C:\\Program Files (x86)');
    const progBytes = Math.max(
      0,
      (pf?.sizeBytes || 0) + (pf86?.sizeBytes || 0) - (scan.edgeHardlinkedBytes || 0)
    );
    if (progBytes > 0) {
      items.push({
        id: 'protected-programs',
        tier: 'protected',
        category: 'System & drivers',
        title: 'Installed Desktop Applications (Program Files)',
        sizeBytes: progBytes,
        whatItIs: 'Installed software binaries in Program Files and Program Files (x86), adjusted for Edge hardlinks.',
        ifDeleted: 'Never delete these folders manually. Uninstall unwanted programs cleanly from Windows Settings -> Installed apps.',
        recommendedMode: 'keep',
        paths: [
          ...(pf ? [{ path: pf.path, sizeBytes: pf.sizeBytes, note: '64-bit programs' }] : []),
          ...(pf86
            ? [
                {
                  path: pf86.path,
                  sizeBytes: Math.max(0, pf86.sizeBytes - (scan.edgeHardlinkedBytes || 0)),
                  note: '32-bit programs (adjusted for Edge hardlinks)',
                },
              ]
            : []),
        ],
      });
    }
  }

  const sortDesc = (a, b) => b.sizeBytes - a.sizeBytes;
  const safe = items.filter((i) => i.tier === 'safe').sort(sortDesc);
  const review = items.filter((i) => i.tier === 'review').sort(sortDesc);
  const protectedItems = items.filter((i) => i.tier === 'protected').sort(sortDesc);

  const catTotals = new Map();
  for (const it of [...safe, ...review, ...protectedItems]) {
    catTotals.set(it.category, (catTotals.get(it.category) || 0) + it.sizeBytes);
  }
  const palette = {
    'AI models & tools': '#1D4ED8',
    'Agent histories': '#4F46E5',
    'Caches & temp': '#0F766E',
    'Build artifacts': '#0D9488',
    'Browser data': '#0284C7',
    'Backups & archives': '#D97706',
    'Projects & media': '#7C3AED',
    'System & drivers': '#64748B',
  };

  const segments = Array.from(catTotals.entries())
    .map(([label, bytes]) => ({
      label,
      bytes,
      color: palette[label] || '#64748B',
    }))
    .sort((a, b) => b.bytes - a.bytes);

  const categorizedTotal = segments.reduce((s, x) => s + x.bytes, 0);
  const otherUsedBytes = Math.max(0, (scan.usedBytes || 0) - categorizedTotal);
  if (otherUsedBytes >= 1 * GB) {
    segments.push({
      label: 'Other files',
      bytes: otherUsedBytes,
      color: '#94A3B8',
    });
  }

  return {
    summary: {
      safeReclaimableBytes: safe.reduce((s, x) => s + x.sizeBytes, 0),
      reviewBytes: review.reduce((s, x) => s + x.sizeBytes, 0),
      protectedBytes: protectedItems.reduce((s, x) => s + x.sizeBytes, 0),
      bestMoveDrive: bestMoveDrive
        ? { letter: bestMoveDrive.letter, freeBytes: bestMoveDrive.freeBytes, label: bestMoveDrive.label }
        : null,
    },
    segments,
    safe,
    review,
    protected: protectedItems,
  };
}
