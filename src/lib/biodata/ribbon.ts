// Decorative ribbon backgrounds for biodata section headers (canvas).
// Each template gets a ribbon shape by family, and the ribbon colours are
// derived from the template's sectionColor, so no per-template colours are needed.
//
// Layout rule: ribbons are centred on the page, and the caller passes one
// shared text width so every heading's ribbon has the same size.

export type RibbonStyle = 'royal' | 'scroll' | 'swallowtail' | 'temple' | 'vine' | 'classic';

interface Palette {
  dark: string;
  light: string;
  metal: string[];
  metalSolid: string;
  text: string;
  ink: string;
}

interface RibbonOptions {
  title: string;
  cx: number; // horizontal centre
  y: number; // top of the ribbon
  maxW: number; // width available for ribbon + side ornaments
  tw: number; // text area width (same for every heading)
  fs: number; // font size
  font: string; // font family, e.g. "'Google Sans', sans-serif"
  pal: Palette;
  s: number; // ornament unit (scales lines, diamonds, curls)
  dryRun: boolean; // only compute the height, draw nothing
}

/** Shape for a template: explicit override first, then by template family. */
export function getRibbonStyle(templateId: string, override?: RibbonStyle): RibbonStyle {
  if (override) return override;
  if (templateId.startsWith('fancy_')) return 'royal';
  if (templateId.startsWith('classic_')) return 'classic';
  if (templateId.startsWith('green_')) return 'vine';
  if (templateId.endsWith('_velvet') || templateId === 'ab_05') return 'scroll';
  if (['ab_08', 'ab_09', 'ab_10'].includes(templateId)) return 'temple';
  return 'swallowtail';
}

/* ---------- colours ---------- */

const hexToRgb = (h: string) => {
  h = h.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const rgbToHex = (a: number[]) =>
  '#' + a.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
const mix = (a: string, b: string, t: number) => {
  const B = hexToRgb(b);
  return rgbToHex(hexToRgb(a).map((v, i) => v + (B[i] - v) * t));
};
const rgba = (h: string, a: number) => `rgba(${hexToRgb(h).join(',')},${a})`;
const luminance = (h: string) => {
  const c = hexToRgb(h).map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};

/** Dark section colours get a gold-bordered ribbon; light ones (gold on dark backgrounds) flip to a gold ribbon with dark text. */
export function derivePalette(base: string): Palette {
  if (luminance(base) < 0.4) {
    return {
      dark: mix(base, '#000000', 0.42),
      light: mix(base, '#ffffff', 0.14),
      metal: ['#fbe9a6', '#d4a836', '#f6dc85', '#a87a1e'],
      metalSolid: '#d4a836',
      text: '#fff7dc',
      ink: base,
    };
  }
  return {
    dark: mix(base, '#7a4a00', 0.6),
    light: mix(base, '#ffffff', 0.1),
    metal: ['#fffdf0', '#f3e2a4', '#fff8d8', '#cdb46a'],
    metalSolid: '#f3e2a4',
    text: '#3e0c02',
    ink: base,
  };
}

/* ---------- drawing helpers ---------- */

type Ctx = CanvasRenderingContext2D;

function metal(ctx: Ctx, y0: number, y1: number, stops: string[]) {
  const g = ctx.createLinearGradient(0, y0, 0, y1);
  stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c));
  return g;
}

/** Fill a path with a dark-light-dark gradient plus a soft top shine. */
function ribbonFill(ctx: Ctx, path: () => void, x: number, w: number, y: number, h: number, pal: Palette) {
  const g = ctx.createLinearGradient(x, 0, x + w, 0);
  g.addColorStop(0, pal.dark);
  g.addColorStop(0.5, pal.light);
  g.addColorStop(1, pal.dark);
  path();
  ctx.fillStyle = g;
  ctx.fill();
  const shine = ctx.createLinearGradient(0, y, 0, y + h);
  shine.addColorStop(0, 'rgba(255,255,255,0.28)');
  shine.addColorStop(0.45, 'rgba(255,255,255,0)');
  shine.addColorStop(0.55, 'rgba(0,0,0,0)');
  shine.addColorStop(1, 'rgba(0,0,0,0.22)');
  path();
  ctx.fillStyle = shine;
  ctx.fill();
}

