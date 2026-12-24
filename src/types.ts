export interface DriveInfo {
  letter: string;
  label: string;
  fileSystem: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  hasCache: boolean;
  cachedAt: string | null;
  scanning: boolean;
}

export interface ScanStatus {
  driveLetter: string;
  status: 'idle' | 'running' | 'done' | 'error';
  progress: number;
  filesScanned: number;
  message: string;
  error?: string | null;
}

export interface DirEntry {
  Path?: string;
  path?: string;
  Name?: string;
  name?: string;
  Parent?: string;
  parent?: string;
  Depth?: number;
  depth?: number;
  SizeBytes?: number;
  sizeBytes?: number;
  FileCount?: number;
  fileCount?: number;
  Modified?: string;
  modified?: string;
}

export interface LargeFileEntry {
  Path?: string;
  path?: string;
  Name?: string;
  name?: string;
  SizeBytes?: number;
  sizeBytes?: number;
  Modified?: string;
  modified?: string;
  Ext?: string;
  ext?: string;
}

export interface RootFileEntry {
  name: string;
  path: string;
  parent?: string;
  sizeBytes: number;
  modified?: string;
}

export interface ScanData {
  driveLetter: string;
  rootPath: string;
  label: string;
  fileSystem: string;
  scannedAt: string;
  elapsedSeconds: number;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  scannedBytes?: number;
  totalFiles: number;
  inaccessibleDirs?: number;
  edgeHardlinkedBytes?: number;
  oldAmdDriversBytes?: number;
  oldAmdDriverCount?: number;
  recycleBinBytes?: number;
  recycleBinCount?: number;
  rootFiles?: RootFileEntry[];
  directories?: DirEntry[];
  largeFiles: LargeFileEntry[];
  notableFiles?: LargeFileEntry[];
}

export interface InsightPath {
  path: string;
  sizeBytes: number;
  note: string;
}

export interface InsightItem {
  id: string;
  tier: 'safe' | 'review' | 'protected';
  category: string;
  title: string;
  sizeBytes: number;
  whatItIs: string;
  ifDeleted: string;
  recommendedMode: 'recycle' | 'delete_permanent' | 'move' | 'move_with_junction' | 'command' | 'ask_ai' | 'keep';
  commandId?: string;
  targetDrive?: string | null;
  paths: InsightPath[];
}

export interface CategorySegment {
  label: string;
  bytes: number;
  color: string;
}

export interface AnalysisData {
  summary: {
    safeReclaimableBytes: number;
    reviewBytes: number;
    protectedBytes: number;
    bestMoveDrive: { letter: string; freeBytes: number; label: string } | null;
  };
  segments: CategorySegment[];
  safe: InsightItem[];
  review: InsightItem[];
  protected: InsightItem[];
}

export interface SubPreview {
  name: string;
  sizeBytes: number;
}

export interface InspectedChild {
  name: string;
  path: string;
  isDirectory: boolean;
  isReparsePoint?: boolean;
  sizeBytes: number;
  fileCount?: number;
  modified?: string;
  topSubs?: SubPreview[];
}

export interface PathInspection {
  exists: boolean;
  source?: 'cached' | 'live';
  path: string;
  name?: string;
  isDirectory?: boolean;
  sizeBytes?: number;
  fileCount?: number;
  modified?: string;
  children?: InspectedChild[];
}

export interface ChatRef {
  path: string;
  name: string;
  sizeBytes: number;
  isDirectory?: boolean;
  note?: string;
}

export interface ChatImage {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface ChatImagePayload {
  id: string;
  name?: string;
  mimeType?: string;
  dataUrl?: string;
}

export interface BootstrapData {
  drive: string;
  drives: DriveInfo[];
  status: ScanStatus;
  cached: boolean;
  scan: ScanData | null;
  analysis: AnalysisData | null;
  providers: AiProviderInfo[];
  activeProvider: string;
  settings: AppSettings;
}

export interface PathSearchHit {
  path: string;
  name: string;
  sizeBytes: number;
  isDirectory: boolean;
  modified?: string;
}

export interface AiProviderInfo {
  id: string;
  name: string;
  kind: 'api' | 'cli';
  available: boolean;
  detail: string;
  models: string[];
  defaultModel: string;
}

export interface AppSettings {
  selectedProvider: string;
  selectedModel: string;
  geminiBaseUrl: string;
  hasGeminiEnvKey: boolean;
  hasGeminiCustomKey: boolean;
  customBaseUrl: string;
  hasCustomApiKey: boolean;
  customModel: string;
}

export interface VerifiedActionPath {
  path: string;
  sizeBytes: number;
  exists: boolean;
  isDirectory?: boolean;
  blocked?: boolean;
  reason?: string;
}

export interface ProposedAction {
  id: string;
  type: 'recycle' | 'delete_permanent' | 'move' | 'move_with_junction' | 'command' | 'open_explorer';
  title: string;
  why: string;
  implications: string;
  risk: 'safe' | 'moderate' | 'caution';
  commandId?: string | null;
  destination?: string | null;
  paths: VerifiedActionPath[];
  verifiedSizeBytes: number;
  status: 'ready' | 'missing' | 'blocked';
  blockedReason?: string | null;
}

export interface ActionExecutionResult {
  ok: boolean;
  actionId?: string;
  title?: string;
  type?: string;
  freedBytes: number;
  details?: string[];
  warnings?: string[];
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  refs?: ChatRef[];
  images?: ChatImage[];
  subjectRefs?: ChatRef[];
  decisionState?: 'open' | 'kept';
  provider?: string;
  model?: string;
  actions?: ProposedAction[];
  error?: boolean;
}

export interface ActivityEntry {
  timestamp: string;
  ok: boolean;
  title: string;
  type: string;
  freedBytes: number;
  details?: string[];
  warnings?: string[];
  error?: string;
  paths?: string[];
  destination?: string | null;
}
