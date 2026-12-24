# DiskLens

A fast, lightweight, local-first Windows disk space analyzer and AI cleanup assistant. DiskLens scans your fixed drives in seconds, visualizes what is using your storage in plain English, and lets you ask an AI assistant about any folder or file—with a mandatory **Preview & Approve** gate before anything is deleted or moved.

## Features

- **Fast Multi-Threaded Windows Drive Scanner:** Uses Win32 `FindFirstFileExW` via PowerShell/C# to scan a full drive in ~20–30 seconds, skipping cloud placeholders (`OneDrive` offline files) and adjusting for NTFS hardlinks (such as Microsoft Edge).
- **Clear Visual Breakdown:**
  - Interactive storage donut chart and category filters.
  - **Smart cleanup** grouped into **Safe**, **Your choice**, and **Protected**, explaining in plain English what each allocation is and what happens if removed.
  - **Visual block map** (squarified treemap) with subfolder previews, hover detail cards, drill-down zooming, and one-click `@ Ref` pinning.
  - **Folders & files** instant cached explorer with live search and largest-files list.
- **Auto-Detected Multi-Provider AI Assistant:** Automatically detects and switches between installed AI tools and APIs on your PC:
  - **Gemini API** (via `GEMINI_API_KEY` + optional `GOOGLE_GEMINI_BASE_URL`)
  - **Claude Code CLI** (`claude`)
  - **Codex CLI** (`codex`)
  - **Antigravity CLI** (`agy`)
  - **OpenCode CLI** (`opencode`)
  - **Custom OpenAI-Compatible** endpoints (Ollama, LM Studio, vLLM, etc.)
- **`@` Mention Autocomplete & Image Uploads:** Type `@` in chat to reference any folder or file on the active drive, or paste/drop screenshots for multimodal analysis.
- **Safe by Design:**
  - **Preview & Approve:** AI never executes deletions or moves automatically—every proposed action is verified against disk sizes and shown with checkboxes, impact summary, and **Leave it** / **Approve & run** controls.
  - **Protected Path Guard:** Critical OS and root directories (`C:\Windows`, `Program Files`, `pagefile.sys`, `System Volume Information`, user root folders, etc.) are blocked from deletion or modification.
  - **Smart App Moves:** Offload large app folders to another drive with an NTFS junction (`New-Item -ItemType Junction`) so installed apps keep working transparently.
  - **Localhost-Only Security:** Server binds exclusively to `127.0.0.1:4310` with strict `Host`, `Origin`, `Sec-Fetch-Site`, and JSON `Content-Type` checks to block cross-site requests and DNS rebinding.
- **Ultra-Low Wire Overhead:** Pre-compressed Brotli/gzip assets, Preact bundle with lazy-loaded views, `ETag`/`304` caching, WebP image compression, and server-side image ID hydration on follow-up turns.

## Requirements

- **Windows 10 / 11**
- **Node.js 20+**
- **PowerShell 7 (`pwsh`)**
- At least one AI backend (`GEMINI_API_KEY`, an installed CLI like `claude` / `codex` / `opencode` / `agy`, or a local OpenAI-compatible server like Ollama).

## Quick Start

```powershell
git clone https://github.com/Wishmeh/disklens.git
cd disklens
npm install
npm run build
```

### Launch Like a Native Desktop App

Double-click **`Launch DiskLens.vbs`** (no console window) or **`Launch DiskLens.bat`**. This starts the local server in the background and opens DiskLens in a standalone Edge/Chrome app window.

### Or Run in Terminal

```powershell
npm start
# Open http://127.0.0.1:4310
```

For frontend development with hot reload:

```powershell
# Terminal 1
npm run dev:server

# Terminal 2
npm run dev:client
```

## Configuration & Privacy

- All runtime data (drive scans, settings, activity logs, and uploaded chat images) is stored locally inside `.disklens-cache/`, which is excluded by `.gitignore`.
- Set `GEMINI_API_KEY` (and optionally `GOOGLE_GEMINI_BASE_URL`) as environment variables, or configure providers directly inside the **Settings** drawer.
- Set `DISKLENS_PORT` to override the default port (`4310`).

## License

[MIT](./LICENSE)
