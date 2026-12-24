import {
  Archive,
  ArrowRight,
  AtSign,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  File,
  Folder,
  Globe,
  HardDrive,
  ImagePlus,
  Layers,
  Loader2,
  MessageSquare,
  MoveRight,
  RefreshCw,
  Search,
  Send,
  Settings,
  Shield,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, clearClientCaches, formatBytes, formatPercent, formatRelativeTime } from './api';
import { StorageOverviewVisual } from './components/StorageOverviewVisual';
import type {
  AiProviderInfo,
  AnalysisData,
  AppSettings,
  ChatImage,
  ChatImagePayload,
  ChatMessage,
  ChatRef,
  DriveInfo,
  InsightItem,
  PathInspection,
  PathSearchHit,
  ScanData,
  ScanStatus,
} from './types';
import { isProtectedPath } from './utils';

const ActionPlanCard = lazy(() => import('./components/ActionPlanCard'));
const SettingsDrawer = lazy(() => import('./components/SettingsDrawer'));
const TreemapView = lazy(() => import('./components/TreemapView'));

function renderInlineMarkdown(text: string) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    return <span key={idx}>{part}</span>;
  });
}

function SimpleMarkdown({ content }: { content: string }) {
  const blocks = content.split(/\n{2,}/);
  return (
    <div className="msg-markdown">
      {blocks.map((block, bIdx) => {
        const lines = block.split('\n').filter((l) => l.trim().length > 0);
        const isList =
          lines.length > 0 &&
          lines.every((l) => /^[-*•]\s+/.test(l.trim()) || /^\d+\.\s+/.test(l.trim()));
        if (isList) {
          return (
            <ul key={bIdx}>
              {lines.map((line, lIdx) => (
                <li key={lIdx}>{renderInlineMarkdown(line.trim().replace(/^([-*•]|\d+\.)\s+/, ''))}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={bIdx}>
            {lines.map((line, lIdx) => (
              <span key={lIdx}>
                {lIdx > 0 && <br />}
                {renderInlineMarkdown(line.replace(/^#{1,3}\s+/, ''))}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

function CategoryIcon({ category }: { category: string }) {
  const lower = category.toLowerCase();
  if (lower.includes('ai model')) return <Cpu size={16} />;
  if (lower.includes('agent')) return <MessageSquare size={16} />;
  if (lower.includes('browser')) return <Globe size={16} />;
  if (lower.includes('build')) return <Layers size={16} />;
  if (lower.includes('backup')) return <Archive size={16} />;
  if (lower.includes('system')) return <Shield size={16} />;
  if (lower.includes('cache')) return <Trash2 size={16} />;
  return <Folder size={16} />;
}

function shortVerdict(item: InsightItem, bestMoveLetter: string | null): { text: string; tone: 'safe' | 'review' | 'protected' } {
  if (item.tier === 'protected') {
    return { text: 'Protected · Required by Windows', tone: 'protected' };
  }
  if (item.tier === 'safe') {
    if (item.recommendedMode === 'command' && item.commandId === 'empty_recycle_bin') {
      return { text: 'Safe · Already deleted items', tone: 'safe' };
    }
    if (item.recommendedMode === 'command') {
      return { text: 'Safe · Clean via Windows Disk Cleanup', tone: 'safe' };
    }
    return { text: 'Safe · Rebuilds automatically, no personal data lost', tone: 'safe' };
  }
  if (item.recommendedMode === 'move_with_junction' && bestMoveLetter) {
    return { text: `Best: move to ${bestMoveLetter}: (keeps app working)`, tone: 'review' };
  }
  if (item.recommendedMode === 'move' && bestMoveLetter) {
    return { text: `Best: archive to ${bestMoveLetter}: drive`, tone: 'review' };
  }
  if (item.commandId === 'disable_hibernation') {
    return { text: 'Optional · Turns off Hibernate (Sleep still works)', tone: 'review' };
  }
  return { text: 'Review · Inspect or ask AI before removing', tone: 'review' };
}

async function readAndOptimizeImage(file: File): Promise<ChatImage> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read image'));
    reader.readAsDataURL(file);
  });

  // Compress images client-side to WebP (q=0.75, max 1280px, JPEG fallback) to slash upload bytes
  const finalDataUrl = await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1280;
      const needsResize = img.width > maxDim || img.height > maxDim;
      const scale = needsResize ? maxDim / Math.max(img.width, img.height) : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(rawDataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      let encoded = canvas.toDataURL('image/webp', 0.75);
      if (!encoded.startsWith('data:image/webp')) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        encoded = canvas.toDataURL('image/jpeg', 0.75);
      }
      if (!needsResize && encoded.length >= rawDataUrl.length) {
        resolve(rawDataUrl);
        return;
      }
      resolve(encoded);
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });

  const mimeMatch = finalDataUrl.match(/^data:([^;]+);base64,/);
  return {
    id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name || `screenshot-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.webp`,
    mimeType: mimeMatch?.[1] || file.type || 'image/webp',
    dataUrl: finalDataUrl,
  };
}

function findActiveMention(text: string, caret: number): { start: number; end: number; query: string } | null {
  const before = text.slice(0, caret);
  const atIdx = before.lastIndexOf('@');
  if (atIdx < 0) return null;
  if (atIdx > 0 && !/\s/.test(before[atIdx - 1])) return null;
  const query = before.slice(atIdx + 1);
  if (query.includes('\n')) return null;
  // Allow spaces in folder names / paths up to 3 spaces so "Program Files" or "C:\Program Files" works smoothly
  const spaceCount = (query.match(/\s/g) || []).length;
  if (spaceCount > 3) return null;
  return { start: atIdx, end: caret, query };
}

export default function App() {
  const [drives, setDrives] = useState<DriveInfo[]>([]);
  const [activeDrive, setActiveDrive] = useState<string>('C');
  const [scan, setScan] = useState<ScanData | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisData | null>(null);
  const [scanStatus, setScanStatus] = useState<ScanStatus | null>(null);
  const [loadingDrive, setLoadingDrive] = useState(true);

  // View controls
  const [viewMode, setViewMode] = useState<'simple' | 'map' | 'explorer'>('simple');
  const [tierTab, setTierTab] = useState<'safe' | 'review' | 'protected'>('safe');
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [expandedItems, setExpandedItems] = useState<Set<string>>(() => new Set());
  const [mobilePane, setMobilePane] = useState<'storage' | 'ai'>('storage');

  // Instant Folder & File Explorer state
  const [explorerSubTab, setExplorerSubTab] = useState<'folders' | 'files'>('folders');
  const [explorerPath, setExplorerPath] = useState<string>('C:\\');
  const [explorerData, setExplorerData] = useState<PathInspection | null>(null);
  const [explorerLoading, setExplorerLoading] = useState(false);
  const [explorerQuery, setExplorerQuery] = useState('');

  // AI providers & settings
  const [providers, setProviders] = useState<AiProviderInfo[]>([]);
  const [activeProvider, setActiveProvider] = useState<string>('gemini-api');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Chat + First-Class Reference Chips + Images + @ Location Autocomplete
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [attachedRefs, setAttachedRefs] = useState<ChatRef[]>([]);
  const [attachedImages, setAttachedImages] = useState<ChatImage[]>([]);
  const [composer, setComposer] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [dragOverChat, setDragOverChat] = useState(false);

  // @ mention autocomplete state
  const [mentionRange, setMentionRange] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionHits, setMentionHits] = useState<PathSearchHit[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pollTimerRef = useRef<number | null>(null);
  const autoScanStartedRef = useRef(false);
  const uploadedImageIdsRef = useRef<Set<string>>(new Set());

  const attachedRefPaths = useMemo(
    () => new Set(attachedRefs.map((r) => r.path.toLowerCase())),
    [attachedRefs]
  );

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((cur) => (cur === msg ? null : cur)), 3800);
  }, []);

  const refreshProviders = useCallback(async (force = false) => {
    try {
      const data = await api.getProviders(force);
      setProviders(data.providers);
      setActiveProvider(data.activeProvider);
      setSettings(data.settings);
      const activeObj = data.providers.find((p) => p.id === data.activeProvider);
      setSelectedModel(data.settings.selectedModel || activeObj?.defaultModel || '');
    } catch {
      // Ignore startup error
    }
  }, []);

  const loadDriveData = useCallback(async (letter: string) => {
    setLoadingDrive(true);
    try {
      const res = await api.getScan(letter);
      setScan(res.scan);
      setAnalysis(res.analysis);
      setScanStatus(res.status);
      if (res.drives) setDrives(res.drives);
      setCategoryFilter(null);
      return res;
    } finally {
      setLoadingDrive(false);
    }
  }, []);

  const triggerScan = useCallback(
    async (letter: string) => {
      try {
        const res = await api.startScan(letter);
        setScanStatus(res.status);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to start scan');
      }
    },
    [showToast]
  );

  // Single-request initial load via /api/bootstrap
  useEffect(() => {
    (async () => {
      setLoadingDrive(true);
      try {
        const boot = await api.bootstrap('C');
        setProviders(boot.providers || []);
        setActiveProvider(boot.activeProvider || 'gemini-api');
        setSettings(boot.settings || null);
        const activeObj = (boot.providers || []).find((p) => p.id === boot.activeProvider);
        setSelectedModel(boot.settings?.selectedModel || activeObj?.defaultModel || '');
        setDrives(boot.drives || []);
        const firstLetter =
          boot.drive || boot.drives?.find((d) => d.letter === 'C')?.letter || boot.drives?.[0]?.letter || 'C';
        setActiveDrive(firstLetter);
        setExplorerPath(`${firstLetter}:\\`);
        setScan(boot.scan);
        setAnalysis(boot.analysis);
        setScanStatus(boot.status);
        setCategoryFilter(null);
        if (!boot.cached && boot.status?.status !== 'running' && !autoScanStartedRef.current) {
          autoScanStartedRef.current = true;
          await triggerScan(firstLetter);
        }
      } catch {
        // Ignore startup error
      } finally {
        setLoadingDrive(false);
      }
    })();
  }, [triggerScan]);

  // Poll scan progress
  useEffect(() => {
    if (scanStatus?.status !== 'running') {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }
    const targetLetter = scanStatus.driveLetter;
    pollTimerRef.current = window.setInterval(async () => {
      try {
        const { status } = await api.getScanStatus(targetLetter);
        setScanStatus(status);
        if (status.status === 'done') {
          if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          clearClientCaches();
          await loadDriveData(targetLetter);
          showToast(`Finished scanning ${targetLetter}: drive`);
        } else if (status.status === 'error') {
          if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 900);

    return () => {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, [scanStatus?.status, scanStatus?.driveLetter, loadDriveData, showToast]);

  // Instant Folder & Files loader via client cache + /api/browse
  const fetchBrowse = useCallback(async (targetPath: string, live = false) => {
    if (!live) {
      const cached = api.getCachedBrowse(targetPath);
      if (cached) {
        setExplorerData(cached);
        setExplorerLoading(false);
        return;
      }
    }
    setExplorerLoading(true);
    try {
      const res = await api.browsePath(targetPath, live);
      setExplorerData(res);
    } catch {
      setExplorerData(null);
    } finally {
      setExplorerLoading(false);
    }
  }, []);

  useEffect(() => {
    if (viewMode !== 'explorer' || explorerSubTab !== 'folders') return;
    fetchBrowse(explorerPath, false);
  }, [viewMode, explorerSubTab, explorerPath, fetchBrowse]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, aiBusy]);

  // Live @ location search on the currently selected drive (debounced 150ms + cached)
  useEffect(() => {
    if (!mentionRange) {
      setMentionHits([]);
      setMentionLoading(false);
      return;
    }
    const cachedHits = api.getCachedSearch(activeDrive, mentionRange.query);
    if (cachedHits) {
      setMentionHits(cachedHits);
      setMentionIndex(0);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setMentionLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.searchPaths(activeDrive, mentionRange.query, controller.signal);
        if (!cancelled) {
          setMentionHits(res.hits || []);
          setMentionIndex(0);
        }
      } catch {
        if (!cancelled) setMentionHits([]);
      } finally {
        if (!cancelled) setMentionLoading(false);
      }
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [mentionRange, activeDrive]);

  const addImageFiles = useCallback(
    async (files: FileList | File[]) => {
      const imgs = Array.from(files).filter((f) => f.type.startsWith('image/'));
      if (imgs.length === 0) return;
      const remainingSlots = Math.max(0, 4 - attachedImages.length);
      if (remainingSlots === 0) {
        showToast('You can attach up to 4 images per message.');
        return;
      }
      const converted: ChatImage[] = [];
      for (const f of imgs.slice(0, remainingSlots)) {
        try {
          converted.push(await readAndOptimizeImage(f));
        } catch {
          // Skip unreadable image
        }
      }
      if (converted.length > 0) {
        setAttachedImages((prev) => [...prev, ...converted]);
        setMobilePane('ai');
        window.setTimeout(() => composerRef.current?.focus(), 40);
      }
    },
    [attachedImages.length, showToast]
  );

  const selectMentionHit = useCallback(
    (hit: PathSearchHit) => {
      if (mentionRange) {
        const before = composer.slice(0, mentionRange.start);
        const after = composer.slice(mentionRange.end).replace(/^\s*/, '');
        const nextText = `${before}${before && after ? ' ' : ''}${after}`;
        setComposer(nextText);
      }
      setMentionRange(null);
      setMentionHits([]);
      setAttachedRefs((prev) => {
        if (prev.some((r) => r.path.toLowerCase() === hit.path.toLowerCase())) return prev;
        return [
          ...prev.slice(-5),
          {
            path: hit.path,
            name: hit.name,
            sizeBytes: hit.sizeBytes,
            isDirectory: hit.isDirectory,
          },
        ];
      });
      window.setTimeout(() => composerRef.current?.focus(), 20);
    },
    [composer, mentionRange]
  );

  const triggerAtPicker = useCallback(() => {
    const el = composerRef.current;
    const caret = el ? el.selectionStart : composer.length;
    const before = composer.slice(0, caret);
    const after = composer.slice(caret);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const insert = needsSpace ? ' @' : '@';
    const next = `${before}${insert}${after}`;
    const newCaret = caret + insert.length;
    setComposer(next);
    setMentionRange({ start: newCaret - 1, end: newCaret, query: '' });
    window.setTimeout(() => {
      if (composerRef.current) {
        composerRef.current.focus();
        composerRef.current.setSelectionRange(newCaret, newCaret);
      }
    }, 10);
  }, [composer]);

  const currentDriveInfo = useMemo(
    () => drives.find((d) => d.letter === activeDrive) || null,
    [drives, activeDrive]
  );

  const activeTierItems = useMemo(() => {
    if (!analysis) return [];
    const list =
      tierTab === 'safe' ? analysis.safe : tierTab === 'review' ? analysis.review : analysis.protected;
    if (!categoryFilter) return list;
    return list.filter((it) => it.category === categoryFilter);
  }, [analysis, tierTab, categoryFilter]);

  const activeProviderObj = providers.find((p) => p.id === activeProvider);
  const bestMoveLetter = analysis?.summary.bestMoveDrive?.letter || null;

  async function handleSelectDrive(letter: string) {
    setActiveDrive(letter);
    setExplorerPath(`${letter}:\\`);
    setExplorerQuery('');
    await loadDriveData(letter);
  }

  // Send message to AI with all attached references and images
  const sendToAi = useCallback(
    async (promptText: string, explicitRefs?: ChatRef[]) => {
      const refsToUse = explicitRefs !== undefined ? explicitRefs : attachedRefs;
      const imagesToUse = explicitRefs !== undefined ? [] : attachedImages;
      const trimmed =
        promptText.trim() ||
        (imagesToUse.length > 0
          ? 'Look at the attached image and explain what you see regarding my storage or files.'
          : '');
      if (!trimmed || aiBusy) return;

      setMobilePane('ai');
      setMentionRange(null);

      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: trimmed,
        refs: refsToUse.length > 0 ? refsToUse : undefined,
        images: imagesToUse.length > 0 ? imagesToUse : undefined,
      };
      const nextHistory = [...messages, userMsg];
      setMessages(nextHistory);
      setComposer('');
      if (explicitRefs === undefined) {
        setAttachedRefs([]);
        setAttachedImages([]);
      }
      setAiBusy(true);

      try {
        const trimmedHistory = nextHistory.slice(-10);
        const newlySentImageIds: string[] = [];
        const apiMessages = trimmedHistory.map((m) => {
          const msgObj: {
            role: 'user' | 'assistant';
            content: string;
            images?: ChatImagePayload[];
          } = {
            role: m.role,
            content: m.refs?.length
              ? `[Referenced items: ${m.refs.map((r) => `${r.path} (${formatBytes(r.sizeBytes)})`).join(', ')}]\n${m.content}`
              : m.content,
          };
          if (m.images && m.images.length > 0) {
            msgObj.images = m.images.map((img) => {
              if (uploadedImageIdsRef.current.has(img.id)) {
                return { id: img.id, name: img.name, mimeType: img.mimeType };
              }
              newlySentImageIds.push(img.id);
              return { id: img.id, name: img.name, mimeType: img.mimeType, dataUrl: img.dataUrl };
            });
          }
          return msgObj;
        });

        const res = await api.chatAi({
          providerId: activeProvider,
          model: selectedModel || activeProviderObj?.defaultModel,
          messages: apiMessages,
          driveLetter: activeDrive,
          ...(refsToUse.length > 0 ? { focusPaths: refsToUse.map((r) => r.path) } : {}),
        });

        for (const id of newlySentImageIds) {
          uploadedImageIdsRef.current.add(id);
        }

        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            content: res.reply,
            subjectRefs: refsToUse.length > 0 ? refsToUse : undefined,
            decisionState: 'open',
            provider: res.provider,
            model: res.model,
            actions: res.actions && res.actions.length > 0 ? res.actions : undefined,
          },
        ]);
      } catch (err) {
        setMessages((prev) => [
          ...prev,
          {
            id: `e-${Date.now()}`,
            role: 'assistant',
            content: err instanceof Error ? err.message : 'AI request failed. Try switching provider in the top bar.',
            error: true,
          },
        ]);
      } finally {
        setAiBusy(false);
      }
    },
    [
      aiBusy,
      attachedRefs,
      attachedImages,
      messages,
      activeProvider,
      selectedModel,
      activeProviderObj?.defaultModel,
      activeDrive,
    ]
  );

  // Pin / toggle a reference chip in the AI chat composer (or ask immediately)
  const handleAddRef = useCallback(
    (ref: ChatRef, askImmediately = false) => {
      if (askImmediately) {
        sendToAi(
          `Explain "${ref.name}" (${formatBytes(ref.sizeBytes)}) in plain English: what is it for, can I safely delete or move it, and what happens if I do?`,
          [ref]
        );
        return;
      }

      setAttachedRefs((prev) => {
        const exists = prev.some((r) => r.path.toLowerCase() === ref.path.toLowerCase());
        if (exists) {
          return prev.filter((r) => r.path.toLowerCase() !== ref.path.toLowerCase());
        }
        return [...prev.slice(-5), ref];
      });
      setMobilePane('ai');
      window.setTimeout(() => composerRef.current?.focus(), 60);
    },
    [sendToAi]
  );

  async function attachDecisionActionToMessage(
    msgId: string,
    mode: 'recycle' | 'move',
    refs: ChatRef[]
  ) {
    const actionable = refs.filter((r) => !isProtectedPath(r.path));
    if (actionable.length === 0) return;

    const rawActions: Record<string, unknown>[] =
      mode === 'recycle'
        ? [
            {
              type: 'recycle',
              title:
                actionable.length === 1
                  ? `Send ${actionable[0].name} to Recycle Bin`
                  : `Send ${actionable.length} items to Recycle Bin`,
              paths: actionable.map((r) => r.path),
              why: 'Reversible removal via Windows Recycle Bin.',
              implications: 'Moves the selected item(s) to your Recycle Bin so you can restore them anytime.',
              risk: 'moderate',
            },
          ]
        : actionable.map((r) => {
            const isAppData = r.path.toLowerCase().includes('\\appdata\\');
            return {
              type: isAppData && r.isDirectory !== false ? 'move_with_junction' : 'move',
              title: `Move ${r.name} to ${bestMoveLetter}: drive`,
              paths: [r.path],
              destination: `${bestMoveLetter}:\\DiskLens-Moved\\${r.name}`,
              why: `Offloads ${formatBytes(r.sizeBytes)} from ${activeDrive}: to ${bestMoveLetter}:.`,
              implications:
                isAppData && r.isDirectory !== false
                  ? `Moves files to ${bestMoveLetter}: and creates a Windows link so the app keeps working.`
                  : `Moves files safely to ${bestMoveLetter}:\\DiskLens-Moved\\${r.name}.`,
              risk: 'moderate',
            };
          });

    try {
      const { actions } = await api.verifyActions(rawActions);
      setMessages((prev) =>
        prev.map((m) => (m.id === msgId ? { ...m, actions, decisionState: 'open' } : m))
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not prepare preview action');
    }
  }

  function markDecisionKept(msgId: string, kept: boolean) {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, decisionState: kept ? 'kept' : 'open' } : m))
    );
  }

  async function queueActionPreview(rawAction: Record<string, unknown>, introCopy?: string) {
    setMobilePane('ai');
    try {
      const { actions } = await api.verifyActions([rawAction]);
      const act = actions[0];
      setMessages((prev) => [
        ...prev,
        {
          id: `p-${Date.now()}`,
          role: 'assistant',
          content:
            introCopy ||
            `Verified **${act.title}** on disk. Review the exact size and impact below, click **Ask AI more** for details, or click **Approve & run** when ready.`,
          actions,
        },
      ]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not verify action');
    }
  }

  function handlePreviewInsight(item: InsightItem) {
    if (item.recommendedMode === 'ask_ai') {
      const ref: ChatRef = {
        path: item.paths[0]?.path || item.title,
        name: item.title,
        sizeBytes: item.sizeBytes,
        isDirectory: true,
      };
      sendToAi(
        `Explain "${item.title}" (${formatBytes(item.sizeBytes)}) plainly. What is inside, what parts are safe to trim or move, and what happens if I do?`,
        item.paths.slice(0, 3).map((p) => ({ path: p.path, name: p.path.split('\\').pop() || item.title, sizeBytes: p.sizeBytes, isDirectory: true }))
      );
      void ref;
      return;
    }

    if (item.recommendedMode === 'command' && item.commandId) {
      queueActionPreview({
        type: 'command',
        commandId: item.commandId,
        title: item.title,
        estimatedBytes: item.sizeBytes,
        why: item.whatItIs,
        implications: item.ifDeleted,
        risk: item.tier === 'safe' ? 'safe' : 'moderate',
      });
      return;
    }

    if ((item.recommendedMode === 'move' || item.recommendedMode === 'move_with_junction') && bestMoveLetter) {
      const src = item.paths[0]?.path;
      const folderName = src ? src.split('\\').pop() || item.id : item.id;
      queueActionPreview({
        type: item.recommendedMode,
        title: `Move ${item.title} to ${bestMoveLetter}: drive`,
        paths: [src],
        destination: `${bestMoveLetter}:\\DiskLens-Moved\\${folderName}`,
        why: item.whatItIs,
        implications: item.ifDeleted,
        risk: 'moderate',
      });
      return;
    }

    queueActionPreview({
      type: item.recommendedMode === 'delete_permanent' ? 'delete_permanent' : 'recycle',
      title: `Clean ${item.title}`,
      paths: item.paths.map((p) => p.path),
      why: item.whatItIs,
      implications: item.ifDeleted,
      risk: item.tier === 'safe' ? 'safe' : 'moderate',
    });
  }

  const usedPct = currentDriveInfo
    ? formatPercent(currentDriveInfo.usedBytes, currentDriveInfo.totalBytes)
    : 0;

  // Breadcrumbs for Folders & files explorer
  const explorerBreadcrumbs = useMemo(() => {
    const clean = explorerPath.replace(/\\+$/, '');
    const parts = clean.split('\\').filter(Boolean);
    return parts.map((part, i) => ({
      label: i === 0 ? `${part}\\` : part,
      path: i === 0 ? `${part}\\` : parts.slice(0, i + 1).join('\\'),
    }));
  }, [explorerPath]);

  const filteredExplorerChildren = useMemo(() => {
    const list = explorerData?.children || [];
    const q = explorerQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) => c.name.toLowerCase().includes(q));
  }, [explorerData, explorerQuery]);

  const filteredLargeFiles = useMemo(() => {
    const list = scan?.largeFiles || [];
    const q = explorerQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((f) => ((f.Path || f.path || '') + (f.Name || f.name || '')).toLowerCase().includes(q));
  }, [scan, explorerQuery]);

  return (
    <div className="app-shell">
      {/* Single-line Top Navigation */}
      <header className="topbar">
        <div className="brand">
          <svg className="brand-mark" viewBox="0 0 64 64" fill="none" aria-hidden="true">
            <rect width="64" height="64" rx="16" fill="#1D4ED8" />
            <circle cx="32" cy="30" r="16" stroke="#FFFFFF" strokeWidth="3.5" opacity="0.95" />
            <path d="M32 14 A16 16 0 0 1 48 30 L32 30 Z" fill="#93C5FD" />
            <circle cx="32" cy="30" r="4.5" fill="#FFFFFF" />
            <rect x="16" y="50" width="32" height="4" rx="2" fill="#FFFFFF" opacity="0.85" />
          </svg>
          <span className="brand-title">DiskLens</span>
        </div>

        <nav className="drive-switcher" aria-label="PC drives">
          {drives.map((d) => {
            const pct = Math.round(formatPercent(d.usedBytes, d.totalBytes));
            return (
              <button
                key={d.letter}
                type="button"
                className={`drive-tab ${activeDrive === d.letter ? 'active' : ''}`}
                onClick={() => handleSelectDrive(d.letter)}
              >
                <HardDrive size={14} className="drive-tab-icon" />
                <span className="drive-tab-full">
                  {d.letter}: {d.label}
                </span>
                <span className="drive-tab-short">{d.letter}:</span>
                <span className={`drive-pct num ${pct >= 75 ? 'high' : ''}`}>{pct}%</span>
              </button>
            );
          })}
        </nav>

        <div className="topbar-controls">
          <div className="provider-select-wrap" title="Select detected AI provider">
            <span className={`provider-dot ${activeProviderObj?.available ? '' : 'off'}`} />
            <select
              className="provider-select"
              aria-label="AI provider"
              value={activeProvider}
              onChange={(e) => {
                const nextId = e.target.value;
                setActiveProvider(nextId);
                const obj = providers.find((p) => p.id === nextId);
                const nextModel = obj?.defaultModel || '';
                setSelectedModel(nextModel);
                api.saveSettings({ selectedProvider: nextId, selectedModel: nextModel }).catch(() => {});
              }}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.available}>
                  {p.name}
                  {p.available ? '' : ' (not detected)'}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="btn-icon"
            onClick={() => setSettingsOpen(true)}
            title="AI settings & activity log"
            aria-label="Open settings"
          >
            <Settings size={17} />
          </button>

          <button
            type="button"
            className="btn-primary"
            disabled={scanStatus?.status === 'running'}
            onClick={() => triggerScan(activeDrive)}
          >
            <RefreshCw size={14} className={scanStatus?.status === 'running' ? 'spin' : ''} />
            {scanStatus?.status === 'running' ? 'Scanning...' : `Scan ${activeDrive}:`}
          </button>
        </div>
      </header>

      {/* Mobile Workspace Switcher */}
      <div className="mobile-pane-bar">
        <div className="segmented" style={{ width: '100%' }}>
          <button
            type="button"
            className={`segmented-btn ${mobilePane === 'storage' ? 'active' : ''}`}
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => setMobilePane('storage')}
          >
            Storage overview
          </button>
          <button
            type="button"
            className={`segmented-btn ${mobilePane === 'ai' ? 'active' : ''}`}
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => setMobilePane('ai')}
          >
            AI assistant{attachedRefs.length > 0 ? ` (${attachedRefs.length})` : ''}
          </button>
        </div>
      </div>

      {/* Main Two-Column Workspace */}
      <main className={`workspace ${mobilePane === 'ai' ? 'show-ai' : 'show-storage'}`}>
        {/* Left Pane: Visual Storage Clarity */}
        <section className="left-pane" aria-label="Drive storage breakdown">
          <div className="drive-header">
            <div>
              <h1 className="drive-title">
                {currentDriveInfo ? `${currentDriveInfo.label} (${currentDriveInfo.letter}:)` : `Drive ${activeDrive}:`}
              </h1>
              <p className="drive-subtitle num">
                {currentDriveInfo
                  ? `${formatBytes(currentDriveInfo.usedBytes)} used (${usedPct}%) · ${formatBytes(currentDriveInfo.freeBytes)} free of ${formatBytes(currentDriveInfo.totalBytes)}`
                  : 'Loading drive capacity...'}
                {scan ? ` · Updated ${formatRelativeTime(scan.scannedAt)}` : ''}
              </p>
            </div>
          </div>

          {toastMsg && (
            <div
              className="scan-banner"
              style={{
                background: 'var(--safe-soft)',
                borderColor: 'var(--safe-border)',
                color: 'var(--safe)',
                fontWeight: 600,
                fontSize: 'var(--text-sm)',
              }}
            >
              {toastMsg}
            </div>
          )}

          {scanStatus?.status === 'running' && (
            <div className="scan-banner" role="status">
              <div className="scan-banner-row">
                <span>{scanStatus.message || `Scanning ${activeDrive}:\\...`}</span>
                <span className="num">{scanStatus.progress}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${Math.max(6, scanStatus.progress)}%` }} />
              </div>
            </div>
          )}

          {/* Visual Donut Ring + Interactive Category Grid */}
          {currentDriveInfo && (
            <StorageOverviewVisual
              drive={currentDriveInfo}
              analysis={analysis}
              categoryFilter={categoryFilter}
              onSelectCategory={(label) => {
                setCategoryFilter(label);
                if (label) setViewMode('simple');
              }}
              onJumpTier={(tier) => {
                setViewMode('simple');
                setTierTab(tier);
                setCategoryFilter(null);
              }}
            />
          )}

          {!scan && !loadingDrive && scanStatus?.status !== 'running' ? (
            <div className="empty-drive-state">
              <h2>Scan {activeDrive}: to visualize what uses your space</h2>
              <p>
                Scans your drive in ~20 seconds, groups everything visually, and lets you reference any folder or file
                into the AI assistant to understand what it does.
              </p>
              <button type="button" className="btn-primary" onClick={() => triggerScan(activeDrive)}>
                <RefreshCw size={15} />
                Start scan of {activeDrive}:
              </button>
            </div>
          ) : scan && analysis ? (
            <>
              {/* View mode & safety tier controls */}
              <div className="controls-row">
                <div className="segmented" role="tablist" aria-label="View mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'simple'}
                    className={`segmented-btn ${viewMode === 'simple' ? 'active' : ''}`}
                    onClick={() => setViewMode('simple')}
                  >
                    Smart cleanup
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'map'}
                    className={`segmented-btn ${viewMode === 'map' ? 'active' : ''}`}
                    onClick={() => setViewMode('map')}
                  >
                    Visual map
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'explorer'}
                    className={`segmented-btn ${viewMode === 'explorer' ? 'active' : ''}`}
                    onClick={() => setViewMode('explorer')}
                  >
                    Folders &amp; files
                  </button>
                </div>

                {viewMode === 'simple' && (
                  <div className="segmented" role="tablist" aria-label="Safety tier">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tierTab === 'safe'}
                      className={`segmented-btn ${tierTab === 'safe' ? 'active' : ''}`}
                      onClick={() => setTierTab('safe')}
                    >
                      <span className="tier-dot safe" />
                      Safe
                      <span className="num" style={{ color: 'var(--ink-muted)' }}>
                        {formatBytes(analysis.summary.safeReclaimableBytes)}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tierTab === 'review'}
                      className={`segmented-btn ${tierTab === 'review' ? 'active' : ''}`}
                      onClick={() => setTierTab('review')}
                    >
                      <span className="tier-dot review" />
                      Your choice
                      <span className="num" style={{ color: 'var(--ink-muted)' }}>
                        {formatBytes(analysis.summary.reviewBytes)}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tierTab === 'protected'}
                      className={`segmented-btn ${tierTab === 'protected' ? 'active' : ''}`}
                      onClick={() => setTierTab('protected')}
                    >
                      <span className="tier-dot protected" />
                      Protected
                    </button>
                  </div>
                )}
              </div>

              {/* VIEW 1: REDESIGNED COMPACT VISUAL CLEANUP LIST */}
              {viewMode === 'simple' && (
                <div className="surface-sheet">
                  <div className="sheet-header">
                    <div>
                      <h2 className="sheet-title">
                        {tierTab === 'safe'
                          ? 'Safe to clean'
                          : tierTab === 'review'
                            ? 'Optional & movable items'
                            : 'Protected Windows areas'}
                      </h2>
                      <p className="sheet-desc">
                        {categoryFilter ? (
                          <>
                            Showing <strong>{categoryFilter}</strong>.{' '}
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ height: 22, padding: '0 6px' }}
                              onClick={() => setCategoryFilter(null)}
                            >
                              Reset filter
                            </button>
                          </>
                        ) : (
                          'Click any row to inspect details and sub-folders, or click @ Ref to ask AI about it.'
                        )}
                      </p>
                    </div>

                    {tierTab === 'safe' && activeTierItems.length > 0 && (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() =>
                          sendToAi(
                            `Build a safe cleanup plan for my ${activeDrive}: drive using only the Safe to clean items, and briefly explain what each one does.`
                          )
                        }
                      >
                        <Sparkles size={14} />
                        Plan all safe ({formatBytes(analysis.summary.safeReclaimableBytes)})
                      </button>
                    )}
                  </div>

                  {activeTierItems.length === 0 ? (
                    <div style={{ padding: '28px 20px', color: 'var(--ink-secondary)', fontSize: 'var(--text-body)' }}>
                      No items in this category.
                    </div>
                  ) : (
                    activeTierItems.map((item) => {
                      const isExpanded = expandedItems.has(item.id);
                      const maxRef = Math.max(1, activeTierItems[0]?.sizeBytes || item.sizeBytes);
                      const barPct = Math.max(4, Math.min(100, (item.sizeBytes / maxRef) * 100));
                      const driveShare = currentDriveInfo
                        ? Math.round((item.sizeBytes / Math.max(1, currentDriveInfo.totalBytes)) * 1000) / 10
                        : 0;
                      const verdict = shortVerdict(item, bestMoveLetter);
                      const primaryPath = item.paths[0]?.path || item.title;
                      const isRefd = attachedRefPaths.has(primaryPath.toLowerCase());

                      const barColor =
                        item.tier === 'safe'
                          ? 'var(--safe)'
                          : item.tier === 'review'
                            ? 'var(--accent)'
                            : '#94A3B8';

                      return (
                        <div key={item.id} className={`alloc-row ${isExpanded ? 'expanded' : ''}`}>
                          <div
                            className="alloc-summary"
                            role="button"
                            tabIndex={0}
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedItems((prev) => {
                                const next = new Set(prev);
                                if (next.has(item.id)) next.delete(item.id);
                                else next.add(item.id);
                                return next;
                              })
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setExpandedItems((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(item.id)) next.delete(item.id);
                                  else next.add(item.id);
                                  return next;
                                });
                              }
                            }}
                          >
                            <div className={`alloc-icon ${item.tier}`}>
                              <CategoryIcon category={item.category} />
                            </div>

                            <div className="alloc-main">
                              <div className="alloc-title-line">
                                <span className="alloc-title">{item.title}</span>
                                <span className="alloc-share num">{driveShare}% of drive</span>
                              </div>
                              <div className="alloc-meter-line">
                                <div className="alloc-meter-track">
                                  <div
                                    className="alloc-meter-fill"
                                    style={{ width: `${barPct}%`, backgroundColor: barColor }}
                                  />
                                </div>
                                <span className={`alloc-verdict ${verdict.tone}`}>{verdict.text}</span>
                              </div>
                            </div>

                            <div className="alloc-right" onClick={(e) => e.stopPropagation()}>
                              <span className="alloc-size num">{formatBytes(item.sizeBytes)}</span>

                              <button
                                type="button"
                                className={`ref-chip-btn ${isRefd ? 'active' : ''}`}
                                title="Add this item as a reference in the right-side AI chat"
                                onClick={() =>
                                  handleAddRef({
                                    path: primaryPath,
                                    name: item.title,
                                    sizeBytes: item.sizeBytes,
                                    isDirectory: true,
                                  })
                                }
                              >
                                <AtSign size={12} />
                                {isRefd ? 'In chat' : 'Ref'}
                              </button>

                              {item.tier !== 'protected' && (
                                <button
                                  type="button"
                                  className="btn-row-action"
                                  onClick={() => handlePreviewInsight(item)}
                                >
                                  {item.recommendedMode === 'move' || item.recommendedMode === 'move_with_junction'
                                    ? `Move to ${bestMoveLetter}:`
                                    : item.recommendedMode === 'command'
                                      ? 'Open tool'
                                      : item.recommendedMode === 'ask_ai'
                                        ? 'Trim with AI'
                                        : 'Clean'}
                                </button>
                              )}

                              <span className="alloc-chevron" aria-hidden="true">
                                {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                              </span>
                            </div>
                          </div>

                          {/* Smooth Progressive Disclosure Details */}
                          {isExpanded && (
                            <div className="alloc-details">
                              <div className="alloc-detail-grid">
                                <div className="alloc-detail-col">
                                  <div className="alloc-detail-label">What it is</div>
                                  <p>{item.whatItIs}</p>
                                </div>
                                <div className="alloc-detail-col">
                                  <div className="alloc-detail-label">What happens if removed</div>
                                  <p>{item.ifDeleted}</p>
                                </div>
                              </div>

                              {item.paths.length > 0 && (
                                <div className="subpath-list">
                                  {item.paths.map((p) => {
                                    const subPct = Math.max(
                                      3,
                                      Math.round((p.sizeBytes / Math.max(1, item.sizeBytes)) * 100)
                                    );
                                    const subRefd = attachedRefPaths.has(p.path.toLowerCase());
                                    const shortName = p.path.split('\\').pop() || p.path;
                                    return (
                                      <div key={p.path} className="subpath-row">
                                        <div className="subpath-info">
                                          <div className="subpath-name mono" title={p.path}>
                                            {p.path}
                                          </div>
                                          <div className="subpath-note">{p.note}</div>
                                        </div>
                                        <div className="subpath-bar-wrap">
                                          <div className="mini-track">
                                            <div
                                              className="mini-fill"
                                              style={{ width: `${subPct}%`, backgroundColor: barColor }}
                                            />
                                          </div>
                                          <span className="num subpath-size">{formatBytes(p.sizeBytes)}</span>
                                        </div>
                                        <div className="subpath-btns">
                                          <button
                                            type="button"
                                            className={`ref-chip-btn ${subRefd ? 'active' : ''}`}
                                            title="Reference this folder in AI chat"
                                            onClick={() =>
                                              handleAddRef({
                                                path: p.path,
                                                name: shortName,
                                                sizeBytes: p.sizeBytes,
                                                isDirectory: true,
                                              })
                                            }
                                          >
                                            <AtSign size={12} />
                                            {subRefd ? 'In chat' : 'Ref'}
                                          </button>
                                          <button
                                            type="button"
                                            className="btn-ghost"
                                            style={{ height: 26, padding: '0 6px' }}
                                            title="Open in Windows Explorer"
                                            onClick={() => api.openExplorer(p.path).catch(() => {})}
                                          >
                                            <ExternalLink size={13} />
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {/* VIEW 2: VISUAL MAP (TREEMAP BLOCKS) */}
              {viewMode === 'map' && (
                <Suspense
                  fallback={
                    <div
                      className="surface-sheet"
                      style={{ padding: 48, textAlign: 'center', color: 'var(--ink-secondary)', fontSize: 'var(--text-sm)' }}
                    >
                      Loading visual map...
                    </div>
                  }
                >
                  <TreemapView
                    driveLetter={activeDrive}
                    bestMoveDrive={bestMoveLetter}
                    attachedRefPaths={attachedRefPaths}
                    onAddRef={handleAddRef}
                    onQueueAction={(act) => queueActionPreview(act)}
                  />
                </Suspense>
              )}

              {/* VIEW 3: INSTANT FOLDERS & FILES EXPLORER */}
              {viewMode === 'explorer' && (
                <div className="surface-sheet">
                  <div className="sheet-header">
                    <div>
                      <h2 className="sheet-title">
                        {explorerSubTab === 'folders' ? 'Folders & files' : 'Largest individual files'}
                      </h2>
                      <p className="sheet-desc">
                        Click a folder to open instantly. Click <strong>@ Ref</strong> on any row to attach it to the AI chat.
                      </p>
                    </div>
                    <div className="segmented">
                      <button
                        type="button"
                        className={`segmented-btn ${explorerSubTab === 'folders' ? 'active' : ''}`}
                        onClick={() => setExplorerSubTab('folders')}
                      >
                        Browse folders
                      </button>
                      <button
                        type="button"
                        className={`segmented-btn ${explorerSubTab === 'files' ? 'active' : ''}`}
                        onClick={() => setExplorerSubTab('files')}
                      >
                        Largest files
                      </button>
                    </div>
                  </div>

                  {/* Breadcrumbs + Instant Search Bar */}
                  <div className="explorer-toolbar">
                    {explorerSubTab === 'folders' ? (
                      <div className="breadcrumbs" style={{ marginBottom: 0 }}>
                        {explorerBreadcrumbs.map((b, idx) => (
                          <span key={b.path} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            {idx > 0 && <span style={{ color: 'var(--ink-muted)' }}>/</span>}
                            <button
                              type="button"
                              className="crumb-btn"
                              onClick={() => {
                                setExplorerPath(b.path);
                                setExplorerQuery('');
                              }}
                            >
                              {b.label}
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-secondary)' }}>
                        Top files over 100 MB on {activeDrive}:
                      </span>
                    )}

                    <div className="explorer-toolbar-right">
                      <div className="search-box">
                        <Search size={14} color="#64748B" />
                        <input
                          type="text"
                          value={explorerQuery}
                          onChange={(e) => setExplorerQuery(e.target.value)}
                          placeholder="Filter..."
                          aria-label="Filter folders and files"
                        />
                      </div>

                      {explorerSubTab === 'folders' && (
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ height: 30 }}
                          title="Re-measure this folder live from disk"
                          onClick={() => fetchBrowse(explorerPath, true)}
                        >
                          <RefreshCw size={13} className={explorerLoading ? 'spin' : ''} />
                          Live
                        </button>
                      )}
                    </div>
                  </div>

                  {explorerSubTab === 'folders' ? (
                    explorerLoading && !explorerData ? (
                      <div style={{ padding: 28, color: 'var(--ink-secondary)', fontSize: 'var(--text-sm)' }}>
                        <Loader2 size={15} className="spin" style={{ verticalAlign: '-3px', marginRight: 8 }} />
                        Loading folder contents...
                      </div>
                    ) : filteredExplorerChildren.length === 0 ? (
                      <div style={{ padding: 28, color: 'var(--ink-secondary)', fontSize: 'var(--text-sm)' }}>
                        No folders or files matched here.
                      </div>
                    ) : (
                      <table className="explorer-table">
                        <thead>
                          <tr>
                            <th>Name</th>
                            <th style={{ width: 170 }}>Allocation</th>
                            <th style={{ width: 100 }}>Modified</th>
                            <th style={{ width: 132 }}>Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredExplorerChildren.slice(0, 60).map((ch) => {
                            const parentBytes = Math.max(1, explorerData?.sizeBytes || filteredExplorerChildren[0]?.sizeBytes || 1);
                            const pct = Math.min(100, Math.round((ch.sizeBytes / parentBytes) * 1000) / 10);
                            const isRefd = attachedRefPaths.has(ch.path.toLowerCase());
                            return (
                              <tr key={ch.path}>
                                <td>
                                  {ch.isDirectory ? (
                                    <button
                                      type="button"
                                      className="folder-link"
                                      onClick={() => {
                                        setExplorerPath(ch.path);
                                        setExplorerQuery('');
                                      }}
                                    >
                                      <Folder size={15} color="#1D4ED8" />
                                      <span>{ch.name}</span>
                                    </button>
                                  ) : (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                      <File size={15} color="#64748B" />
                                      <span>{ch.name}</span>
                                    </span>
                                  )}
                                </td>
                                <td>
                                  <div className="table-alloc-cell">
                                    <span className="num" style={{ fontWeight: 600, minWidth: 68 }}>
                                      {formatBytes(ch.sizeBytes)}
                                    </span>
                                    <div className="mini-track" style={{ flex: 1 }}>
                                      <div
                                        className="mini-fill"
                                        style={{
                                          width: `${Math.max(3, pct)}%`,
                                          backgroundColor: ch.isDirectory ? '#1D4ED8' : '#0F766E',
                                        }}
                                      />
                                    </div>
                                  </div>
                                </td>
                                <td className="num" style={{ color: 'var(--ink-secondary)' }}>
                                  {(ch.modified || '').slice(0, 10)}
                                </td>
                                <td>
                                  <div style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                                    <button
                                      type="button"
                                      className={`ref-chip-btn ${isRefd ? 'active' : ''}`}
                                      title="Reference this item in the AI chat"
                                      onClick={() =>
                                        handleAddRef({
                                          path: ch.path,
                                          name: ch.name,
                                          sizeBytes: ch.sizeBytes,
                                          isDirectory: ch.isDirectory,
                                        })
                                      }
                                    >
                                      <AtSign size={12} />
                                      {isRefd ? 'In chat' : 'Ref'}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-ghost"
                                      style={{ height: 26, padding: '0 6px' }}
                                      title="Open in Explorer"
                                      onClick={() => api.openExplorer(ch.path).catch(() => {})}
                                    >
                                      <ExternalLink size={13} />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )
                  ) : (
                    <table className="explorer-table">
                      <thead>
                        <tr>
                          <th>File</th>
                          <th style={{ width: 105 }}>Size</th>
                          <th style={{ width: 120 }}>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredLargeFiles.slice(0, 50).map((f) => {
                          const fPath = f.Path || f.path || '';
                          const fName = f.Name || f.name || '';
                          const fSize = Number(f.SizeBytes ?? f.sizeBytes ?? 0);
                          const isRefd = attachedRefPaths.has(fPath.toLowerCase());
                          return (
                            <tr key={fPath}>
                              <td style={{ maxWidth: 360 }}>
                                <div style={{ fontWeight: 600 }}>{fName}</div>
                                <div
                                  className="mono"
                                  style={{
                                    color: 'var(--ink-muted)',
                                    fontSize: '0.78rem',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                  }}
                                  title={fPath}
                                >
                                  {fPath}
                                </div>
                              </td>
                              <td className="num" style={{ fontWeight: 700 }}>
                                {formatBytes(fSize)}
                              </td>
                              <td>
                                <div style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                                  <button
                                    type="button"
                                    className={`ref-chip-btn ${isRefd ? 'active' : ''}`}
                                    title="Reference this file in AI chat"
                                    onClick={() =>
                                      handleAddRef({
                                        path: fPath,
                                        name: fName,
                                        sizeBytes: fSize,
                                        isDirectory: false,
                                      })
                                    }
                                  >
                                    <AtSign size={12} />
                                    {isRefd ? 'In chat' : 'Ref'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost"
                                    style={{ height: 26, padding: '0 6px' }}
                                    title="Open in Explorer"
                                    onClick={() => api.openExplorer(fPath).catch(() => {})}
                                  >
                                    <ExternalLink size={13} />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </>
          ) : null}
        </section>

        {/* Right Pane: AI Storage Assistant with @ Mention Picker & Image Uploads */}
        <aside
          className={`right-pane ${dragOverChat ? 'drag-over' : ''}`}
          aria-label="AI storage assistant"
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer.types).includes('Files')) {
              e.preventDefault();
              setDragOverChat(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOverChat(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverChat(false);
            if (e.dataTransfer.files?.length) {
              addImageFiles(e.dataTransfer.files);
            }
          }}
        >
          <div className="ai-header">
            <div>
              <h2 className="ai-header-title">AI storage assistant</h2>
              <p className="ai-header-sub">
                {activeProviderObj?.name || 'AI'}
                {selectedModel && selectedModel !== 'default' ? ` · ${selectedModel}` : ''} · Previews before running
              </p>
            </div>
            {messages.length > 0 && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setMessages([]);
                  uploadedImageIdsRef.current.clear();
                }}
              >
                Clear
              </button>
            )}
          </div>

          <div className="ai-messages">
            {messages.length === 0 ? (
              <div className="ai-empty">
                <h3 className="ai-empty-heading">Click @ Ref on anything, or ask directly</h3>
                <p className="ai-empty-body">
                  Pin one or more folders from Smart cleanup, Visual map, or Folders &amp; files to compare them, learn
                  what breaks if removed, or build an approved cleanup plan.
                </p>
                <div className="prompt-list">
                  {[
                    `Summarize my biggest space hogs on ${activeDrive}: in plain English.`,
                    `Build a safe cleanup plan for ${activeDrive}: that keeps all personal files.`,
                    bestMoveLetter
                      ? `What big folders on ${activeDrive}: should I move to ${bestMoveLetter}: instead of deleting?`
                      : `Check my biggest folders on ${activeDrive}: and explain the pros and cons of deleting each.`,
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="prompt-suggestion"
                      onClick={() => sendToAi(prompt)}
                    >
                      <span>{prompt}</span>
                      <ArrowRight size={15} style={{ flexShrink: 0, opacity: 0.65 }} />
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => (
                <div key={msg.id} className={`msg-bubble ${msg.role} ${msg.error ? 'error' : ''}`}>
                  {msg.role === 'user' && msg.refs && msg.refs.length > 0 && (
                    <div className="msg-user-refs">
                      {msg.refs.map((r) => (
                        <span key={r.path} className="msg-ref-tag">
                          @{r.name} · {formatBytes(r.sizeBytes)}
                        </span>
                      ))}
                    </div>
                  )}

                  {msg.role === 'user' && msg.images && msg.images.length > 0 && (
                    <div className="msg-user-images">
                      {msg.images.map((img) => (
                        <img
                          key={img.id}
                          src={img.dataUrl}
                          alt={img.name}
                          className="msg-user-img"
                          title={img.name}
                        />
                      ))}
                    </div>
                  )}

                  {msg.role === 'assistant' && !msg.error && msg.provider && (
                    <div className="msg-meta">
                      {providers.find((p) => p.id === msg.provider)?.name || msg.provider}
                      {msg.model && msg.model !== 'default' && msg.model !== msg.provider ? ` · ${msg.model}` : ''}
                    </div>
                  )}

                  {msg.role === 'user' ? <div>{msg.content}</div> : <SimpleMarkdown content={msg.content} />}

                  {/* Post-explanation quick decision bar (Delete / Move / Leave it) */}
                  {msg.role === 'assistant' &&
                    !msg.error &&
                    (!msg.actions || msg.actions.length === 0) &&
                    msg.subjectRefs &&
                    msg.subjectRefs.length > 0 && (() => {
                      const actionable = msg.subjectRefs.filter((r) => !isProtectedPath(r.path));
                      if (actionable.length === 0) {
                        return (
                          <div className="decision-resolved">
                            <span>Protected system area. Kept safely untouched.</span>
                          </div>
                        );
                      }
                      const totalSz = actionable.reduce((s, r) => s + (r.sizeBytes || 0), 0);
                      const label =
                        actionable.length === 1
                          ? `${actionable[0].name} (${formatBytes(totalSz)})`
                          : `${actionable.length} items (${formatBytes(totalSz)})`;

                      if (msg.decisionState === 'kept') {
                        return (
                          <div className="decision-resolved">
                            <span>Kept {label} — left untouched.</span>
                            <button
                              type="button"
                              className="ref-clear-btn"
                              onClick={() => markDecisionKept(msg.id, false)}
                            >
                              Change mind
                            </button>
                          </div>
                        );
                      }

                      return (
                        <div className="decision-bar">
                          <div className="decision-bar-title">
                            What would you like to do with <strong>{label}</strong>?
                          </div>
                          <div className="decision-bar-actions">
                            <button
                              type="button"
                              className="btn-decision-danger"
                              onClick={() => attachDecisionActionToMessage(msg.id, 'recycle', actionable)}
                            >
                              <Trash2 size={13} />
                              Delete (Recycle Bin)
                            </button>
                            {bestMoveLetter && (
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ height: 30 }}
                                onClick={() => attachDecisionActionToMessage(msg.id, 'move', actionable)}
                              >
                                <MoveRight size={13} />
                                Move to {bestMoveLetter}:
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ height: 30 }}
                              onClick={() => markDecisionKept(msg.id, true)}
                            >
                              Leave it
                            </button>
                          </div>
                        </div>
                      );
                    })()}

                  {msg.actions && msg.actions.length > 0 && (
                    <Suspense fallback={null}>
                      <ActionPlanCard
                        actions={msg.actions}
                        onAskMore={(act) =>
                          sendToAi(
                            `Before I approve "${act.title}", explain exactly what is inside and whether anything important could be affected.`,
                            act.paths.slice(0, 3).map((p) => ({
                              path: p.path,
                              name: p.path.split('\\').pop() || act.title,
                              sizeBytes: p.sizeBytes,
                              isDirectory: p.isDirectory,
                            }))
                          )
                        }
                        onExecuted={(updatedDrives, freedBytes) => {
                          clearClientCaches();
                          setDrives(updatedDrives);
                          showToast(
                            freedBytes > 0
                              ? `Action complete, freed ${formatBytes(freedBytes)}.`
                              : 'Action complete. Rescan anytime to refresh folder sizes.'
                          );
                        }}
                      />
                    </Suspense>
                  )}
                </div>
              ))
            )}

            {aiBusy && (
              <div
                className="msg-bubble assistant"
                style={{ color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 8 }}
              >
                <Loader2 size={16} className="spin" />
                <span>Analyzing with {activeProviderObj?.name || 'AI'}...</span>
              </div>
            )}

            <div ref={chatEndRef} />
          </div>

          {/* Composer + @ Location Autocomplete + Referenced Tray + Image Attachments */}
          <form
            className="ai-composer"
            onSubmit={(e) => {
              e.preventDefault();
              sendToAi(composer);
            }}
          >
            {/* @ Location Autocomplete Menu for Active Drive */}
            {mentionRange && (
              <div className="mention-popover" role="listbox" aria-label={`Locations on ${activeDrive}:`}>
                <div className="mention-head">
                  <span>
                    Reference location on <strong>{activeDrive}:\</strong>
                  </span>
                  <span className="mention-keys">↑↓ · Enter · Esc</span>
                </div>

                {mentionLoading && mentionHits.length === 0 ? (
                  <div className="mention-empty">Searching {activeDrive}:\...</div>
                ) : mentionHits.length === 0 ? (
                  <div className="mention-empty">
                    No matching folders or files on {activeDrive}:\ for &ldquo;{mentionRange.query}&rdquo;
                  </div>
                ) : (
                  <div className="mention-list">
                    {mentionHits.map((hit, idx) => (
                      <button
                        key={hit.path}
                        type="button"
                        role="option"
                        aria-selected={idx === mentionIndex}
                        className={`mention-item ${idx === mentionIndex ? 'active' : ''}`}
                        onMouseEnter={() => setMentionIndex(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          selectMentionHit(hit);
                        }}
                      >
                        <div className="mention-item-icon">
                          {hit.isDirectory ? <Folder size={14} color="#1D4ED8" /> : <File size={14} color="#64748B" />}
                        </div>
                        <div className="mention-item-text">
                          <div className="mention-item-name">{hit.name}</div>
                          <div className="mention-item-path mono">{hit.path}</div>
                        </div>
                        {hit.sizeBytes > 0 && (
                          <span className="mention-item-size num">{formatBytes(hit.sizeBytes)}</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {attachedRefs.length > 0 && (
              <div className="ref-tray">
                <div className="ref-tray-head">
                  <span>Referenced for AI ({attachedRefs.length})</span>
                  <button
                    type="button"
                    className="ref-clear-btn"
                    onClick={() => setAttachedRefs([])}
                  >
                    Clear all
                  </button>
                </div>

                <div className="ref-chips-wrap">
                  {attachedRefs.map((ref) => (
                    <span key={ref.path} className="attached-ref-chip" title={ref.path}>
                      {ref.isDirectory === false ? <File size={12} /> : <Folder size={12} />}
                      <span className="attached-ref-name">{ref.name}</span>
                      {ref.sizeBytes > 0 && (
                        <span className="num attached-ref-size">{formatBytes(ref.sizeBytes)}</span>
                      )}
                      <button
                        type="button"
                        className="attached-ref-remove"
                        aria-label={`Remove ${ref.name}`}
                        onClick={() =>
                          setAttachedRefs((prev) => prev.filter((r) => r.path !== ref.path))
                        }
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>

                <div className="ref-quick-actions">
                  <button
                    type="button"
                    className="ref-quick-btn"
                    disabled={aiBusy}
                    onClick={() =>
                      sendToAi(
                        attachedRefs.length > 1
                          ? 'Explain each of these referenced items in plain English, tell me which ones are safe to delete or move, and what happens if I remove them.'
                          : `Explain what "${attachedRefs[0].name}" is for, whether it is safe to delete or move, and what happens if I remove it.`
                      )
                    }
                  >
                    Explain &amp; safety
                  </button>
                  <button
                    type="button"
                    className="ref-quick-btn"
                    disabled={aiBusy}
                    onClick={() =>
                      sendToAi('Create a preview cleanup plan for the referenced items that are safe to remove.')
                    }
                  >
                    Plan clean
                  </button>
                  {bestMoveLetter && (
                    <button
                      type="button"
                      className="ref-quick-btn"
                      disabled={aiBusy}
                      onClick={() =>
                        sendToAi(
                          `Can I safely move the referenced item(s) to ${bestMoveLetter}: drive instead of deleting? If yes, create a preview move plan.`
                        )
                      }
                    >
                      Plan move to {bestMoveLetter}:
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Attached Images Thumbnail Tray */}
            {attachedImages.length > 0 && (
              <div className="image-tray">
                {attachedImages.map((img) => (
                  <div key={img.id} className="attached-image-card" title={img.name}>
                    <img src={img.dataUrl} alt={img.name} className="attached-image-thumb" />
                    <button
                      type="button"
                      className="attached-image-remove"
                      aria-label={`Remove ${img.name}`}
                      onClick={() =>
                        setAttachedImages((prev) => prev.filter((x) => x.id !== img.id))
                      }
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                if (e.target.files?.length) {
                  addImageFiles(e.target.files);
                }
                e.target.value = '';
              }}
            />

            <div className="composer-box">
              <textarea
                ref={composerRef}
                className="composer-input"
                rows={2}
                value={composer}
                onChange={(e) => {
                  const val = e.target.value;
                  const caret = e.target.selectionStart ?? val.length;
                  setComposer(val);
                  setMentionRange(findActiveMention(val, caret));
                }}
                onClick={(e) => {
                  const caret = e.currentTarget.selectionStart ?? composer.length;
                  setMentionRange(findActiveMention(composer, caret));
                }}
                onPaste={(e) => {
                  const files = Array.from(e.clipboardData?.items || [])
                    .filter((item) => item.type.startsWith('image/'))
                    .map((item) => item.getAsFile())
                    .filter((f): f is File => Boolean(f));
                  if (files.length > 0) {
                    e.preventDefault();
                    addImageFiles(files);
                  }
                }}
                onKeyDown={(e) => {
                  if (mentionRange && mentionHits.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setMentionIndex((i) => (i + 1) % mentionHits.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setMentionIndex((i) => (i - 1 + mentionHits.length) % mentionHits.length);
                      return;
                    }
                    if (e.key === 'Enter' || e.key === 'Tab') {
                      e.preventDefault();
                      selectMentionHit(mentionHits[mentionIndex] || mentionHits[0]);
                      return;
                    }
                  }
                  if (e.key === 'Escape' && mentionRange) {
                    e.preventDefault();
                    setMentionRange(null);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    sendToAi(composer);
                  }
                }}
                placeholder={
                  attachedRefs.length > 0
                    ? `Ask about ${attachedRefs.map((r) => r.name).join(', ')} (type @ for more or paste an image)...`
                    : `Type @ to reference a folder on ${activeDrive}:, paste an image, or ask...`
                }
              />

              <div className="composer-tools">
                <button
                  type="button"
                  className="composer-tool-btn"
                  title={`Reference a folder or file on ${activeDrive}: (@)`}
                  aria-label="Mention location on drive"
                  onClick={triggerAtPicker}
                >
                  <AtSign size={16} />
                </button>
                <button
                  type="button"
                  className="composer-tool-btn"
                  title="Attach image (or paste with Ctrl+V / drag & drop)"
                  aria-label="Attach image"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus size={16} />
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  style={{ height: 34, padding: '0 12px' }}
                  disabled={(!composer.trim() && attachedImages.length === 0) || aiBusy}
                  aria-label="Send message"
                >
                  <Send size={14} />
                </button>
              </div>
            </div>
          </form>
        </aside>
      </main>

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDrawer
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            providers={providers}
            activeProvider={activeProvider}
            selectedModel={selectedModel}
            settings={settings}
            onRefreshProviders={() => refreshProviders(true)}
            onSaved={(pid, mdl, nextSettings) => {
              setActiveProvider(pid);
              setSelectedModel(mdl);
              setSettings(nextSettings);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
