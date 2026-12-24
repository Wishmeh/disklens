import { useMemo, useState } from 'react';
import { formatBytes, formatPercent } from '../api';
import type { AnalysisData, DriveInfo } from '../types';

interface StorageOverviewVisualProps {
  drive: DriveInfo;
  analysis: AnalysisData | null;
  categoryFilter: string | null;
  onSelectCategory: (label: string | null) => void;
  onJumpTier: (tier: 'safe' | 'review') => void;
}

export function StorageOverviewVisual({
  drive,
  analysis,
  categoryFilter,
  onSelectCategory,
  onJumpTier,
}: StorageOverviewVisualProps) {
  const [hoveredLabel, setHoveredLabel] = useState<string | null>(null);

  const usedPct = formatPercent(drive.usedBytes, drive.totalBytes);
  const radius = 68;
  const strokeWidth = 20;
  const circumference = 2 * Math.PI * radius;

  const arcs = useMemo(() => {
    if (!analysis || analysis.segments.length === 0 || drive.totalBytes <= 0) {
      const usedLen = (usedPct / 100) * circumference;
      return [
        {
          label: 'Used space',
          bytes: drive.usedBytes,
          pct: usedPct,
          color: '#1D4ED8',
          dashArray: `${Math.max(2, usedLen)} ${circumference}`,
          dashOffset: 0,
        },
      ];
    }

    let offset = 0;
    const gap = 2.4;
    return analysis.segments.map((seg) => {
      const pct = (seg.bytes / drive.totalBytes) * 100;
      const rawLen = (pct / 100) * circumference;
      const visibleLen = Math.max(2.5, rawLen - gap);
      const item = {
        label: seg.label,
        bytes: seg.bytes,
        pct: Math.round(pct * 10) / 10,
        color: seg.color,
        dashArray: `${visibleLen} ${circumference}`,
        dashOffset: -offset,
      };
      offset += rawLen;
      return item;
    });
  }, [analysis, drive.totalBytes, drive.usedBytes, usedPct, circumference]);

  const activeFocusLabel = hoveredLabel || categoryFilter;
  const focusedArc = arcs.find((a) => a.label === activeFocusLabel) || null;

  return (
    <div className="visual-hero-card">
      {/* Interactive Donut Ring */}
      <div className="donut-column">
        <div className="donut-stage">
          <svg viewBox="0 0 180 180" className="donut-svg" role="img" aria-label={`Drive usage ${usedPct}%`}>
            <circle
              cx="90"
              cy="90"
              r={radius}
              fill="none"
              stroke="#E8EEF5"
              strokeWidth={strokeWidth}
            />
            <g transform="rotate(-90 90 90)">
              {arcs.map((arc) => {
                const isDimmed = Boolean(activeFocusLabel && activeFocusLabel !== arc.label);
                const isActive = activeFocusLabel === arc.label;
                return (
                  <circle
                    key={arc.label}
                    cx="90"
                    cy="90"
                    r={radius}
                    fill="none"
                    stroke={arc.color}
                    strokeWidth={isActive ? strokeWidth + 3 : strokeWidth}
                    strokeDasharray={arc.dashArray}
                    strokeDashoffset={arc.dashOffset}
                    strokeLinecap="butt"
                    opacity={isDimmed ? 0.28 : 1}
                    style={{
                      cursor: 'pointer',
                      transition: 'opacity 160ms ease, stroke-width 160ms ease',
                    }}
                    onMouseEnter={() => setHoveredLabel(arc.label)}
                    onMouseLeave={() => setHoveredLabel(null)}
                    onClick={() =>
                      onSelectCategory(categoryFilter === arc.label ? null : arc.label)
                    }
                  />
                );
              })}
            </g>
          </svg>

          <div className="donut-center">
            {focusedArc ? (
              <>
                <div className="donut-big num" style={{ color: focusedArc.color }}>
                  {formatBytes(focusedArc.bytes)}
                </div>
                <div className="donut-sub">{focusedArc.label}</div>
                <div className="donut-meta num">{focusedArc.pct}% of drive</div>
              </>
            ) : (
              <>
                <div className="donut-big num">{Math.round(usedPct)}%</div>
                <div className="donut-sub">used</div>
                <div className="donut-meta num">{formatBytes(drive.freeBytes)} free</div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Right side: Quick KPIs + Visual Category Bars */}
      <div className="overview-right">
        {analysis && (
          <div className="kpi-strip">
            <button
              type="button"
              className="kpi-cell"
              onClick={() => onJumpTier('safe')}
            >
              <span className="kpi-val num" style={{ color: 'var(--safe)' }}>
                {formatBytes(analysis.summary.safeReclaimableBytes)}
              </span>
              <span className="kpi-lbl">Safe to clean now</span>
            </button>

            <button
              type="button"
              className="kpi-cell"
              onClick={() => onJumpTier('review')}
            >
              <span className="kpi-val num" style={{ color: 'var(--accent)' }}>
                {formatBytes(analysis.summary.reviewBytes)}
              </span>
              <span className="kpi-lbl">Optional / movable</span>
            </button>

            <div className="kpi-cell static">
              <span className="kpi-val num" style={{ color: 'var(--ink-primary)' }}>
                {analysis.summary.bestMoveDrive
                  ? formatBytes(analysis.summary.bestMoveDrive.freeBytes)
                  : formatBytes(drive.freeBytes)}
              </span>
              <span className="kpi-lbl">
                {analysis.summary.bestMoveDrive
                  ? `Free on ${analysis.summary.bestMoveDrive.letter}: to offload`
                  : `Free on ${drive.letter}:`}
              </span>
            </div>
          </div>
        )}

        {analysis && analysis.segments.length > 0 && (
          <div className="category-grid">
            {analysis.segments.map((seg) => {
              const pct = Math.max(1, Math.round((seg.bytes / Math.max(1, drive.totalBytes)) * 1000) / 10);
              const isSelected = categoryFilter === seg.label;
              const isHovered = hoveredLabel === seg.label;
              return (
                <button
                  key={seg.label}
                  type="button"
                  className={`cat-tile ${isSelected ? 'selected' : ''} ${isHovered ? 'hovered' : ''}`}
                  onMouseEnter={() => setHoveredLabel(seg.label)}
                  onMouseLeave={() => setHoveredLabel(null)}
                  onClick={() => onSelectCategory(isSelected ? null : seg.label)}
                >
                  <div className="cat-tile-top">
                    <span className="cat-tile-name">
                      <span className="legend-dot" style={{ backgroundColor: seg.color }} />
                      {seg.label}
                    </span>
                    <span className="cat-tile-val num">{formatBytes(seg.bytes)}</span>
                  </div>
                  <div className="cat-bar-track">
                    <div
                      className="cat-bar-fill"
                      style={{ width: `${Math.min(100, Math.max(3, pct * 2.2))}%`, backgroundColor: seg.color }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
