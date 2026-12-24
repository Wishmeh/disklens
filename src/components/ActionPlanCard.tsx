import { Check, ChevronDown, ChevronUp, Loader2, MessageSquare, Play, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { api, formatBytes } from '../api';
import type { ActionExecutionResult, DriveInfo, ProposedAction } from '../types';

interface ActionPlanCardProps {
  actions: ProposedAction[];
  onAskMore: (action: ProposedAction) => void;
  onExecuted: (drives: DriveInfo[], totalFreedBytes: number) => void;
}

const MODE_LABELS: Record<string, string> = {
  recycle: 'Move to Windows Recycle Bin (reversible)',
  delete_permanent: 'Clean temporary/cache files permanently',
  move: 'Move to another drive',
  move_with_junction: 'Move to another drive + keep app working via link',
  command: 'Run built-in cleanup command',
  open_explorer: 'Open in File Explorer',
};

export function ActionPlanCard({ actions, onAskMore, onExecuted }: ActionPlanCardProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(actions.filter((a) => a.status === 'ready').map((a) => a.id))
  );
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [runningId, setRunningId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ActionExecutionResult>>({});
  const [dismissed, setDismissed] = useState(false);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const readySelected = actions.filter(
    (a) => a.status === 'ready' && selectedIds.has(a.id) && !results[a.id]?.ok
  );
  const anyExecuted = Object.values(results).some((r) => r.ok);
  const selectedTotalBytes = readySelected.reduce((s, a) => s + (a.verifiedSizeBytes || 0), 0);

  async function handleRunSelected() {
    if (readySelected.length === 0 || runningId) return;
    let totalFreed = 0;
    let latestDrives: DriveInfo[] | null = null;

    for (const act of readySelected) {
      setRunningId(act.id);
      try {
        const res = await api.executeAction(act);
        setResults((prev) => ({ ...prev, [act.id]: res.result }));
        if (res.result.ok) {
          totalFreed += res.result.freedBytes || 0;
        }
        if (res.drives) latestDrives = res.drives;
      } catch (err) {
        setResults((prev) => ({
          ...prev,
          [act.id]: { ok: false, freedBytes: 0, error: err instanceof Error ? err.message : 'Execution failed' },
        }));
      }
    }

    setRunningId(null);
    if (latestDrives) {
      onExecuted(latestDrives, totalFreed);
    }
  }

  if (dismissed) {
    return (
      <div className="decision-resolved">
        <span>
          <Check size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
          Left untouched. Nothing was changed.
        </span>
        <button type="button" className="ref-clear-btn" onClick={() => setDismissed(false)}>
          Reopen options
        </button>
      </div>
    );
  }

  return (
    <div className="plan-panel">
      <div className="plan-panel-header">
        <span>Preview &amp; approve plan ({actions.length} step{actions.length === 1 ? '' : 's'})</span>
        <span className="num" style={{ color: 'var(--safe)' }}>
          {selectedTotalBytes > 0 ? `~${formatBytes(selectedTotalBytes)} selected` : 'Review before running'}
        </span>
      </div>

      {actions.map((act) => {
        const res = results[act.id];
        const isDone = Boolean(res?.ok);
        const isRunning = runningId === act.id;
        const isExpanded = expandedIds.has(act.id);

        return (
          <div key={act.id} className="plan-item">
            <input
              type="checkbox"
              checked={selectedIds.has(act.id)}
              disabled={act.status !== 'ready' || isDone || Boolean(runningId)}
              onChange={() => toggleSelect(act.id)}
              aria-label={`Select ${act.title}`}
            />

            <div className="plan-item-body">
              <div className="plan-item-head">
                <span className="plan-item-title">{act.title}</span>
                {act.verifiedSizeBytes > 0 && (
                  <span className="plan-item-size num">{formatBytes(act.verifiedSizeBytes)}</span>
                )}
              </div>

              <div className="plan-item-mode">
                {MODE_LABELS[act.type] || act.type}
                {act.destination ? ` → ${act.destination}` : ''}
              </div>

              {act.implications && (
                <div className="plan-item-impact">
                  <strong>Impact:</strong> {act.implications}
                </div>
              )}

              {act.status !== 'ready' && (
                <div className="plan-item-blocked">
                  <ShieldAlert size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                  {act.blockedReason || 'Cannot run this action.'}
                </div>
              )}

              {act.paths.length > 0 && isExpanded && (
                <div className="plan-item-paths">
                  {act.paths.map((p) => (
                    <div key={p.path}>
                      {p.path} {p.exists ? `(${formatBytes(p.sizeBytes)})` : '(not found)'}
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ height: 28, padding: '0 8px' }}
                  onClick={() => onAskMore(act)}
                  disabled={Boolean(runningId)}
                >
                  <MessageSquare size={13} />
                  Ask AI more
                </button>

                {act.paths.length > 0 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ height: 28, padding: '0 8px' }}
                    onClick={() => toggleExpand(act.id)}
                  >
                    {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    {isExpanded ? 'Hide paths' : `Paths (${act.paths.length})`}
                  </button>
                )}
              </div>

              {isRunning && (
                <div
                  className="plan-item-result"
                  style={{
                    background: 'var(--accent-soft)',
                    color: 'var(--accent)',
                    borderColor: 'var(--accent-border)',
                  }}
                >
                  <Loader2 size={14} className="spin" style={{ verticalAlign: '-2px', marginRight: 6 }} />
                  Running...
                </div>
              )}

              {res && (
                <div className={`plan-item-result ${res.ok ? '' : 'err'}`}>
                  {res.ok ? (
                    <>
                      <Check size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                      Done{res.freedBytes > 0 ? `, freed ${formatBytes(res.freedBytes)}` : ''}.{' '}
                      {res.details?.[0] || ''}
                      {res.warnings?.length ? ` (${res.warnings[0]})` : ''}
                    </>
                  ) : (
                    <>Failed: {res.error || 'Unknown error'}</>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}

      <div className="plan-footer">
        <span style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-secondary)' }}>
          Nothing runs until you approve.
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {!anyExecuted && !runningId && (
            <button type="button" className="btn-secondary" onClick={() => setDismissed(true)}>
              Leave it
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={readySelected.length === 0 || Boolean(runningId)}
            onClick={handleRunSelected}
          >
            {runningId ? <Loader2 size={15} className="spin" /> : <Play size={14} />}
            {runningId
              ? 'Running...'
              : readySelected.length === 0
                ? 'Completed'
                : `Approve & run (${readySelected.length})`}
          </button>
        </div>
      </div>
    </div>
  );
}

export default ActionPlanCard;
