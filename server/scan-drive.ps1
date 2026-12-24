param(
    [Parameter(Mandatory = $true)]
    [string]$DriveLetter,
    [Parameter(Mandatory = $true)]
    [string]$OutFile
)

$ErrorActionPreference = 'SilentlyContinue'
$drv = $DriveLetter.TrimEnd(':', '\').ToUpper()
$rootPath = "$drv`:\"

if (-not (Test-Path -LiteralPath $rootPath)) {
    Write-Error "Drive $rootPath does not exist"
    exit 1
}

Write-Output "PROGRESS:5:Reading volume information for $rootPath"

$vol = Get-Volume -DriveLetter $drv
$totalBytes = [int64]$vol.Size
$freeBytes = [int64]$vol.SizeRemaining
$usedBytes = $totalBytes - $freeBytes
$label = if ($vol.FileSystemLabel) { $vol.FileSystemLabel } else { "Local Disk" }
$fs = if ($vol.FileSystem) { $vol.FileSystem } else { "NTFS" }

$recycleBytes = 0L
$recycleCount = 0
if ($drv -eq 'C') {
    try {
        $shell = New-Object -ComObject Shell.Application
        $rb = $shell.NameSpace(0x0a)
        foreach ($item in $rb.Items()) {
            $recycleCount++
            $recycleBytes += [int64]$item.Size
        }
    } catch {}
}

$rootFiles = @()
foreach ($rf in (Get-ChildItem -LiteralPath $rootPath -Force -File)) {
    if ($rf.Length -ge 1MB) {
        $rootFiles += [PSCustomObject]@{
            name = $rf.Name
            path = $rf.FullName
            parent = $rootPath
            sizeBytes = [int64]$rf.Length
            modified = $rf.LastWriteTime.ToString('yyyy-MM-dd')
        }
    }
}

Write-Output "PROGRESS:12:Scanning folders and files on $rootPath"

$code = @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

public class DiskLensScannerV2
{
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
    private const uint FILE_ATTRIBUTE_SPARSE_FILE = 0x200;
    private const uint FILE_ATTRIBUTE_OFFLINE = 0x1000;
    private const uint FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x00400000;
    private const uint CLOUD_PLACEHOLDER_FLAGS = FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WIN32_FIND_DATAW
    {
        public uint dwFileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string cAlternateFileName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindFirstFileExW(
        string lpFileName, int fInfoLevelId, out WIN32_FIND_DATAW lpFindFileData,
        int fSearchOp, IntPtr lpSearchFilter, int dwAdditionalFlags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATAW lpFindFileData);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FindClose(IntPtr hFindFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetCompressedFileSizeW(string lpFileName, out uint lpFileSizeHigh);

    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    public class DirEntry
    {
        public string Path;
        public string Name;
        public string Parent;
        public int Depth;
        public long SizeBytes;
        public long FileCount;
        public string Modified;
    }

    public class FileEntry
    {
        public string Path;
        public string Name;
        public string Parent;
        public long SizeBytes;
        public string Modified;
        public string Ext;
    }

    public class ScanOutput
    {
        public long ScannedBytes;
        public long TotalFiles;
        public long InaccessibleDirs;
        public long CloudSkippedBytes;
        public List<DirEntry> Directories = new List<DirEntry>();
        public List<FileEntry> LargeFiles = new List<FileEntry>();
        public List<FileEntry> NotableFiles = new List<FileEntry>();
        public List<DirEntry> BuildDirs = new List<DirEntry>();
    }

    private static string LongPath(string path)
    {
        return path.StartsWith(@"\\?\") ? path : @"\\?\" + path;
    }

    private static string FileTimeToIso(System.Runtime.InteropServices.ComTypes.FILETIME ft)
    {
        try
        {
            long hFT = (((long)ft.dwHighDateTime) << 32) | (uint)ft.dwLowDateTime;
            if (hFT <= 0) return "";
            return DateTime.FromFileTimeUtc(hFT).ToString("yyyy-MM-dd");
        }
        catch { return ""; }
    }

    private static long GetSize(string fullPath, uint attrs, uint high, uint low, ref long cloudSkipped)
    {
        long logical = ((long)high << 32) | low;
        if ((attrs & CLOUD_PLACEHOLDER_FLAGS) != 0)
        {
            Interlocked.Add(ref cloudSkipped, logical);
            return 0;
        }
        if ((attrs & FILE_ATTRIBUTE_SPARSE_FILE) != 0 && logical >= 10485760L)
        {
            uint cHigh;
            uint cLow = GetCompressedFileSizeW(LongPath(fullPath), out cHigh);
            if (cLow != 0xFFFFFFFF || Marshal.GetLastWin32Error() == 0)
            {
                return ((long)cHigh << 32) | cLow;
            }
        }
        return logical;
    }

    private static readonly HashSet<string> BuildFolderNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".next", "target", ".tmp", "node_modules", ".venv", "__pycache__", "dist", "build", ".nuxt", ".turbo"
    };

    public static ScanOutput Scan(string rootPath, int maxRecordDepth, long minDirBytes, long largeFileThreshold, long notableFileThreshold)
    {
        var dirs = new ConcurrentBag<DirEntry>();
        var largeFiles = new ConcurrentBag<FileEntry>();
        var notableFiles = new ConcurrentBag<FileEntry>();
        var buildDirs = new ConcurrentBag<DirEntry>();
        long inaccessible = 0;
        long totalFiles = 0;
        long cloudSkipped = 0;
        long lastReported = 0;

        Func<string, string, int, string, Tuple<long, long>> walk = null;
        walk = (dir, parent, depth, modDate) =>
        {
            long sum = 0;
            long fCount = 0;
            var subDirs = new List<Tuple<string, string, string>>();
            WIN32_FIND_DATAW data;
            string pattern = LongPath(dir.EndsWith(@"\") ? dir + "*" : dir + @"\*");
            IntPtr handle = FindFirstFileExW(pattern, 1, out data, 0, IntPtr.Zero, 2);
            if (handle == INVALID_HANDLE_VALUE)
            {
                Interlocked.Increment(ref inaccessible);
                return Tuple.Create(0L, 0L);
            }
            try
            {
                do
                {
                    string name = data.cFileName;
                    if (name == "." || name == "..") continue;
                    string full = dir.EndsWith(@"\") ? dir + name : dir + @"\" + name;
                    if ((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
                    {
                        if ((data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0)
                        {
                            subDirs.Add(Tuple.Create(full, name, FileTimeToIso(data.ftLastWriteTime)));
                        }
                    }
                    else
                    {
                        long sz = GetSize(full, data.dwFileAttributes, data.nFileSizeHigh, data.nFileSizeLow, ref cloudSkipped);
                        sum += sz;
                        fCount++;
                        long curTotal = Interlocked.Increment(ref totalFiles);
                        if (curTotal - Interlocked.Read(ref lastReported) >= 120000)
                        {
                            Interlocked.Exchange(ref lastReported, curTotal);
                            Console.WriteLine("FILES:" + curTotal);
                        }
                        if (sz >= largeFileThreshold)
                        {
                            largeFiles.Add(new FileEntry
                            {
                                Path = full,
                                Name = name,
                                Parent = dir,
                                SizeBytes = sz,
                                Modified = FileTimeToIso(data.ftLastWriteTime),
                                Ext = Path.GetExtension(name).ToLowerInvariant()
                            });
                        }
                        else if (depth <= maxRecordDepth && sz >= notableFileThreshold)
                        {
                            notableFiles.Add(new FileEntry
                            {
                                Path = full,
                                Name = name,
                                Parent = dir,
                                SizeBytes = sz,
                                Modified = FileTimeToIso(data.ftLastWriteTime),
                                Ext = Path.GetExtension(name).ToLowerInvariant()
                            });
                        }
                    }
                } while (FindNextFileW(handle, out data));
            }
            finally { FindClose(handle); }

            if (depth <= 3 && subDirs.Count > 1)
            {
                long subBytes = 0;
                long subFiles = 0;
                Parallel.ForEach(subDirs, new ParallelOptions { MaxDegreeOfParallelism = 16 }, sub =>
                {
                    var r = walk(sub.Item1, dir, depth + 1, sub.Item3);
                    Interlocked.Add(ref subBytes, r.Item1);
                    Interlocked.Add(ref subFiles, r.Item2);
                });
                sum += subBytes;
                fCount += subFiles;
            }
            else
            {
                foreach (var sub in subDirs)
                {
                    var r = walk(sub.Item1, dir, depth + 1, sub.Item3);
                    sum += r.Item1;
                    fCount += r.Item2;
                }
            }

            string dName = depth == 0 ? dir : Path.GetFileName(dir);
            if (depth > 0 && depth <= maxRecordDepth && (sum >= minDirBytes || depth <= 2))
            {
                dirs.Add(new DirEntry
                {
                    Path = dir,
                    Name = dName,
                    Parent = parent,
                    Depth = depth,
                    SizeBytes = sum,
                    FileCount = fCount,
                    Modified = modDate
                });
            }

            if (depth >= 2 && depth <= 7 && sum >= 300L * 1024 * 1024 && BuildFolderNames.Contains(dName))
            {
                if (!dir.Contains(@"\node_modules\", StringComparison.OrdinalIgnoreCase) &&
                    !dir.Contains(@"\AppData\", StringComparison.OrdinalIgnoreCase) &&
                    !dir.StartsWith(@"C:\Windows", StringComparison.OrdinalIgnoreCase) &&
                    !dir.StartsWith(@"C:\Program Files", StringComparison.OrdinalIgnoreCase))
                {
                    buildDirs.Add(new DirEntry
                    {
                        Path = dir,
                        Name = dName,
                        Parent = parent,
                        Depth = depth,
                        SizeBytes = sum,
                        FileCount = fCount,
                        Modified = modDate
                    });
                }
            }

            return Tuple.Create(sum, fCount);
        };

        var rootRes = walk(rootPath, "", 0, "");
        var output = new ScanOutput();
        output.ScannedBytes = rootRes.Item1;
        output.TotalFiles = totalFiles;
        output.InaccessibleDirs = inaccessible;
        output.CloudSkippedBytes = cloudSkipped;
        output.Directories = dirs.OrderByDescending(d => d.SizeBytes).Take(3200).ToList();
        output.LargeFiles = largeFiles.OrderByDescending(f => f.SizeBytes).Take(120).ToList();
        output.NotableFiles = notableFiles.OrderByDescending(f => f.SizeBytes).Take(600).ToList();
        output.BuildDirs = buildDirs.OrderByDescending(d => d.SizeBytes).Take(40).ToList();
        return output;
    }
}
"@

Add-Type -TypeDefinition $code -Language CSharp
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$res = [DiskLensScannerV2]::Scan($rootPath, 6, 10MB, 100MB, 15MB)
$sw.Stop()

Write-Output "PROGRESS:90:Checking hardlinks and system details"

$edgeHardlinkedBytes = 0L
if ($drv -eq 'C') {
    $sampleEdge = Get-ChildItem 'C:\Program Files (x86)\Microsoft\Edge\Application' -Recurse -Filter 'msedge.dll' | Select-Object -First 1
    if ($sampleEdge) {
        $links = @(fsutil hardlink list $sampleEdge.FullName 2>$null)
        if ($links.Count -ge 2) {
            $ec = ($res.Directories | Where-Object { $_.Path -ieq 'C:\Program Files (x86)\Microsoft\EdgeCore' } | Select-Object -First 1)
            $ew = ($res.Directories | Where-Object { $_.Path -ieq 'C:\Program Files (x86)\Microsoft\EdgeWebView' } | Select-Object -First 1)
            if ($ec) { $edgeHardlinkedBytes += $ec.SizeBytes }
            if ($ew) { $edgeHardlinkedBytes += $ew.SizeBytes }
        }
    }
}

$oldAmdDriversBytes = 0L
$oldAmdDriverCount = 0
if ($drv -eq 'C' -and (Test-Path 'C:\Windows\System32\DriverStore\FileRepository')) {
    $groups = Get-ChildItem 'C:\Windows\System32\DriverStore\FileRepository' -Directory |
        Where-Object { $_.Name -match '^(amdocl|amdvlk|amdogl)\.inf' } |
        Group-Object { ($_.Name -split '\.inf')[0].ToLower() }
    foreach ($g in $groups) {
        $ordered = $g.Group | Sort-Object LastWriteTime -Descending
        if ($ordered.Count -gt 1) {
            foreach ($old in ($ordered | Select-Object -Skip 1)) {
                $oldAmdDriverCount++
                $oldAmdDriversBytes += (Get-ChildItem $old.FullName -Recurse -File -Force | Measure-Object Length -Sum).Sum
            }
        }
    }
}

$chromeBreakdown = $null
if ($drv -eq 'C') {
    $chromeDef = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\Default'
    if (Test-Path $chromeDef) {
        $swCache = 0L; $codeCache = 0L; $httpCache = 0L; $idbTotal = 0L
        $idbSites = @()
        foreach ($pair in @(
            @('Service Worker\CacheStorage', 'sw'),
            @('Code Cache', 'code'),
            @('Cache', 'http')
        )) {
            $p = Join-Path $chromeDef $pair[0]
            if (Test-Path $p) {
                $s = (Get-ChildItem $p -Recurse -File -Force | Measure-Object Length -Sum).Sum
                if ($pair[1] -eq 'sw') { $swCache = [int64]$s }
                elseif ($pair[1] -eq 'code') { $codeCache = [int64]$s }
                else { $httpCache = [int64]$s }
            }
        }
        $idbDir = Join-Path $chromeDef 'IndexedDB'
        if (Test-Path $idbDir) {
            foreach ($d in (Get-ChildItem $idbDir -Directory)) {
                $s = [int64](Get-ChildItem $d.FullName -Recurse -File -Force | Measure-Object Length -Sum).Sum
                $idbTotal += $s
                if ($s -ge 100MB) {
                    $idbSites += [PSCustomObject]@{ origin = $d.Name; sizeBytes = $s; path = $d.FullName }
                }
            }
        }
        $chromeBreakdown = [PSCustomObject]@{
            basePath = $chromeDef
            cacheStorageBytes = $swCache
            codeCacheBytes = $codeCache
            httpCacheBytes = $httpCache
            indexedDbBytes = $idbTotal
            topIndexedDb = ($idbSites | Sort-Object sizeBytes -Descending | Select-Object -First 8)
        }
    }
}

$payload = [PSCustomObject]@{
    driveLetter = $drv
    rootPath = $rootPath
    label = $label
    fileSystem = $fs
    scannedAt = (Get-Date).ToUniversalTime().ToString('o')
    elapsedSeconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    totalBytes = $totalBytes
    usedBytes = $usedBytes
    freeBytes = $freeBytes
    scannedBytes = [int64]$res.ScannedBytes
    totalFiles = [int64]$res.TotalFiles
    inaccessibleDirs = [int64]$res.InaccessibleDirs
    cloudSkippedBytes = [int64]$res.CloudSkippedBytes
    edgeHardlinkedBytes = [int64]$edgeHardlinkedBytes
    oldAmdDriversBytes = [int64]$oldAmdDriversBytes
    oldAmdDriverCount = $oldAmdDriverCount
    recycleBinBytes = [int64]$recycleBytes
    recycleBinCount = $recycleCount
    userProfile = $env:USERPROFILE
    localAppData = $env:LOCALAPPDATA
    roamingAppData = $env:APPDATA
    rootFiles = $rootFiles
    chromeBreakdown = $chromeBreakdown
    directories = $res.Directories
    largeFiles = $res.LargeFiles
    notableFiles = $res.NotableFiles
    buildDirs = $res.BuildDirs
}

$outDir = Split-Path -Parent $OutFile
if ($outDir -and -not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
$payload | ConvertTo-Json -Depth 6 -Compress | Set-Content -LiteralPath $OutFile -Encoding UTF8
Write-Output "PROGRESS:100:Scan complete"
