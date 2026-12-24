import { CheckCircle2, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, formatBytes, formatRelativeTime } from '../api';
import type { ActivityEntry, AiProviderInfo, AppSettings } from '../types';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  providers: AiProviderInfo[];
  activeProvider: string;
  selectedModel: string;
  settings: AppSettings | null;
  onRefreshProviders: () => Promise<void>;
  onSaved: (providerId: string, model: string, settings: AppSettings) => void;
}

export function SettingsDrawer({
  open,
  onClose,
  providers,
  activeProvider,
  selectedModel,
  settings,
  onRefreshProviders,
  onSaved,
}: SettingsDrawerProps) {
  const [tab, setTab] = useState<'providers' | 'activity'>('providers');
  const [providerId, setProviderId] = useState(activeProvider);
  const [model, setModel] = useState(selectedModel);
  const [geminiBaseUrl, setGeminiBaseUrl] = useState(settings?.geminiBaseUrl || '');
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState(settings?.customBaseUrl || '');
  const [customApiKey, setCustomApiKey] = useState('');
  const [customModel, setCustomModel] = useState(settings?.customModel || '');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');
  const [activity, setActivity] = useState<ActivityEntry[]>([]);

  useEffect(() => {
    setProviderId(activeProvider);
    setModel(selectedModel);
    if (settings) {
      setGeminiBaseUrl(settings.geminiBaseUrl || '');
      setCustomBaseUrl(settings.customBaseUrl || '');
      setCustomModel(settings.customModel || '');
    }
  }, [activeProvider, selectedModel, settings, open]);

  useEffect(() => {
    if (open && tab === 'activity') {
      api
        .getActivity()
        .then((r) => setActivity(r.log || []))
        .catch(() => {});
    }
  }, [open, tab]);

  if (!open) return null;

  const currentProviderObj = providers.find((p) => p.id === providerId);

  async function handleSave() {
    setSaving(true);
    setSavedMsg('');
    try {
      const payload: Record<string, unknown> = {
        selectedProvider: providerId,
        selectedModel: model,
        geminiBaseUrl: geminiBaseUrl.trim(),
        customBaseUrl: customBaseUrl.trim(),
        customModel: customModel.trim(),
      };
      if (geminiApiKey.trim()) payload.geminiApiKey = geminiApiKey.trim();
      if (customApiKey.trim()) payload.customApiKey = customApiKey.trim();

      const res = await api.saveSettings(payload);
      setGeminiApiKey('');
      setCustomApiKey('');
      await onRefreshProviders();
      onSaved(providerId, model, res.settings);
      setSavedMsg('Saved');
      setTimeout(() => setSavedMsg(''), 2000);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer-panel" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Settings">
        <div className="drawer-head">
          <h2 style={{ margin: 0, fontSize: 'var(--text-heading)', fontWeight: 700 }}>Settings &amp; activity</h2>
          <button type="button" className="btn-icon" onClick={onClose} aria-label="Close settings">
            <X size={18} />
          </button>
        </div>

        <div style={{ padding: '12px 22px 0' }}>
          <div className="segmented" style={{ width: '100%' }}>
            <button
              type="button"
              className={`segmented-btn ${tab === 'providers' ? 'active' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => setTab('providers')}
            >
              AI providers
            </button>
            <button
              type="button"
              className={`segmented-btn ${tab === 'activity' ? 'active' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => setTab('activity')}
            >
              Activity log
            </button>
          </div>
        </div>

        {tab === 'providers' ? (
          <div className="drawer-body">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                <span className="field-label">Detected on this PC</span>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={async () => {
                    setRefreshing(true);
                    await onRefreshProviders();
                    setRefreshing(false);
                  }}
                >
                  <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
                  Re-detect
                </button>
              </div>

              <div className="surface-sheet">
                {providers.map((p) => (
                  <label key={p.id} className="provider-row" style={{ cursor: 'pointer' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="radio"
                        name="ai-provider"
                        checked={providerId === p.id}
                        onChange={() => {
                          setProviderId(p.id);
                          setModel(p.defaultModel || '');
                        }}
                      />
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>{p.name}</div>
                        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-secondary)' }}>{p.detail}</div>
                      </div>
                    </div>
                    <span
                      style={{
                        fontSize: 'var(--text-sm)',
                        fontWeight: 600,
                        color: p.available ? 'var(--safe)' : 'var(--ink-muted)',
                      }}
                    >
                      {p.available ? 'Ready' : 'Unavailable'}
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {providerId === 'gemini-api' && (
              <>
                <div className="field-group">
                  <label className="field-label" htmlFor="gemini-model-select">
                    Gemini model
                  </label>
                  <select
                    id="gemini-model-select"
                    className="field-input"
                    value={model || currentProviderObj?.defaultModel || ''}
                    onChange={(e) => setModel(e.target.value)}
                  >
                    {(currentProviderObj?.models || ['gemini-2.5-flash']).map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="gemini-base-url">
                    Gemini base URL
                  </label>
                  <input
                    id="gemini-base-url"
                    className="field-input mono"
                    value={geminiBaseUrl}
                    onChange={(e) => setGeminiBaseUrl(e.target.value)}
                    placeholder="https://generativelanguage.googleapis.com"
                  />
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="gemini-key-input">
                    Gemini API key override{' '}
                    <span style={{ fontWeight: 400, color: 'var(--ink-secondary)' }}>
                      ({settings?.hasGeminiEnvKey ? 'using PC env key by default' : 'none in env'})
                    </span>
                  </label>
                  <input
                    id="gemini-key-input"
                    type="password"
                    className="field-input"
                    value={geminiApiKey}
                    onChange={(e) => setGeminiApiKey(e.target.value)}
                    placeholder={settings?.hasGeminiCustomKey ? 'Saved (leave blank to keep)' : 'Optional override key'}
                  />
                </div>
              </>
            )}

            {providerId === 'custom-openai' && (
              <>
                <div className="field-group">
                  <label className="field-label" htmlFor="custom-base-url">
                    OpenAI-compatible Base URL (e.g. Ollama / LM Studio)
                  </label>
                  <input
                    id="custom-base-url"
                    className="field-input mono"
                    value={customBaseUrl}
                    onChange={(e) => setCustomBaseUrl(e.target.value)}
                    placeholder="http://127.0.0.1:11434/v1"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="custom-model">
                    Model name
                  </label>
                  <input
                    id="custom-model"
                    className="field-input mono"
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    placeholder="qwen3:8b or gpt-4o-mini"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="custom-key">
                    API key (optional for local servers)
                  </label>
                  <input
                    id="custom-key"
                    type="password"
                    className="field-input"
                    value={customApiKey}
                    onChange={(e) => setCustomApiKey(e.target.value)}
                    placeholder={settings?.hasCustomApiKey ? 'Saved (leave blank to keep)' : 'Optional API key'}
                  />
                </div>
              </>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <button type="button" className="btn-primary" onClick={handleSave} disabled={saving}>
                {saving ? 'Saving...' : 'Save preferences'}
              </button>
              {savedMsg && (
                <span style={{ fontSize: 'var(--text-sm)', color: 'var(--safe)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <CheckCircle2 size={15} /> {savedMsg}
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="drawer-body">
            {activity.length === 0 ? (
              <p style={{ color: 'var(--ink-secondary)', fontSize: 'var(--text-body)' }}>
                No cleanup or move actions have been executed yet. Everything you approve will be logged here.
              </p>
            ) : (
              <div className="surface-sheet">
                {activity.map((entry, idx) => (
                  <div key={`${entry.timestamp}-${idx}`} className="insight-row" style={{ padding: '14px 16px' }}>
                    <div className="insight-top">
                      <span style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>{entry.title}</span>
                      <span
                        className="num"
                        style={{
                          fontSize: 'var(--text-sm)',
                          fontWeight: 600,
                          color: entry.ok ? 'var(--safe)' : 'var(--danger)',
                        }}
                      >
                        {entry.ok
                          ? entry.freedBytes > 0
                            ? `Freed ${formatBytes(entry.freedBytes)}`
                            : 'Completed'
                          : 'Failed'}
                      </span>
                    </div>
                    <div style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-muted)', marginTop: 2 }}>
                      {formatRelativeTime(entry.timestamp)}
                    </div>
                    {entry.details?.[0] && (
                      <div style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-secondary)', marginTop: 4 }}>
                        {entry.details[0]}
                      </div>
                    )}
                    {entry.error && (
                      <div style={{ fontSize: 'var(--text-sm)', color: 'var(--danger)', marginTop: 4 }}>
                        {entry.error}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default SettingsDrawer;
