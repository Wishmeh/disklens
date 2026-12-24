import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { formatBytes } from './analyzer.mjs';
import { ALLOWLISTED_COMMANDS, verifyAction } from './executor.mjs';
import { CACHE_DIR, browsePath, inspectPath } from './scanner.mjs';

const SETTINGS_FILE = path.join(CACHE_DIR, 'settings.json');
const UPLOAD_DIR = path.join(CACHE_DIR, 'uploads');
const IMAGE_CACHE_DIR = path.join(UPLOAD_DIR, 'cache');
const MAX_IMAGE_CACHE = 20;
const imageMemoryCache = new Map(); // safeId -> { id, name, mimeType, dataUrl }
let providersCache = { ts: 0, data: null };

const DEFAULT_SETTINGS = {
  selectedProvider: 'gemini-api',
  selectedModel: '',
  geminiApiKey: '',
  geminiBaseUrl: '',
  customBaseUrl: '',
  customApiKey: '',
  customModel: '',
};

export async function loadSettings() {
  try {
    const raw = await fs.readFile(SETTINGS_FILE, 'utf8');
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(partial) {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const current = await loadSettings();
  const next = { ...current };
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (partial[key] !== undefined) {
      // Don't overwrite saved keys with masked placeholders
      if ((key === 'geminiApiKey' || key === 'customApiKey') && partial[key] === '••••••••') continue;
      next[key] = partial[key];
    }
  }
  await fs.writeFile(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8');
  providersCache = { ts: 0, data: null };
  return sanitizeSettings(next);
}

export function sanitizeSettings(settings) {
  return {
    selectedProvider: settings.selectedProvider,
    selectedModel: settings.selectedModel,
    geminiBaseUrl: settings.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
    hasGeminiEnvKey: Boolean(process.env.GEMINI_API_KEY),
    hasGeminiCustomKey: Boolean(settings.geminiApiKey),
    customBaseUrl: settings.customBaseUrl,
    hasCustomApiKey: Boolean(settings.customApiKey),
    customModel: settings.customModel,
  };
}

function checkCliVersion(cmdName) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', `${cmdName} --version`], { windowsHide: true })
      : spawn(cmdName, ['--version']);
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({ available: false, version: '' });
    }, 3500);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ available: false, version: '' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/)[0] || '';
      resolve({ available: code === 0 && Boolean(line), version: line.slice(0, 60) });
    });
  });
}

async function fetchGeminiModels(apiKey, baseUrl) {
  if (!apiKey) return { ok: false, models: [], error: 'No GEMINI_API_KEY configured' };
  const cleanBase = (baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(`${cleanBase}/v1beta/models`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { ok: false, models: [], error: `HTTP ${res.status}` };
    }
    const json = await res.json();
    const rawList = Array.isArray(json.models) ? json.models : [];
    const names = rawList
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
      .filter((n) => !/image|imagen|nano-banana|embedding|veo|tts|whisper|audio/i.test(n))
      .filter((n) => !/^acp\//i.test(n));

    // Prefer fast/capable Gemini models at the top
    const score = (n) => {
      const l = n.toLowerCase();
      if (l.includes('flash') && !l.includes('lite') && l.startsWith('gemini')) return 100;
      if (l.includes('flash-lite') && l.startsWith('gemini')) return 92;
      if (l.startsWith('gemini-4') || l.startsWith('gemini-3') || l.startsWith('gemini-2.5')) return 90;
      if (l.startsWith('gemini')) return 80;
      return 40;
    };
    names.sort((a, b) => score(b) - score(a) || a.localeCompare(b));
    return { ok: true, models: names.slice(0, 25), error: null };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, models: [], error: err.message };
  }
}

