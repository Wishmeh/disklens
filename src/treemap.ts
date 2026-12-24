import type { SubPreview } from './types';

export interface TreemapInput {
  id: string;
  name: string;
  path: string;
  value: number;
  isDirectory: boolean;
  fileCount?: number;
  modified?: string;
  topSubs?: SubPreview[];
  color: string;
}

export interface TreemapRect extends TreemapInput {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Classic squarified treemap layout operating in 0..100 percentage coordinates
export function computeSquarifiedTreemap(items: TreemapInput[], width = 100, height = 100): TreemapRect[] {
  const valid = items
    .filter((i) => i.value > 0)
    .sort((a, b) => b.value - a.value);

  if (valid.length === 0) return [];

  const totalValue = valid.reduce((s, x) => s + x.value, 0);
  const totalArea = width * height;
  const scaled = valid.map((item) => ({
    ...item,
    area: (item.value / totalValue) * totalArea,
  }));

  const rects: TreemapRect[] = [];

  function worstAspect(row: { area: number }[], shortSide: number): number {
    if (row.length === 0 || shortSide <= 0) return Infinity;
    const sum = row.reduce((s, r) => s + r.area, 0);
    const maxA = Math.max(...row.map((r) => r.area));
    const minA = Math.min(...row.map((r) => r.area));
    if (minA <= 0) return Infinity;
    const s2 = shortSide * shortSide;
    const sum2 = sum * sum;
    return Math.max((s2 * maxA) / sum2, sum2 / (s2 * minA));
  }

  let rx = 0;
  let ry = 0;
  let rw = width;
  let rh = height;
  let remaining = [...scaled];

  while (remaining.length > 0) {
    const horizontal = rw >= rh;
    const shortSide = horizontal ? rh : rw;
    const row: typeof scaled = [remaining.shift()!];

    while (remaining.length > 0) {
      const candidate = remaining[0];
      const curWorst = worstAspect(row, shortSide);
      const nextWorst = worstAspect([...row, candidate], shortSide);
      if (nextWorst <= curWorst) {
        row.push(remaining.shift()!);
      } else {
        break;
      }
    }

    const rowArea = row.reduce((s, r) => s + r.area, 0);
    const thickness = shortSide > 0 ? rowArea / shortSide : 0;

    if (horizontal) {
      let cy = ry;
      for (const item of row) {
        const ih = thickness > 0 ? item.area / thickness : 0;
        rects.push({ ...item, x: rx, y: cy, w: thickness, h: ih });
        cy += ih;
      }
      rx += thickness;
      rw = Math.max(0, rw - thickness);
    } else {
      let cx = rx;
      for (const item of row) {
        const iw = thickness > 0 ? item.area / thickness : 0;
        rects.push({ ...item, x: cx, y: ry, w: iw, h: thickness });
        cx += iw;
      }
      ry += thickness;
      rh = Math.max(0, rh - thickness);
    }
  }

  return rects;
}

const TREEMAP_PALETTE = [
  '#1D4ED8',
  '#0F766E',
  '#4F46E5',
  '#0369A1',
  '#B45309',
  '#6D28D9',
  '#0E7490',
  '#334155',
  '#047857',
  '#4338CA',
];

export function pickTreemapColor(index: number, pathStr: string): string {
  const lower = pathStr.toLowerCase();
  if (lower.includes('\\windows') || lower.includes('\\program files')) return '#475569';
  if (lower.includes('temp') || lower.includes('cache') || lower.includes('.next') || lower.includes('\\target')) {
    return '#0F766E';
  }
  if (lower.includes('models') || lower.includes('ollama') || lower.includes('lmstudio')) return '#1D4ED8';
  if (lower.includes('.codex') || lower.includes('.gemini') || lower.includes('.claude')) return '#4F46E5';
  if (lower.includes('backup') || lower.includes('archive') || lower.includes('.vhdx')) return '#B45309';
  return TREEMAP_PALETTE[index % TREEMAP_PALETTE.length];
}