/** Title text centred in the ribbon. */
function label(ctx: Ctx, o: RibbonOptions, cy: number, color: string, shadow = true) {
  ctx.save();
  ctx.font = `bold ${o.fs}px ${o.font}`;
  // Long text (e.g. a full name) shrinks a little before it gets squeezed.
  const fit = Math.max(0.75, Math.min(1, o.tw / ctx.measureText(o.title).width));
  if (fit < 1) ctx.font = `bold ${o.fs * fit}px ${o.font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (shadow) {
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = o.fs * 0.15;
    ctx.shadowOffsetY = o.fs * 0.05;
  }
  ctx.fillStyle = color;
  ctx.fillText(o.title, o.cx, cy + o.fs * 0.06, o.tw);
  ctx.restore();
}

function diamond(ctx: Ctx, x: number, y: number, r: number, fill: string | CanvasGradient) {
  ctx.beginPath();
  ctx.moveTo(x - r, y);
  ctx.lineTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
}

/** Line that fades out towards x1 (skipped when there is no room). */
function fadeLine(ctx: Ctx, x0: number, y: number, x1: number, color: string, width: number) {
  if (Math.abs(x1 - x0) < 4) return;
  const g = ctx.createLinearGradient(x0, 0, x1, 0);
  g.addColorStop(0, rgba(color, 1));
  g.addColorStop(1, rgba(color, 0.05));
  ctx.strokeStyle = g;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x0, y);
  ctx.lineTo(x1, y);
  ctx.stroke();
}

/* ---------- the six styles (each returns the bottom y) ---------- */

function drawRoyal(ctx: Ctx, o: RibbonOptions) {
  const { cx, y, maxW, tw, fs, pal, s } = o;
  const h = fs * 1.75;
  if (o.dryRun) return y + h;
  const tip = h * 0.42, w = tw + fs * 2.0, x = cx - w / 2, mid = y + h / 2;
  const shape = (i: number) => () => {
    ctx.beginPath();
    ctx.moveTo(x - tip + i * 1.6, mid);
    ctx.lineTo(x + i, y + i);
    ctx.lineTo(x + w - i, y + i);
    ctx.lineTo(x + w + tip - i * 1.6, mid);
    ctx.lineTo(x + w - i, y + h - i);
    ctx.lineTo(x + i, y + h - i);
    ctx.closePath();
  };
  // side ornaments: diamond, two curls, fading lines out to the edges
  [-1, 1].forEach((d) => {
    const sx = d < 0 ? x - tip - 3 * s : x + w + tip + 3 * s;
    const ex = cx + (d * maxW) / 2;
    if (Math.abs(ex - sx) < 60 * s) return;
    ctx.lineWidth = 1.6 * s;
    ctx.strokeStyle = pal.metalSolid;
    diamond(ctx, sx + d * 8 * s, mid, 5 * s, metal(ctx, mid - 5 * s, mid + 5 * s, pal.metal));
    [-1, 1].forEach((v) => {
      const bx = sx + d * 15 * s;
      ctx.beginPath();
      ctx.moveTo(bx, mid);
      ctx.bezierCurveTo(bx + d * 8 * s, mid + v * 15 * s, bx + d * 28 * s, mid + v * 15 * s, bx + d * 30 * s, mid + v * 6 * s);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(bx + d * 25.5 * s, mid + v * 6 * s, 4.5 * s, 0, Math.PI * 2);
      ctx.stroke();
    });
    fadeLine(ctx, sx + d * 15 * s, mid, ex, pal.metalSolid, 1.6 * s);
    fadeLine(ctx, sx + d * 40 * s, mid + 3.5 * s, ex - d * 20 * s, pal.metalSolid, 0.8 * s);
    fadeLine(ctx, sx + d * 40 * s, mid - 3.5 * s, ex - d * 20 * s, pal.metalSolid, 0.8 * s);
  });
  shape(0)();
  ctx.fillStyle = metal(ctx, y, y + h, pal.metal);
  ctx.fill();
  ribbonFill(ctx, shape(3 * s), x, w, y, h, pal);
  shape(6 * s)();
  ctx.strokeStyle = metal(ctx, y, y + h, pal.metal);
  ctx.lineWidth = s;
  ctx.stroke();
  label(ctx, o, mid, pal.text);
  return y + h;
}

function drawScroll(ctx: Ctx, o: RibbonOptions) {
  const { cx, y, tw, fs, pal, s } = o;
  const h = fs * 1.65, drop = h * 0.24, bow = h * 0.12;
  if (o.dryRun) return y + drop + h;
  const w = tw + fs * 2.2, x = cx - w / 2, flapW = fs * 1.4;
  [-1, 1].forEach((d) => {
    const fx = d < 0 ? x - flapW : x + w, fy = y + drop;
    const shade = mix(pal.dark, '#000000', 0.25);
    const g = ctx.createLinearGradient(fx, 0, fx + flapW, 0);
    g.addColorStop(0, d < 0 ? shade : pal.dark);
    g.addColorStop(1, d < 0 ? pal.dark : shade);
    ctx.beginPath();
    ctx.rect(fx, fy, flapW, h);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.strokeStyle = pal.metalSolid;
    ctx.lineWidth = 1.5 * s;
    ctx.stroke();
    // rolled end
    const rx = d < 0 ? fx : fx + flapW, ry = fy + h / 2, rw = flapW * 0.3;
    ctx.beginPath();
    ctx.ellipse(rx, ry, rw, h / 2 + s, 0, 0, Math.PI * 2);
    ctx.fillStyle = metal(ctx, fy, fy + h, [pal.light, pal.dark, pal.light]);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(rx, ry + h * 0.12, rw * 0.5, h * 0.22, 0, Math.PI * 0.5, Math.PI * 2.2);
    ctx.lineWidth = s;
    ctx.stroke();
    // fold shadow between banner and flap
    const ex = d < 0 ? x : x + w;
    ctx.beginPath();
    ctx.moveTo(ex, y + h);
    ctx.lineTo(ex, y + drop + h);
    ctx.lineTo(ex - d * flapW * 0.35, y + h + bow * 0.2);
    ctx.closePath();
    ctx.fillStyle = mix(pal.dark, '#000000', 0.45);
    ctx.fill();
  });
  const shape = () => {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(cx, y + bow * 2, x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.quadraticCurveTo(cx, y + h + bow * 2, x, y + h);
    ctx.closePath();
  };
  ribbonFill(ctx, shape, x, w, y, h + bow, pal);
  shape();
  ctx.strokeStyle = metal(ctx, y, y + h, pal.metal);
  ctx.lineWidth = 2.5 * s;
  ctx.stroke();
  ctx.lineWidth = 0.9 * s;
  ctx.strokeStyle = pal.metalSolid;
  [5 * s, h - 5 * s].forEach((off) => {
    ctx.beginPath();
    ctx.moveTo(x + 6 * s, y + off);
    ctx.quadraticCurveTo(cx, y + off + bow * 2, x + w - 6 * s, y + off);
    ctx.stroke();
  });
  label(ctx, o, y + h / 2 + bow, pal.text);
  return y + drop + h;
}

function drawSwallowtail(ctx: Ctx, o: RibbonOptions) {
  const { cx, y, tw, fs, pal, s } = o;
  const h = fs * 1.6, dy = h * 0.32;
  if (o.dryRun) return y + h + dy;
  const w = tw + fs * 2.2, x = cx - w / 2;
  const tail = fs * 1.6, notch = fs * 0.55, fold = fs * 0.5;
  ctx.save();
  [-1, 1].forEach((d) => {
    const inner = d < 0 ? x + fold : x + w - fold, outer = d < 0 ? x - tail : x + w + tail;
    ctx.beginPath();
    ctx.moveTo(inner, y + dy);
    ctx.lineTo(outer, y + dy);
    ctx.lineTo(outer - d * notch, y + dy + h / 2);
    ctx.lineTo(outer, y + dy + h);
    ctx.lineTo(inner, y + dy + h);
    ctx.closePath();
    ctx.fillStyle = metal(ctx, y + dy, y + dy + h, [pal.dark, mix(pal.dark, '#000000', 0.2)]);
    ctx.fill();
    ctx.setLineDash([3 * s, 2.5 * s]);
    ctx.strokeStyle = rgba(pal.metalSolid, 0.8);
    ctx.lineWidth = 0.9 * s;
    ctx.beginPath();
    ctx.moveTo(inner, y + dy + 4 * s);
    ctx.lineTo(outer + d * 2 * s, y + dy + 4 * s);
    ctx.moveTo(inner, y + dy + h - 4 * s);
    ctx.lineTo(outer + d * 2 * s, y + dy + h - 4 * s);
    ctx.stroke();
    ctx.setLineDash([]);
    const ex = d < 0 ? x : x + w;
    ctx.beginPath();
    ctx.moveTo(ex, y + h);
    ctx.lineTo(inner, y + h);
    ctx.lineTo(inner, y + dy + h);
    ctx.closePath();
    ctx.fillStyle = mix(pal.dark, '#000000', 0.5);
    ctx.fill();
  });
  ribbonFill(ctx, () => { ctx.beginPath(); ctx.rect(x, y, w, h); }, x, w, y, h, pal);
  ctx.setLineDash([4 * s, 3 * s]);
  ctx.strokeStyle = pal.metalSolid;
  ctx.lineWidth = 1.1 * s;
  ctx.beginPath();
  ctx.moveTo(x + 3 * s, y + 5 * s);
  ctx.lineTo(x + w - 3 * s, y + 5 * s);
  ctx.moveTo(x + 3 * s, y + h - 5 * s);
  ctx.lineTo(x + w - 3 * s, y + h - 5 * s);
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = pal.metalSolid;
  ctx.fillRect(x, y, w, 1.5 * s);
  ctx.fillRect(x, y + h - 1.5 * s, w, 1.5 * s);
  label(ctx, o, y + h / 2, pal.text);
  return y + h + dy;
}

function drawTemple(ctx: Ctx, o: RibbonOptions) {
  const { cx, maxW, tw, fs, pal, s } = o;
  const y = o.y + 12 * s; // room for the finial
  const peak = fs * 0.75, h = fs * 1.5, H = peak + h;
  if (o.dryRun) return y + H + 6 * s;
  const w = tw + fs * 2.4, x = cx - w / 2;
  const shape = (i: number) => () => {
    ctx.beginPath();
    ctx.moveTo(x + i, y + H - i);
    ctx.lineTo(x + i, y + peak);
    ctx.quadraticCurveTo(x + i, y + peak * 0.3 + i, cx - w * 0.2, y + peak * 0.28 + i);
    ctx.quadraticCurveTo(cx - 8 * s, y + peak * 0.2 + i, cx, y + i * 1.4);
    ctx.quadraticCurveTo(cx + 8 * s, y + peak * 0.2 + i, cx + w * 0.2, y + peak * 0.28 + i);
    ctx.quadraticCurveTo(x + w - i, y + peak * 0.3 + i, x + w - i, y + peak);
    ctx.lineTo(x + w - i, y + H - i);
    ctx.closePath();
  };
  [-1, 1].forEach((d) => {
    // base line out to the edges
    const sx = d < 0 ? x - 14 * s : x + w + 14 * s, ex = cx + (d * maxW) / 2;
    fadeLine(ctx, sx, y + H + 2.5 * s, ex, pal.metalSolid, 1.4 * s);
    fadeLine(ctx, sx, y + H - 1.5 * s, ex - d * 30 * s, pal.metalSolid, 0.7 * s);
    // pillars
    const px = d < 0 ? x - 11 * s : x + w + 4 * s;
    ctx.fillStyle = metal(ctx, y + peak, y + H, pal.metal);
    ctx.fillRect(px, y + peak + 2 * s, 7 * s, h - 2 * s);
    ctx.fillRect(px - 1.5 * s, y + peak - s, 10 * s, 3 * s);
    diamond(ctx, px + 3.5 * s, y + peak - 6 * s, 3.5 * s, pal.metalSolid);
  });
  shape(0)();
  ctx.fillStyle = metal(ctx, y, y + H, pal.metal);
  ctx.fill();
  ribbonFill(ctx, shape(3 * s), x, w, y, H, pal);
  shape(6.5 * s)();
  ctx.strokeStyle = pal.metalSolid;
  ctx.lineWidth = 0.9 * s;
  ctx.stroke();
  // plinth and kalash finial
  ctx.fillStyle = metal(ctx, y + H, y + H + 5 * s, pal.metal);
  ctx.fillRect(x - 14 * s, y + H, w + 28 * s, 5 * s);
  ctx.fillStyle = metal(ctx, y - 14 * s, y, pal.metal);
  ctx.beginPath();
  ctx.arc(cx, y - 4 * s, 4.5 * s, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillRect(cx - 4 * s, y - 10 * s, 8 * s, 2 * s);
  diamond(ctx, cx, y - 15 * s, 4 * s, pal.metalSolid);
  label(ctx, o, y + peak + h * 0.42, pal.text);
  return y + H + 6 * s;
}

function drawVine(ctx: Ctx, o: RibbonOptions) {
  const { cx, y, maxW, tw, fs, pal, s } = o;
  const h = fs * 1.6;
  if (o.dryRun) return y + h;
  const w = tw + fs * 2.0, x = cx - w / 2, mid = y + h / 2;
  const leafFill = luminance(pal.ink) < 0.4 ? mix(pal.ink, '#ffffff', 0.15) : pal.ink;
  [-1, 1].forEach((d) => {
    const sx = d < 0 ? x - 2 * s : x + w + 2 * s;
    const len = Math.min(maxW / 2 - w / 2 - 6 * s, fs * 7);
    if (len < 30 * s) return;
    const pt = (t: number) => [sx + d * len * t, mid + Math.sin(t * Math.PI * 2) * 6 * s];
    ctx.strokeStyle = pal.metalSolid;
    ctx.lineWidth = 1.4 * s;
    ctx.beginPath();
    for (let i = 0; i <= 30; i++) {
      const [px, py] = pt(i / 30);
      if (i) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
    }
    ctx.stroke();
    [0.14, 0.3, 0.46, 0.62, 0.78].forEach((t, i) => {
      const [px, py] = pt(t), up = i % 2 ? 1 : -1;
      ctx.save();
      ctx.translate(px + d * 3 * s, py + up * 5 * s);
      ctx.rotate(d * up * -0.6);
      ctx.beginPath();
      ctx.ellipse(0, 0, 8 * s, 3.4 * s, 0, 0, Math.PI * 2);
      ctx.fillStyle = leafFill;
      ctx.fill();
      ctx.lineWidth = 0.8 * s;
      ctx.stroke();
      ctx.restore();
    });
    const [bx, by] = pt(0.95);
    ctx.beginPath();
    ctx.arc(bx, by, 3 * s, 0, Math.PI * 2);
    ctx.fillStyle = pal.metalSolid;
    ctx.fill();
  });
  const shape = (i: number) => () => {
    ctx.beginPath();
    ctx.roundRect(x + i, y + i, w - i * 2, h - i * 2, h / 2 - i);
  };
  shape(0)();
  ctx.fillStyle = metal(ctx, y, y + h, pal.metal);
  ctx.fill();
  ribbonFill(ctx, shape(2.5 * s), x, w, y, h, pal);
  shape(5.5 * s)();
  ctx.strokeStyle = pal.metalSolid;
  ctx.lineWidth = 0.9 * s;
  ctx.stroke();
  label(ctx, o, mid, pal.text);
  return y + h;
}

function drawClassic(ctx: Ctx, o: RibbonOptions) {
  const { cx, y, maxW, tw, fs, pal, s } = o;
  const mid = y + fs * 0.75, swashY = mid + fs * 0.75;
  if (o.dryRun) return swashY + 8 * s;
  [-1, 1].forEach((d) => {
    const dx = cx + d * (tw / 2 + fs * 0.6), ex = cx + (d * maxW) / 2;
    diamond(ctx, dx, mid, 5 * s, pal.ink);
    ctx.beginPath();
    ctx.arc(dx + d * 11 * s, mid, 2 * s, 0, Math.PI * 2);
    ctx.fillStyle = pal.ink;
    ctx.fill();
    fadeLine(ctx, dx + d * 17 * s, mid - 2 * s, ex, pal.ink, 2 * s);
    fadeLine(ctx, dx + d * 17 * s, mid + 2.5 * s, ex - d * 24 * s, pal.ink, 0.8 * s);
  });
  label(ctx, o, mid, pal.ink, false);
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.2 * s;
  ctx.beginPath();
  ctx.moveTo(cx - tw * 0.32, swashY);
  ctx.quadraticCurveTo(cx - tw * 0.1, swashY + 6 * s, cx - 7 * s, swashY + 2 * s);
  ctx.moveTo(cx + tw * 0.32, swashY);
  ctx.quadraticCurveTo(cx + tw * 0.1, swashY + 6 * s, cx + 7 * s, swashY + 2 * s);
  ctx.stroke();
  diamond(ctx, cx, swashY + 2.5 * s, 3.5 * s, pal.ink);
  return swashY + 8 * s;
}

const DRAW: Record<RibbonStyle, (ctx: Ctx, o: RibbonOptions) => number> = {
  royal: drawRoyal,
  scroll: drawScroll,
  swallowtail: drawSwallowtail,
  temple: drawTemple,
  vine: drawVine,
  classic: drawClassic,
};

/**
 * Draws a centred section header ribbon and returns its bottom y.
 * `textWidth` is shared by all headings so every ribbon is the same size.
 * With dryRun it draws nothing and only returns the bottom y, which keeps
 * layout measuring passes free of canvas side effects.
 */
export function drawSectionRibbon(
  ctx: Ctx,
  style: RibbonStyle,
  opts: {
    title: string;
    centerX: number;
    top: number;
    maxWidth: number;
    textWidth: number;
    fontSize: number;
    fontFamily: string;
    sectionColor: string;
    dryRun?: boolean;
  },
): number {
  const o: RibbonOptions = {
    title: opts.title,
    cx: opts.centerX,
    y: opts.top,
    maxW: opts.maxWidth,
    tw: Math.min(opts.textWidth, opts.maxWidth * 0.55),
    fs: opts.fontSize,
    font: opts.fontFamily,
    pal: derivePalette(opts.sectionColor),
    s: opts.fontSize / 19, // ornaments were designed at a 19px font size
    dryRun: !!opts.dryRun,
  };
  if (o.dryRun) return DRAW[style](ctx, o);
  ctx.save();
  try {
    return DRAW[style](ctx, o);
  } finally {
    ctx.restore();
  }
}