export async function detectProviders(force = false) {
  if (!force && providersCache.data && Date.now() - providersCache.ts < 60000) {
    return providersCache.data;
  }
  const settings = await loadSettings();
  const geminiKey = settings.geminiApiKey || process.env.GEMINI_API_KEY || '';
  const geminiBase = settings.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';

  const [geminiCheck, claudeCheck, codexCheck, agyCheck, opencodeCheck] = await Promise.all([
    fetchGeminiModels(geminiKey, geminiBase),
    checkCliVersion('claude'),
    checkCliVersion('codex'),
    checkCliVersion('agy'),
    checkCliVersion('opencode'),
  ]);

  const geminiModels = geminiCheck.models.length
    ? geminiCheck.models
    : ['gemini-2.5-flash', 'gemini-2.5-pro'];

  const providers = [
    {
      id: 'gemini-api',
      name: 'Gemini API',
      kind: 'api',
      available: Boolean(geminiKey) && geminiCheck.ok,
      detail: geminiCheck.ok
        ? `${geminiModels.length} models via ${geminiBase.includes('127.0.0.1') ? 'local proxy' : 'Google API'}`
        : geminiKey
          ? `Key found (${geminiCheck.error || 'unreachable'})`
          : 'Add GEMINI_API_KEY in Settings',
      models: geminiModels,
      defaultModel: geminiModels[0],
    },
    {
      id: 'claude-cli',
      name: 'Claude Code CLI',
      kind: 'cli',
      available: claudeCheck.available,
      detail: claudeCheck.available ? claudeCheck.version : 'Not installed',
      models: ['default'],
      defaultModel: 'default',
    },
    {
      id: 'codex-cli',
      name: 'Codex CLI',
      kind: 'cli',
      available: codexCheck.available,
      detail: codexCheck.available ? codexCheck.version : 'Not installed',
      models: ['default'],
      defaultModel: 'default',
    },
    {
      id: 'agy-cli',
      name: 'Antigravity (AGY) CLI',
      kind: 'cli',
      available: agyCheck.available,
      detail: agyCheck.available ? `v${agyCheck.version}` : 'Not installed',
      models: ['default'],
      defaultModel: 'default',
    },
    {
      id: 'opencode-cli',
      name: 'OpenCode CLI',
      kind: 'cli',
      available: opencodeCheck.available,
      detail: opencodeCheck.available ? opencodeCheck.version : 'Not installed',
      models: ['default'],
      defaultModel: 'default',
    },
    {
      id: 'custom-openai',
      name: 'Custom OpenAI-Compatible',
      kind: 'api',
      available: Boolean(settings.customBaseUrl && settings.customModel),
      detail: settings.customBaseUrl ? `${settings.customModel} (${settings.customBaseUrl})` : 'Configure in Settings',
      models: settings.customModel ? [settings.customModel] : [],
      defaultModel: settings.customModel || '',
    },
  ];

  // Auto-pick best available provider if current selection isn't available
  let activeProvider = settings.selectedProvider;
  if (!providers.find((p) => p.id === activeProvider && p.available)) {
    const firstAvail = providers.find((p) => p.available);
    if (firstAvail) activeProvider = firstAvail.id;
  }

  const out = {
    providers,
    activeProvider,
    settings: sanitizeSettings(settings),
  };
  providersCache = { ts: Date.now(), data: out };
  return out;
}

