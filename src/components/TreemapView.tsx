import { AtSign, ExternalLink, File, Folder, FolderOpen, MoveRight, Sparkles, Trash2 } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, formatBytes } from '../api';
import { computeSquarifiedTreemap, pickTreemapColor, type TreemapInput, type TreemapRect } from '../treemap';
import type { ChatRef, InspectedChild } from '../types';
import { isProtectedPath } from '../utils';

interface TreemapViewProps {
  driveLetter: string;
  bestMoveDrive: string | null;
  attachedRefPaths: Set<string>;
  onAddRef: (ref: ChatRef, askImmediately?: boolean) => void;
  onQueueAction: (action: Record<string, unknown>) => void;
}

export function TreemapView({
  driveLetter,
  bestMoveDrive,
  attachedRefPaths,
  onAddRef,
  onQueueAction,
}: TreemapViewProps) {
  const rootPath = `${driveLetter}:\\`;
  const [currentPath, setCurrentPath] = useState(rootPath);
  const [children, setChildren] = useState<InspectedChild[]>([]);
  const [currentTotalBytes, setCurrentTotalBytes] = useState(0);
  const [loading, setLoading] = useState(false);
  const [hoveredPath, setHoveredPath] = useState<string | null>(null);
  const [hoveredFromMap, setHoveredFromMap] = useState(false);
  const [selected, setSelected] = useState<{
    path: string;
    name: string;
    sizeBytes: number;
    isDirectory: boolean;
  } | null>(null);

  const hideTimerRef = useRef<number | null>(null);

  const cancelHideHover = () => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const scheduleHideHover = () => {
    cancelHideHover();
    hideTimerRef.current = window.setTimeout(() => {
      setHoveredPath(null);
      setHoveredFromMap(false);
      hideTimerRef.current = null;
    }, 200);
  };

  useEffect(() => {
    return () => cancelHideHover();
  }, []);

  useEffect(() => {
    cancelHideHover();
    setCurrentPath(`${driveLetter}:\\`);
    setSelected(null);
    setHoveredPath(null);
    setHoveredFromMap(false);
  }, [driveLetter]);

  // Instant browse backed by in-memory client cache + cached server scan
  useEffect(() => {
    let cancelled = false;
    const applyRes = (res: { children?: InspectedChild[]; sizeBytes?: number }) => {
      const list = (res.children || []).filter((c) => c.sizeBytes > 0);
      setChildren(list);
      setCurrentTotalBytes(res.sizeBytes || list.reduce((s, x) => s + x.sizeBytes, 0));
      setSelected(
        list[0]
          ? {
              path: list[0].path,
              name: list[0].name,
              sizeBytes: list[0].sizeBytes,
              isDirectory: list[0].isDirectory,
            }
          : null
      );
    };

    const cached = api.getCachedBrowse(currentPath);
    if (cached) {
      applyRes(cached);
      setLoading(false);
      return;
    }

    setLoading(true);
    api
      .browsePath(currentPath, false)
      .then((res) => {
        if (cancelled) return;
        applyRes(res);
      })
      .catch(() => {
        if (!cancelled) {
          setChildren([]);
          setSelected(null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentPath]);

  const treemapInputs = useMemo<TreemapInput[]>(() => {
    return children.slice(0, 22).map((item, idx) => ({
      id: item.path,
      name: item.name,
      path: item.path,
      value: item.sizeBytes,
      isDirectory: item.isDirectory,
      fileCount: item.fileCount,
      modified: item.modified,
      topSubs: item.topSubs,
      color: pickTreemapColor(idx, item.path),
    }));
  }, [children]);

  const rects = useMemo(() => computeSquarifiedTreemap(treemapInputs, 100, 100), [treemapInputs]);

  const breadcrumbs = useMemo(() => {
    const clean = currentPath.replace(/\\+$/, '');
    const parts = clean.split('\\').filter(Boolean);
    return parts.map((part, i) => ({
      label: i === 0 ? `${part}\\` : part,
      path: i === 0 ? `${part}\\` : parts.slice(0, i + 1).join('\\'),
    }));
  }, [currentPath]);

  const hoveredRect: TreemapRect | null = useMemo(() => {
    if (!hoveredFromMap || !hoveredPath) return null;
    return rects.find((r) => r.path === hoveredPath) || null;
  }, [hoveredFromMap, hoveredPath, rects]);

  // Show stylized interactive hover card on EVERY block (big, medium, small, and tiny)
  const showHoverCard = Boolean(hoveredRect);

  // Smart positioning so the hover card stays inside bounds and effortless to reach on all block sizes
  const hoverCardStyle = useMemo<CSSProperties>(() => {
    if (!hoveredRect) return {};

    // Huge block with plenty of open interior space: float cleanly in its open center
    if (hoveredRect.w >= 46 && hoveredRect.h >= 52) {
      return {
        left: `${Math.max(2, hoveredRect.x + 3)}%`,
        top: `${Math.min(40, hoveredRect.y + 15)}%`,
      };
    }

    const centerX = hoveredRect.x + hoveredRect.w / 2;
    const centerY = hoveredRect.y + hoveredRect.h / 2;
    const placeLeft = centerX > 50;
    const placeAbove = centerY > 56;

    const style: CSSProperties = {};
    if (placeLeft) {
      style.right = `${Math.max(2, Math.min(46, 100 - hoveredRect.x + 0.8))}%`;
    } else if (hoveredRect.x + hoveredRect.w > 48) {
      // Wide left-side block: anchor on the right side without clipping
      style.right = '2%';
    } else {
      style.left = `${Math.max(2, Math.min(46, hoveredRect.x + hoveredRect.w + 0.8))}%`;
    }

    if (placeAbove) {
      style.bottom = `${Math.max(2, Math.min(54, 100 - (hoveredRect.y + hoveredRect.h)))}%`;
    } else {
      style.top = `${Math.max(2, Math.min(54, hoveredRect.y))}%`;
    }
    return style;
  }, [hoveredRect]);

  const canModifySelected = selected ? !isProtectedPath(selected.path) : false;
  const isSelectedRefd = selected ? attachedRefPaths.has(selected.path.toLowerCase()) : false;
  const isHoveredRefd = hoveredRect ? attachedRefPaths.has(hoveredRect.path.toLowerCase()) : false;

  return (
    <div className="surface-sheet">
      <div className="sheet-header">
        <div>
          <h2 className="sheet-title">Visual block map</h2>
          <p className="sheet-desc">
            Blocks are sized by disk space. Hover any block for full details and <strong>@ Ref</strong>, or double-click
            a folder to zoom in.
          </p>
        </div>
        <span className="num" style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--ink-secondary)' }}>
          {formatBytes(currentTotalBytes)}
        </span>
      </div>

      <div className="treemap-wrap">
        <div className="breadcrumbs" aria-label="Folder path">
          {breadcrumbs.map((b, idx) => (
            <span key={b.path} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {idx > 0 && <span style={{ color: 'var(--ink-muted)' }}>/</span>}
              <button
                type="button"
                className="crumb-btn"
                onClick={() => {
                  cancelHideHover();
                  setHoveredPath(null);
                  setHoveredFromMap(false);
                  setCurrentPath(b.path);
                }}
              >
                {b.label}
              </button>
            </span>
          ))}
        </div>

        {loading ? (
          <div style={{ padding: 48, textAlign: 'center', color: 'var(--ink-secondary)', fontSize: 'var(--text-sm)' }}>
            Loading block map...
          </div>
        ) : children.length === 0 ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-secondary)', fontSize: 'var(--text-sm)' }}>
            No large folders or files inside this location.
          </div>
        ) : (
          <div className="blockmap-layout">
            {/* Primary Interactive Squarified Block Map with Interactive Hover Card */}
            <div className="treemap-stage" onMouseLeave={scheduleHideHover}>
              <div className="treemap-canvas">
                {rects.map((r) => {
                  const isSelected = selected?.path === r.path;
                  const isHovered = hoveredPath === r.path;
                  const isRefd = attachedRefPaths.has(r.path.toLowerCase());
                  const pct =
                    currentTotalBytes > 0 ? Math.round((r.value / currentTotalBytes) * 1000) / 10 : 0;
                  const isCompact = r.w < 19 || r.h < 19;
                  const showTitle = r.w >= 9 && r.h >= 10;
                  const showSize = r.w >= 12 && r.h >= 18;
                  const subs =
                    r.isDirectory && r.w >= 26 && r.h >= 34 ? (r.topSubs || []).slice(0, 3) : [];

                  // Smart zero-overlap placement for @ Ref pill:
                  // - Huge blocks with bottom subfolder preview -> top-right (label padded so it never collides)
                  // - Medium & smaller blocks without bottom preview -> bottom-right (100% open space below top-left text!)
                  // - Very tiny blocks -> @ Ref lives inside the interactive floating hover card!
                  const refPlacement: 'top' | 'bottom' | 'none' =
                    subs.length > 0
                      ? 'top'
                      : r.w >= 13 && r.h >= 12
                        ? 'bottom'
                        : 'none';
                  const refPillVisible = refPlacement !== 'none' && (isHovered || isSelected || isRefd);

                  return (
                    <div
                      key={r.id}
                      role="button"
                      tabIndex={0}
                      className={`treemap-cell ${isCompact ? 'compact' : ''} ${isSelected ? 'selected' : ''} ${isHovered ? 'hovered' : ''}`}
                      style={{
                        left: `${r.x}%`,
                        top: `${r.y}%`,
                        width: `${r.w}%`,
                        height: `${r.h}%`,
                        backgroundColor: r.color,
                      }}
                      onMouseEnter={() => {
                        cancelHideHover();
                        setHoveredPath(r.path);
                        setHoveredFromMap(true);
                      }}
                      onClick={() =>
                        setSelected({
                          path: r.path,
                          name: r.name,
                          sizeBytes: r.value,
                          isDirectory: r.isDirectory,
                        })
                      }
                      onDoubleClick={() => {
                        if (r.isDirectory) {
                          cancelHideHover();
                          setHoveredPath(null);
                          setHoveredFromMap(false);
                          setCurrentPath(r.path);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && r.isDirectory) {
                          setCurrentPath(r.path);
                        }
                      }}
                    >
                      {/* Fixed-flow content: never shifts on hover and never collides with @ Ref */}
                      {showTitle && (
                        <div className={`treemap-label ${refPlacement === 'top' ? 'pad-top-ref' : ''}`}>
                          {r.name}
                        </div>
                      )}

                      {showSize && (
                        <div className="treemap-size num">
                          {formatBytes(r.value)}
                          {r.w >= 16 ? ` · ${pct}%` : ''}
                        </div>
                      )}

                      {subs.length > 0 && (
                        <div className="treemap-sub-preview">
                          {subs.map((s) => (
                            <div key={s.name} className="treemap-sub-item">
                              <span>{s.name}</span>
                              <span className="num">{formatBytes(s.sizeBytes)}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Zero-shift, zero-overlap @ Ref pill */}
                      {refPlacement !== 'none' && (
                        <button
                          type="button"
                          className={`treemap-ref-pill pos-${refPlacement} ${isCompact ? 'mini' : ''} ${refPillVisible ? 'visible' : ''} ${isRefd ? 'active' : ''}`}
                          tabIndex={refPillVisible ? 0 : -1}
                          title="Pin this item as a reference in the AI chat"
                          onClick={(e) => {
                            e.stopPropagation();
                            onAddRef({
                              path: r.path,
                              name: r.name,
                              sizeBytes: r.value,
                              isDirectory: r.isDirectory,
                            });
                          }}
                        >
                          <AtSign size={10} />
                          {isRefd ? 'In chat' : 'Ref'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Interactive stylized floating hover card for smaller / truncated blocks */}
              {showHoverCard && hoveredRect && (
                <div
                  className="treemap-hover-card"
                  style={hoverCardStyle}
                  role="dialog"
                  aria-label={`Details for ${hoveredRect.name}`}
                  onMouseEnter={cancelHideHover}
                  onMouseLeave={scheduleHideHover}
                >
                  <div className="thc-top">
                    <div className="thc-title-wrap">
                      <span className="thc-dot" style={{ backgroundColor: hoveredRect.color }} />
                      {hoveredRect.isDirectory ? <Folder size={14} color="#93C5FD" /> : <File size={14} color="#CBD5E1" />}
                      <span className="thc-name">{hoveredRect.name}</span>
                    </div>
                    <span className="thc-size num">{formatBytes(hoveredRect.value)}</span>
                  </div>

                  <div className="thc-meta num">
                    <span>
                      {currentTotalBytes > 0
                        ? `${Math.round((hoveredRect.value / currentTotalBytes) * 1000) / 10}% of view`
                        : ''}
                    </span>
                    {hoveredRect.fileCount && hoveredRect.isDirectory ? (
                      <span>{hoveredRect.fileCount.toLocaleString()} files</span>
                    ) : null}
                    {hoveredRect.modified ? <span>{hoveredRect.modified.slice(0, 10)}</span> : null}
                  </div>

                  <div className="thc-path mono">{hoveredRect.path}</div>

                  {hoveredRect.isDirectory && (hoveredRect.topSubs?.length || 0) > 0 && (
                    <div className="thc-subs">
                      {(hoveredRect.topSubs || []).slice(0, 3).map((sub) => {
                        const subPct = Math.max(
                          4,
                          Math.min(100, Math.round((sub.sizeBytes / Math.max(1, hoveredRect.value)) * 100))
                        );
                        return (
                          <div key={sub.name} className="thc-sub-row">
                            <span className="thc-sub-name">{sub.name}</span>
                            <div className="thc-sub-bar">
                              <div
                                className="thc-sub-fill"
                                style={{ width: `${subPct}%`, backgroundColor: hoveredRect.color }}
                              />
                            </div>
                            <span className="thc-sub-size num">{formatBytes(sub.sizeBytes)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Directly clickable quick actions inside hover card (works for even the tiniest blocks!) */}
                  <div className="thc-actions">
                    <button
                      type="button"
                      className={`thc-btn ${isHoveredRefd ? 'active' : ''}`}
                      onClick={() =>
                        onAddRef({
                          path: hoveredRect.path,
                          name: hoveredRect.name,
                          sizeBytes: hoveredRect.value,
                          isDirectory: hoveredRect.isDirectory,
                        })
                      }
                    >
                      <AtSign size={12} />
                      {isHoveredRefd ? 'In chat' : 'Ref'}
                    </button>

                    <button
                      type="button"
                      className="thc-btn primary"
                      onClick={() => {
                        cancelHideHover();
                        setHoveredPath(null);
                        setHoveredFromMap(false);
                        onAddRef(
                          {
                            path: hoveredRect.path,
                            name: hoveredRect.name,
                            sizeBytes: hoveredRect.value,
                            isDirectory: hoveredRect.isDirectory,
                          },
                          true
                        );
                      }}
                    >
                      <Sparkles size={12} />
                      Explain
                    </button>

                    {hoveredRect.isDirectory && (
                      <button
                        type="button"
                        className="thc-btn"
                        onClick={() => {
                          cancelHideHover();
                          setHoveredPath(null);
                          setHoveredFromMap(false);
                          setCurrentPath(hoveredRect.path);
                        }}
                      >
                        <FolderOpen size={12} />
                        Zoom
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Synchronized Compact Ranked List with 1-Click @ Ref */}
            <div className="blockmap-side-list">
              <div className="sunburst-list-head">
                <span>Breakdown in {breadcrumbs[breadcrumbs.length - 1]?.label}</span>
                <span>{children.length} items</span>
              </div>
              {children.slice(0, 14).map((ch, idx) => {
                const isSel = selected?.path === ch.path;
                const isHov = hoveredPath === ch.path;
                const isRefd = attachedRefPaths.has(ch.path.toLowerCase());
                const pct =
                  currentTotalBytes > 0 ? Math.max(2, (ch.sizeBytes / currentTotalBytes) * 100) : 0;
                const col = pickTreemapColor(idx, ch.path);
                return (
                  <div
                    key={ch.path}
                    className={`sunburst-row ${isSel || isHov ? 'selected' : ''}`}
                    onMouseEnter={() => {
                      cancelHideHover();
                      setHoveredPath(ch.path);
                      setHoveredFromMap(false);
                    }}
                    onMouseLeave={() => setHoveredPath(null)}
                    onClick={() =>
                      setSelected({
                        path: ch.path,
                        name: ch.name,
                        sizeBytes: ch.sizeBytes,
                        isDirectory: ch.isDirectory,
                      })
                    }
                    onDoubleClick={() => {
                      if (ch.isDirectory) setCurrentPath(ch.path);
                    }}
                  >
                    <div className="sunburst-row-main">
                      <span className="legend-dot" style={{ backgroundColor: col }} />
                      {ch.isDirectory ? <Folder size={14} color={col} /> : <File size={14} color="#64748B" />}
                      <span className="sunburst-row-name" title={ch.path}>
                        {ch.name}
                      </span>
                      <span className="sunburst-row-size num">{formatBytes(ch.sizeBytes)}</span>
                    </div>
                    <div className="sunburst-row-bottom">
                      <div className="mini-track">
                        <div
                          className="mini-fill"
                          style={{ width: `${Math.min(100, pct)}%`, backgroundColor: col }}
                        />
                      </div>
                      <button
                        type="button"
                        className={`ref-chip-btn ${isRefd ? 'active' : ''}`}
                        title="Reference this item in the AI chat"
                        onClick={(e) => {
                          e.stopPropagation();
                          onAddRef({
                            path: ch.path,
                            name: ch.name,
                            sizeBytes: ch.sizeBytes,
                            isDirectory: ch.isDirectory,
                          });
                        }}
                      >
                        <AtSign size={12} />
                        {isRefd ? 'In chat' : 'Ref'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Selected block action bar */}
        {selected && (
          <div className="treemap-inspector">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontWeight: 600, fontSize: 'var(--text-body)' }}>
                {selected.name}{' '}
                <span className="num" style={{ color: 'var(--accent)', marginLeft: 6 }}>
                  {formatBytes(selected.sizeBytes)}
                </span>
              </div>
              <div
                className="mono"
                style={{
                  color: 'var(--ink-secondary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={selected.path}
              >
                {selected.path}
              </div>
            </div>

            <div className="insight-actions">
              <button
                type="button"
                className={`btn-secondary ${isSelectedRefd ? 'btn-ref-active' : ''}`}
                onClick={() =>
                  onAddRef({
                    path: selected.path,
                    name: selected.name,
                    sizeBytes: selected.sizeBytes,
                    isDirectory: selected.isDirectory,
                  })
                }
              >
                <AtSign size={14} />
                {isSelectedRefd ? 'In chat' : 'Ref to chat'}
              </button>

              <button
                type="button"
                className="btn-primary"
                onClick={() =>
                  onAddRef(
                    {
                      path: selected.path,
                      name: selected.name,
                      sizeBytes: selected.sizeBytes,
                      isDirectory: selected.isDirectory,
                    },
                    true
                  )
                }
              >
                Explain with AI
              </button>

              {selected.isDirectory && (
                <button type="button" className="btn-secondary" onClick={() => setCurrentPath(selected.path)}>
                  <FolderOpen size={14} />
                  Zoom in
                </button>
              )}

              <button
                type="button"
                className="btn-ghost"
                onClick={() => api.openExplorer(selected.path).catch(() => {})}
                title="Open in Windows Explorer"
              >
                <ExternalLink size={14} />
              </button>

              {canModifySelected && bestMoveDrive && selected.isDirectory && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() =>
                    onQueueAction({
                      type: selected.path.toLowerCase().includes('\\appdata\\') ? 'move_with_junction' : 'move',
                      title: `Move ${selected.name} to ${bestMoveDrive}: drive`,
                      paths: [selected.path],
                      destination: `${bestMoveDrive}:\\DiskLens-Moved\\${selected.name}`,
                      why: `Offloads ${formatBytes(selected.sizeBytes)} from ${driveLetter}: to ${bestMoveDrive}:.`,
                      implications: selected.path.toLowerCase().includes('\\appdata\\')
                        ? `Moves files to ${bestMoveDrive}: and creates a Windows link so the app keeps working.`
                        : `Moves files safely to ${bestMoveDrive}:\\DiskLens-Moved\\${selected.name}.`,
                      risk: 'moderate',
                    })
                  }
                >
                  <MoveRight size={14} />
                  Move to {bestMoveDrive}:
                </button>
              )}

              {canModifySelected && (
                <button
                  type="button"
                  className="btn-ghost"
                  title="Send to Recycle Bin"
                  onClick={() =>
                    onQueueAction({
                      type: 'recycle',
                      title: `Send ${selected.name} to Recycle Bin`,
                      paths: [selected.path],
                      why: `Frees ${formatBytes(selected.sizeBytes)} while keeping it recoverable in Recycle Bin.`,
                      implications: 'Moves the item to your Windows Recycle Bin so you can restore it if needed.',
                      risk: 'moderate',
                    })
                  }
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default TreemapView;
