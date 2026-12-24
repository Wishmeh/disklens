import type {
  ActionExecutionResult,
  ActivityEntry,
  AiProviderInfo,
  AnalysisData,
  AppSettings,
  BootstrapData,
  ChatImagePayload,
  DriveInfo,
  PathInspection,
  PathSearchHit,
  ProposedAction,
  ScanData,
  ScanStatus,
} from './types';
import { normPath } from './utils';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export function formatBytes(bytes: number | undefined | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 100 * GB ? 1 : 2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 100 * MB ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatPercent(part: number, total: number): number {
  if (!total || total <= 0) return 0;
  return Math.min(100, Math.round((part / total) * 1000) / 10);
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return 'Not scanned yet';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const mergedHeaders = init?.headers ? { ...headers, ...(init.headers as Record<string, string>) } : headers;
  const res = await fetch(url, {
    ...init,
    headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

const browseCache = new Map<string, PathInspection>();
const browseInflight = new Map<string, Promise<PathInspection>>();
const searchCache = new Map<string, PathSearchHit[]>();
const MAX_SEARCH_CACHE = 60;

function searchCacheKey(drive: string, q: string): string {
  return `${(drive || 'C').toUpperCase()}:${q.trim().toLowerCase()}`;
}

export function clearClientCaches(): void {
  browseCache.clear();
  browseInflight.clear();
  searchCache.clear();
}

export const api = {
  bootstrap: (drive = 'C') =>
    apiJson<BootstrapData>(`/api/bootstrap?drive=${encodeURIComponent(drive)}`),

  listDrives: () => apiJson<{ drives: DriveInfo[] }>('/api/drives'),

  getScan: (drive: string) =>
    apiJson<{
      drive: string;
      status: ScanStatus;
      cached: boolean;
      scan: ScanData | null;
      analysis: AnalysisData | null;
      drives?: DriveInfo[] | null;
    }>(`/api/scan/${encodeURIComponent(drive)}`),

  startScan: (drive: string) =>
    apiJson<{ status: ScanStatus }>(`/api/scan/${encodeURIComponent(drive)}`, { method: 'POST' }),

  getScanStatus: (drive: string) =>
    apiJson<{ status: ScanStatus }>(`/api/scan/${encodeURIComponent(drive)}/status`),

  getCachedBrowse: (targetPath: string): PathInspection | undefined =>
    browseCache.get(normPath(targetPath)),

  browsePath: (targetPath: string, live = false): Promise<PathInspection> => {
    const key = normPath(targetPath);
    if (!live) {
      const hit = browseCache.get(key);
      if (hit) return Promise.resolve(hit);
      const pending = browseInflight.get(key);
      if (pending) return pending;
    }
    const req = apiJson<PathInspection>(
      `/api/browse?path=${encodeURIComponent(targetPath)}${live ? '&live=1' : ''}`
    )
      .then((res) => {
        browseCache.set(key, res);
        browseInflight.delete(key);
        return res;
      })
      .catch((err) => {
        browseInflight.delete(key);
        throw err;
      });
    if (!live) {
      browseInflight.set(key, req);
    }
    return req;
  },

  getCachedSearch: (drive: string, q: string): PathSearchHit[] | undefined =>
    searchCache.get(searchCacheKey(drive, q)),

  searchPaths: (drive: string, q: string, signal?: AbortSignal) => {
    const key = searchCacheKey(drive, q);
    const hit = searchCache.get(key);
    if (hit) {
      return Promise.resolve({ drive: drive.toUpperCase(), hits: hit });
    }
    return apiJson<{ drive: string; hits: PathSearchHit[] }>(
      `/api/search-paths?drive=${encodeURIComponent(drive)}&q=${encodeURIComponent(q)}`,
      signal ? { signal } : undefined
    ).then((res) => {
      if (searchCache.size >= MAX_SEARCH_CACHE) {
        const firstKey = searchCache.keys().next().value;
        if (firstKey !== undefined) searchCache.delete(firstKey);
      }
      searchCache.set(key, res.hits || []);
      return res;
    });
  },

  inspectPath: (targetPath: string) =>
    apiJson<PathInspection>(`/api/inspect?path=${encodeURIComponent(targetPath)}`),

  openExplorer: (targetPath: string) =>
    apiJson<{ ok: boolean }>('/api/open-explorer', {
      method: 'POST',
      body: JSON.stringify({ path: targetPath }),
    }),

  getProviders: (refresh = false) =>
    apiJson<{ providers: AiProviderInfo[]; activeProvider: string; settings: AppSettings }>(
      `/api/ai/providers${refresh ? '?refresh=1' : ''}`
    ),

  saveSettings: (payload: Record<string, unknown>) =>
    apiJson<{ settings: AppSettings }>('/api/settings', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  chatAi: (payload: {
    providerId: string;
    model?: string;
    messages: { role: 'user' | 'assistant'; content: string; images?: ChatImagePayload[] }[];
    driveLetter: string;
    focusPath?: string | null;
    focusPaths?: string[];
  }) =>
    apiJson<{ reply: string; actions: ProposedAction[]; provider: string; model: string }>('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyActions: (actions: Record<string, unknown>[]) =>
    apiJson<{ actions: ProposedAction[] }>('/api/actions/verify', {
      method: 'POST',
      body: JSON.stringify({ actions }),
    }),

  executeAction: (action: ProposedAction) =>
    apiJson<{ result: ActionExecutionResult; drives: DriveInfo[] }>('/api/actions/execute', {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  getActivity: () => apiJson<{ log: ActivityEntry[] }>('/api/activity'),
};