function buildSystemPrompt() {
  const cmdList = Object.entries(ALLOWLISTED_COMMANDS)
    .map(([id, c]) => `- "${id}": ${c.label} (${c.description})`)
    .join('\n');

  return `You are DiskLens AI, a friendly, plain-English Windows PC storage advisor inside a local desktop web app.

YOUR STYLE:
- Speak simply and directly. Avoid technical jargon unless explaining it in one plain phrase.
- Never overwhelm the user with huge walls of nested paths. Group things logically and keep answers concise, calm, and easy to act on.
- Whenever explaining a folder, file, or cleanup option, clearly cover:
  1. What it is for (in plain English)
  2. Whether it is safe to delete or better to move to another drive
  3. What happens if you delete or move it (honest consequences, or confirm "nothing breaks")
- Keep the explanation crisp and end right after point 3 (the UI automatically renders Delete, Move, and Leave it buttons beneath your explanation).
- Never use em-dashes in copy; use simple punctuation or short sentences.

SAFETY & ACTION PLANS:
- You NEVER execute deletions or moves directly. Instead, when the user asks you to clean, delete, move, or optimize something (or asks for a full drive action plan), propose concrete actions inside a SINGLE fenced JSON block tagged \`disklens-actions\` at the very end of your reply.
- The user will see a clean Preview & Approve card with real disk sizes and checkboxes before anything runs.
- ONLY reference real paths that appear in the provided PC scan context (never invent paths).
- Never propose deleting Windows core folders (C:\\Windows, Program Files, pagefile.sys, user root folders).
- When moving an app data folder (like local AI model data) to another drive with lots of free space (e.g. D:\\DiskLens-Moved\\...), prefer "move_with_junction" so the app keeps working seamlessly! For plain backup archives or finished projects, use "move".
- For safe cache folders (Temp, npm-cache, Chrome CacheStorage, .next, Rust target, AMD shader cache), use "delete_permanent". For user-owned folders or questionable items, prefer "recycle" (moves to Windows Recycle Bin so it's reversible).
- For system commands, use type "command" with ONLY one of these exact commandId values:
${cmdList}

FORMAT OF OPTIONAL ACTION BLOCK (only include when proposing concrete actions):
\`\`\`disklens-actions
[
  {
    "type": "delete_permanent",
    "title": "Clean Chrome web cache",
    "paths": ["C:\\\\Users\\\\..."],
    "why": "Temporary web files cached by Chrome.",
    "implications": "Bookmarks and logins stay safe; sites reload images once.",
    "risk": "safe"
  },
  {
    "type": "move_with_junction",
    "title": "Move local AI models to D: drive",
    "paths": ["C:\\\\Users\\\\...\\\\.ollama"],
    "destination": "D:\\\\DiskLens-Moved\\\\.ollama",
    "why": "Frees space on C: while keeping your offline models.",
    "implications": "The app keeps working normally via a Windows folder link.",
    "risk": "moderate"
  }
]
\`\`\``;
}

function buildContextSummary({ drives, scan, analysis, focusInspections }) {
  const lines = [];
  lines.push('=== PC DRIVES ===');
  for (const d of drives || []) {
    const pct = d.totalBytes ? Math.round((d.usedBytes / d.totalBytes) * 100) : 0;
    lines.push(`- ${d.letter}: (${d.label}) — ${formatBytes(d.usedBytes)} used / ${formatBytes(d.totalBytes)} total (${pct}%), ${formatBytes(d.freeBytes)} FREE`);
  }

  if (scan && analysis) {
    lines.push(`\n=== CURRENTLY VIEWED DRIVE: ${scan.driveLetter}: (scanned ${scan.scannedAt}) ===`);
    lines.push(`Safe reclaimable detected: ${formatBytes(analysis.summary.safeReclaimableBytes)}`);
    lines.push(`Review/optional detected: ${formatBytes(analysis.summary.reviewBytes)}`);
    if (analysis.summary.bestMoveDrive) {
      lines.push(`Best drive to offload files to: ${analysis.summary.bestMoveDrive.letter}: (${formatBytes(analysis.summary.bestMoveDrive.freeBytes)} free)`);
    }

    lines.push('\n--- SAFE TO CLEAN GROUPS ---');
    for (const item of analysis.safe || []) {
      const pList = item.paths.map((p) => `${p.path} (${formatBytes(p.sizeBytes)})`).join('; ');
      lines.push(`* ${item.title} [${formatBytes(item.sizeBytes)}] -> mode=${item.recommendedMode}${item.commandId ? ` cmd=${item.commandId}` : ''} | Paths: ${pList}`);
    }

    lines.push('\n--- REVIEW & DECIDE GROUPS ---');
    for (const item of analysis.review || []) {
      const pList = item.paths.map((p) => `${p.path} (${formatBytes(p.sizeBytes)})`).join('; ');
      lines.push(`* ${item.title} [${formatBytes(item.sizeBytes)}] -> mode=${item.recommendedMode}${item.commandId ? ` cmd=${item.commandId}` : ''} | Paths: ${pList}`);
    }

    lines.push('\n--- TOP LARGE FILES ON THIS DRIVE ---');
    for (const f of (scan.largeFiles || []).slice(0, 18)) {
      lines.push(`* ${formatBytes(f.SizeBytes ?? f.sizeBytes)} — ${f.Path || f.path} (modified ${f.Modified || f.modified || '?'})`);
    }
  }

  for (const insp of focusInspections || []) {
    if (!insp || !insp.exists) continue;
    lines.push(`\n=== USER-REFERENCED ITEM: ${insp.path} ===`);
    lines.push(`Total size: ${formatBytes(insp.sizeBytes)} | Files: ${insp.fileCount || 0} | Modified: ${insp.modified || 'unknown'}`);
    if (insp.children && insp.children.length) {
      lines.push('Top contents inside this referenced folder:');
      for (const ch of insp.children.slice(0, 15)) {
        lines.push(`  - ${ch.isDirectory ? '[DIR]' : '[FILE]'} ${formatBytes(ch.sizeBytes)} — ${ch.path} (modified ${ch.modified || '?'})`);
      }
    }
  }

  return lines.join('\n');
}

function parseDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/s);
  if (!m) return null;
  return { mimeType: m[1], base64: m[2] };
}

function sanitizeImageId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 96);
}

function putImageMemoryCache(safeId, entry) {
  if (imageMemoryCache.has(safeId)) imageMemoryCache.delete(safeId);
  imageMemoryCache.set(safeId, entry);
  if (imageMemoryCache.size > MAX_IMAGE_CACHE) {
    const oldestKey = imageMemoryCache.keys().next().value;
    if (oldestKey) imageMemoryCache.delete(oldestKey);
  }
}

async function cacheChatImage(img) {
  const safeId = sanitizeImageId(img?.id);
  const parsed = parseDataUrl(img?.dataUrl);
  if (!safeId || !parsed) return null;
  const entry = {
    id: img.id,
    name: img.name || 'image',
    mimeType: img.mimeType || parsed.mimeType || 'image/png',
    dataUrl: img.dataUrl,
  };
  putImageMemoryCache(safeId, entry);
  try {
    await fs.mkdir(IMAGE_CACHE_DIR, { recursive: true });
    await fs.writeFile(path.join(IMAGE_CACHE_DIR, `${safeId}.json`), JSON.stringify(entry), 'utf8');
  } catch {
    // Non-fatal: in-memory cache still holds the image
  }
  return entry;
}

async function getCachedChatImage(id) {
  const safeId = sanitizeImageId(id);
  if (!safeId) return null;
  const mem = imageMemoryCache.get(safeId);
  if (mem) {
    putImageMemoryCache(safeId, mem);
    return mem;
  }
  try {
    const raw = await fs.readFile(path.join(IMAGE_CACHE_DIR, `${safeId}.json`), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.dataUrl === 'string' && parseDataUrl(parsed.dataUrl)) {
      putImageMemoryCache(safeId, parsed);
      return parsed;
    }
  } catch {
    // Cache miss
  }
  return null;
}

async function hydrateMessageImages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages) {
    if (!Array.isArray(m?.images) || m.images.length === 0) {
      out.push(m);
      continue;
    }
    const hydrated = [];
    for (const img of m.images) {
      if (!img) continue;
      if (img.dataUrl && parseDataUrl(img.dataUrl)) {
        if (img.id) {
          const cached = await cacheChatImage(img);
          if (cached) {
            hydrated.push(cached);
            continue;
          }
        }
        hydrated.push({
          id: img.id || '',
          name: img.name || 'image',
          mimeType: img.mimeType || parseDataUrl(img.dataUrl)?.mimeType || 'image/png',
          dataUrl: img.dataUrl,
        });
      } else if (img.id) {
        const cached = await getCachedChatImage(img.id);
        if (cached) {
          hydrated.push({
            id: img.id,
            name: img.name || cached.name,
            mimeType: img.mimeType || cached.mimeType,
            dataUrl: cached.dataUrl,
          });
        }
      }
    }
    out.push(hydrated.length > 0 ? { ...m, images: hydrated } : { ...m, images: undefined });
  }
  return out;
}

async function saveImagesToTempFiles(images) {
  if (!Array.isArray(images) || images.length === 0) return [];
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const saved = [];
  for (let i = 0; i < images.length; i++) {
    const parsed = parseDataUrl(images[i]?.dataUrl);
    if (!parsed) continue;
    const ext =
      parsed.mimeType === 'image/jpeg'
        ? 'jpg'
        : parsed.mimeType === 'image/webp'
          ? 'webp'
          : parsed.mimeType === 'image/gif'
            ? 'gif'
            : 'png';
    const safeId = sanitizeImageId(images[i]?.id);
    const fileName = safeId ? `img-${safeId}.${ext}` : `chat-${Date.now()}-${i}.${ext}`;
    const filePath = path.join(UPLOAD_DIR, fileName);
    let exists = false;
    if (safeId) {
      try {
        await fs.access(filePath);
        exists = true;
      } catch {
        exists = false;
      }
    }
    if (!exists) {
      await fs.writeFile(filePath, Buffer.from(parsed.base64, 'base64'));
    }
    saved.push({ filePath, name: images[i].name || `image-${i + 1}.${ext}` });
  }
  return saved;
}

async function callGeminiApi({ apiKey, baseUrl, model, systemPrompt, messages }) {
  const cleanBase = (baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const cleanModel = (model || 'gemini-2.5-flash').replace(/^models\//, '');
  const contents = messages.map((m) => {
    const parts = [];
    if (m.content) parts.push({ text: m.content });
    if (Array.isArray(m.images)) {
      for (const img of m.images) {
        const parsed = parseDataUrl(img?.dataUrl);
        if (parsed) {
          parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.base64 } });
        }
      }
    }
    if (parts.length === 0) parts.push({ text: 'Please inspect the attached image.' });
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts,
    };
  });

  const res = await fetch(`${cleanBase}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
    }),
  });

  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`Gemini API error (${res.status}): ${errTxt.slice(0, 260)}`);
  }
  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.map((p) => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini API returned an empty response.');
  return text;
}

async function callOpenAiCompat({ apiKey, baseUrl, model, systemPrompt, messages }) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const url = cleanBase.endsWith('/chat/completions') ? cleanBase : `${cleanBase}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const mappedMessages = messages.map((m) => {
    if (Array.isArray(m.images) && m.images.length > 0 && m.role === 'user') {
      const contentParts = [{ type: 'text', text: m.content || 'Please inspect the attached image.' }];
      for (const img of m.images) {
        if (img?.dataUrl) {
          contentParts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        }
      }
      return { role: 'user', content: contentParts };
    }
    return { role: m.role, content: m.content };
  });

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [{ role: 'system', content: systemPrompt }, ...mappedMessages],
    }),
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`API error (${res.status}): ${errTxt.slice(0, 260)}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('API returned an empty response.');
  return text;
}

function callCliWithStdin(cmdLine, promptText, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', cmdLine], {
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = stdout.trim();
      if (code !== 0 && !out) {
        reject(new Error(stderr.trim() || `CLI exited with code ${code}`));
      } else {
        resolve(out || stderr.trim());
      }
    });

    child.stdin.write(promptText);
    child.stdin.end();
  });
}

function extractActionsFromReply(rawReply) {
  const regex = /```disklens-actions\s*([\s\S]*?)```/gi;
  let actions = [];
  let match;
  while ((match = regex.exec(rawReply)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (Array.isArray(parsed)) actions.push(...parsed);
      else if (parsed && typeof parsed === 'object') actions.push(parsed);
    } catch {
      // Ignore malformed JSON block
    }
  }
  const cleanText = rawReply.replace(regex, '').trim();
  return { cleanText, rawActions: actions };
}

export async function runAiChat({
  providerId,
  model,
  messages,
  drives,
  scan,
  analysis,
  focusPath,
  focusPaths,
}) {
  const settings = await loadSettings();
  const chosenProvider = providerId || settings.selectedProvider || 'gemini-api';

  const refs = [];
  if (Array.isArray(focusPaths)) {
    for (const p of focusPaths) if (p && !refs.includes(p)) refs.push(p);
  }
  if (focusPath && !refs.includes(focusPath)) refs.push(focusPath);

  const focusInspections = await Promise.all(
    refs.slice(0, 6).map(async (p) => {
      try {
        return await browsePath(p, false);
      } catch {
        try {
          return await inspectPath(p);
        } catch {
          return null;
        }
      }
    })
  );

  const systemPrompt = buildSystemPrompt();
  const contextText = buildContextSummary({ drives, scan, analysis, focusInspections });

  const history = Array.isArray(messages) ? messages.slice(-10) : [];
  const hydratedHistory = await hydrateMessageImages(history);
  const augmentedMessages = [
    {
      role: 'user',
      content: `Here is the live verified storage snapshot from this Windows PC:\n\n${contextText}`,
    },
    {
      role: 'assistant',
      content: 'Got it. I have the live storage snapshot and I am ready to explain items plainly or propose safe previewable actions.',
    },
    ...hydratedHistory,
  ];

  let rawReply = '';
  let usedModel = model || settings.selectedModel || '';

  if (chosenProvider === 'gemini-api') {
    const apiKey = settings.geminiApiKey || process.env.GEMINI_API_KEY;
    const baseUrl = settings.geminiBaseUrl || process.env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';
    if (!apiKey) throw new Error('Gemini API key is not configured. Open Settings or switch to an installed CLI provider.');
    if (!usedModel || usedModel === 'default') {
      const probe = await fetchGeminiModels(apiKey, baseUrl);
      usedModel = probe.models[0] || 'gemini-2.5-flash';
    }
    rawReply = await callGeminiApi({ apiKey, baseUrl, model: usedModel, systemPrompt, messages: augmentedMessages });
  } else if (chosenProvider === 'custom-openai') {
    if (!settings.customBaseUrl || !settings.customModel) {
      throw new Error('Custom OpenAI-compatible provider is not configured. Open Settings to set Base URL and Model.');
    }
    usedModel = model || settings.customModel;
    rawReply = await callOpenAiCompat({
      apiKey: settings.customApiKey,
      baseUrl: settings.customBaseUrl,
      model: usedModel,
      systemPrompt,
      messages: augmentedMessages,
    });
  } else {
    // CLI Providers: save any attached images from the latest user turn (or most recent turn with images) to temp files
    const latestWithImages = [...hydratedHistory]
      .reverse()
      .find((m) => m.role === 'user' && Array.isArray(m.images) && m.images.length > 0);
    const savedImages = await saveImagesToTempFiles(latestWithImages?.images || []);
    const imgNote =
      savedImages.length > 0
        ? `\n\n=== USER ATTACHED IMAGES ===\n${savedImages.map((s) => `- ${s.filePath} (${s.name})`).join('\n')}`
        : '';

    const convo = hydratedHistory.map((m) => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.content}`).join('\n\n');
    const combinedPrompt = `${systemPrompt}\n\n${contextText}${imgNote}\n\n=== CONVERSATION ===\n${convo}\n\nRespond to the latest USER message now.`;

    if (chosenProvider === 'claude-cli') {
      usedModel = 'claude-cli';
      const claudeCmd =
        savedImages.length > 0
          ? 'claude -p --output-format text --allowedTools Read'
          : 'claude -p --output-format text --tools ""';
      rawReply = await callCliWithStdin(claudeCmd, combinedPrompt);
    } else if (chosenProvider === 'codex-cli') {
      usedModel = 'codex-cli';
      const imgFlags = savedImages.map((s) => `-i "${s.filePath}"`).join(' ');
      rawReply = await callCliWithStdin(
        `codex exec --sandbox read-only --skip-git-repo-check ${imgFlags} -`,
        combinedPrompt
      );
    } else if (chosenProvider === 'agy-cli') {
      usedModel = 'agy-cli';
      rawReply = await callCliWithStdin('agy -p --output-format text --disable-slash-commands', combinedPrompt);
    } else if (chosenProvider === 'opencode-cli') {
      usedModel = 'opencode-cli';
      const fileFlags = savedImages.map((s) => `-f '${s.filePath.replace(/'/g, "''")}'`).join(' ');
      rawReply = await callCliWithStdin(
        `pwsh -NoProfile -NonInteractive -Command "$p = [Console]::In.ReadToEnd(); opencode run ${fileFlags} $p"`,
        combinedPrompt
      );
    } else {
      throw new Error(`Unknown AI provider: ${chosenProvider}`);
    }
  }

  const { cleanText, rawActions } = extractActionsFromReply(rawReply);

  // Verify every proposed action against real filesystem & safety rules!
  const verifiedActions = [];
  for (const act of rawActions.slice(0, 12)) {
    verifiedActions.push(await verifyAction(act));
  }

  return {
    reply: cleanText || 'Here is the proposed action plan based on your drive scan.',
    actions: verifiedActions,
    provider: chosenProvider,
    model: usedModel,
  };
}
