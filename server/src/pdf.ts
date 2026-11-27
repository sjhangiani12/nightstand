// PDF -> Article. MuPDF (WebAssembly) reads the text layer and draws the
// pages. The text becomes normal reflowable paragraphs. Each chart, diagram
// or table is cut out of the page as an image and placed where it sat.
//
// Finding the charts: a vision model looks at each page and boxes the
// figures (figures.ts). Without a key, or if the call fails, a local rule
// groups the page's vector drawings and images instead.
// @ts-ignore: wrangler imports .wasm files as a compiled WebAssembly.Module
import wasm from "../node_modules/mupdf/dist/mupdf-wasm.wasm";
import { esc, type Article, type Heading, type Img, type Log } from "./articles";
import { aiFigures, type FigureKeys } from "./figures";

type R = [number, number, number, number]; // x0, y0, x1, y1 in PDF points

let mu: any = null;
async function mupdf(): Promise<any> {
  if (mu) return mu;
  (globalThis as any).$libmupdf_wasm_Module = {
    instantiateWasm(imports: any, done: (i: WebAssembly.Instance) => void) {
      WebAssembly.instantiate(wasm as WebAssembly.Module, imports).then(done);
      return {};
    },
  };
  // @ts-ignore: vendored ES module (see vendor/mupdf/mupdf-wasm.js)
  mu = await import("./vendor/mupdf/mupdf.js");
  return mu;
}

const MAX_PAGES = 60;
const MAX_FIGURES = 40;
const FIG_PX = 1000; // figure width on the Kindle (screen is 1072 px)

export function isPdf(bytes: Uint8Array): boolean {
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
}

interface Line { text: string; r: R; size: number; bold: boolean; block: number }
interface Para { kind: "p" | "h"; text: string; r: R; size: number; endsShort: boolean }
interface Fig { r: R }

const area = (r: R) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);
const union = (a: R, b: R): R => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const near = (a: R, b: R, d: number) => a[0] - d <= b[2] && b[0] - d <= a[2] && a[1] - d <= b[3] && b[1] - d <= a[3];
const centerIn = (r: R, box: R) => { const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2; return cx >= box[0] && cx <= box[2] && cy >= box[1] && cy <= box[3]; };
const clip = (r: R, page: R): R => [Math.max(r[0], page[0]), Math.max(r[1], page[1]), Math.min(r[2], page[2]), Math.min(r[3], page[3])];

export async function convertPdf(bytes: Uint8Array, input: { url?: string; title?: string }, log: Log, keys: FigureKeys): Promise<Article> {
  const m = await mupdf();
  const t0 = Date.now();
  const doc = m.Document.openDocument(bytes, "application/pdf");
  if (doc.needsPassword()) throw new Error("the PDF is password protected");
  const total = doc.countPages();
  const n = Math.min(total, MAX_PAGES);
  await log("info", `PDF: ${total} pages${total > n ? ` (reading the first ${n})` : ""}`);

  // 1) Text lines and drawings, page by page.
  const pages: { box: R; lines: Line[]; ink: R[] }[] = [];
  for (let i = 0; i < n; i++) {
    const page = doc.loadPage(i);
    const b = page.getBounds();
    const box: R = [b[0], b[1], b[2], b[3]];
    const st = JSON.parse(page.toStructuredText("preserve-whitespace").asJSON());
    const lines: Line[] = [];
    (st.blocks || []).forEach((blk: any, bi: number) => {
      if (blk.type !== "text") return;
      for (const l of blk.lines || []) {
        const text = String(l.text || "").replace(/\s+/g, " ");
        lines.push({ text, r: [l.bbox.x, l.bbox.y, l.bbox.x + l.bbox.w, l.bbox.y + l.bbox.h], size: l.font?.size || 0, bold: l.font?.weight === "bold", block: bi });
      }
    });
    pages.push({ box, lines, ink: inkBoxes(m, page, box) });
    page.destroy?.();
  }

  // 2) Running headers and footers: the same line near the top or bottom edge on many pages.
  const edge = (l: Line, box: R) => l.r[1] < box[1] + (box[3] - box[1]) * 0.09 || l.r[3] > box[3] - (box[3] - box[1]) * 0.08;
  const key = (t: string) => t.trim().toLowerCase().replace(/\d+/g, "#");
  const seen = new Map<string, number>();
  for (const p of pages) for (const k of new Set(p.lines.filter((l) => edge(l, p.box)).map((l) => key(l.text)))) seen.set(k, (seen.get(k) || 0) + 1);
  const repeat = Math.max(2, Math.ceil(n * 0.4));
  for (const p of pages) {
    p.lines = p.lines.filter((l) => {
      const t = l.text.trim();
      if (!t) return true; // blank lines mark paragraph breaks
      if (edge(l, p.box) && (/^[\d\s.\-–|/]+$/.test(t) || (n > 1 && (seen.get(key(t)) || 0) >= repeat))) return false;
      if (/\.{6,}\s*\d+\s*$/.test(t)) return false; // table-of-contents leader lines
      return true;
    });
  }

  // Body text size: the size that carries the most characters.
  const bySize = new Map<number, number>();
  for (const p of pages) for (const l of p.lines) bySize.set(Math.round(l.size), (bySize.get(Math.round(l.size)) || 0) + l.text.length);
  const body = [...bySize.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;

  // 3) Figures: the vision model first, the local rule as the fallback.
  const figs: Fig[][] = pages.map(() => []);
  const withGraphics = pages.map((p, i) => (p.ink.length ? i : -1)).filter((i) => i >= 0);
  let ai: Map<number, R[]> | null = null;
  if (withGraphics.length && (keys.xai || keys.anthropic)) {
    try {
      ai = await aiFigures(keys, withGraphics.map((i) => ({ index: i, png: renderPng(m, doc, i, 1.5), scale: 1.5, box: pages[i].box })), log);
    } catch (e) {
      await log("warn", `AI figure finder failed (${String(e).slice(0, 200)}); using the local rule`);
    }
  }
  for (const i of withGraphics) {
    const p = pages[i];
    let boxes = ai ? (ai.get(i) || []) : localFigures(p.ink, p.lines, p.box, body);
    boxes = boxes.map((b) => snap(clip(b, p.box), p.ink, p.lines, body, p.box)).filter((b) => b[2] - b[0] > 40 && b[3] - b[1] > 30);
    figs[i] = dedupe(boxes).map((r) => ({ r }));
  }
  const figCount = figs.reduce((s, f) => s + f.length, 0);
  await log("info", `figures: found ${figCount} on ${figs.filter((f) => f.length).length} pages (${ai ? "AI" : "local rule"})`);

  // 4) Paragraphs, with figure text removed, and figures placed by position.
  type Item = { kind: "p" | "h"; text: string; size: number; endsShort: boolean } | { kind: "fig"; page: number; r: R };
  const items: Item[] = [];
  let first = true;
  pages.forEach((p, i) => {
    const lines = p.lines.filter((l) => !figs[i].some((f) => centerIn(l.r, f.r)));
    const paras = paragraphs(lines, p.box, body);
    const placed = figs[i].slice().sort((a, b) => a.r[1] - b.r[1] || a.r[0] - b.r[0]);
    let fi = 0;
    for (const para of paras) {
      while (fi < placed.length && placed[fi].r[1] <= para.r[1]) items.push({ kind: "fig", page: i, r: placed[fi++].r });
      // A paragraph cut by a page break: join it to the end of the last one.
      const last = items[items.length - 1];
      if (!first && para.kind === "p" && last?.kind === "p" && /^[a-z(]/.test(para.text) && !/[.!?:"”)]$/.test(last.text)) {
        last.text = joinText(last.text, para.text); last.endsShort = para.endsShort;
      } else items.push(para);
      first = false;
    }
    while (fi < placed.length) items.push({ kind: "fig", page: i, r: placed[fi++].r });
  });

  // 5) Title, author, date.
  const meta = (k: string) => { try { return String(doc.getMetaData(k) || "").trim(); } catch { return ""; } };
  let title = (input.title || "").trim();
  const firstHead = items.findIndex((it) => it.kind === "h");
  const firstP = items.findIndex((it) => it.kind === "p");
  if (!title && firstHead >= 0 && (firstP < 0 || firstHead <= firstP + 1)) {
    title = (items[firstHead] as any).text;
    items.splice(firstHead, 1);
  }
  const metaTitle = meta("info:Title");
  if (!title && metaTitle && metaTitle.length > 3 && !/^(untitled|microsoft word|document)/i.test(metaTitle)) title = metaTitle;
  if (!title && input.url) { try { title = decodeURIComponent(new URL(input.url).pathname.split("/").pop() || "").replace(/\.pdf$/i, "").replace(/[-_]+/g, " "); } catch { /* none */ } }
  title = title || "Untitled PDF";
  const metaAuthor = meta("info:Author");
  const author = /^[\p{L}.'-]+(\s+[\p{L}.'-]+)+$/u.test(metaAuthor) ? metaAuthor : "";
  const d = /D:(\d{4})(\d{2})(\d{2})/.exec(meta("info:CreationDate"));
  const published = d ? `${d[1]}-${d[2]}-${d[3]}` : "";
  let site = "";
  try { site = input.url ? new URL(input.url).hostname.replace(/^www\./, "") : ""; } catch { /* none */ }

  // 6) Render the figures and write the XHTML.
  const images: Img[] = [];
  const headings: Heading[] = [];
  let xhtml = "";
  let words = 0;
  for (const it of items) {
    if (it.kind === "fig") {
      if (images.length >= MAX_FIGURES) continue;
      const name = `fig${String(images.length + 1).padStart(3, "0")}.png`;
      images.push({ name, type: "image/png", data: renderFigure(m, doc, it.page, it.r) });
      xhtml += `<figure><img src="images/${name}" alt=""/></figure>`;
    } else if (it.kind === "h") {
      if (/^(table of )?contents$/i.test(it.text.trim())) continue;
      const id = `h${headings.length + 1}`;
      headings.push({ id, level: 2, text: it.text.slice(0, 120) });
      xhtml += `<h2 id="${id}">${esc(it.text)}</h2>`;
      words += it.text.split(" ").length;
    } else {
      xhtml += `<p>${esc(it.text)}</p>`;
      words += it.text.split(" ").length;
    }
  }
  doc.destroy?.();
  if (words < 120 && !images.length) throw new Error(`only ${words} words found in the PDF: it may be a scan with no text layer`);
  const minutes = Math.max(1, Math.round(words / 230));
  const cover = images[0] ? { ...images[0], name: `cover.png` } : null;
  await log("info", `PDF text: ${words} words, about ${minutes} min, ${headings.length} headings, ${images.length} figures, in ${Date.now() - t0} ms`);
  const excerpt = (items.find((it) => it.kind === "p") as any)?.text?.slice(0, 300) || "";
  return { title, author, site, excerpt, published, url: input.url || "", xhtml, headings, images, cover, words, minutes };
}

/* ---------------- text ---------------- */

function joinText(a: string, b: string): string {
  a = a.trimEnd(); b = b.trimStart();
  if (/[a-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b; // re-join a hyphenated word
  return `${a} ${b}`;
}

function paragraphs(lines: Line[], box: R, body: number): Para[] {
  const out: Para[] = [];
  const W = box[2] - box[0];
  let cur: Para | null = null;
  let prev: Line | null = null;
  let curBold = true;
  const flush = () => {
    if (cur && cur.text.trim()) {
      cur.text = cur.text.replace(/\s+/g, " ").trim();
      if (curBold && cur.text.length < 160 && !/[.,;]$/.test(cur.text)) cur.kind = "h";
      out.push(cur);
    }
    cur = null; curBold = true;
  };
  // Bold that runs on into normal text ("Most important: the …") is not a heading:
  // the bold line fills the width and the next line goes on mid-sentence.
  const full = (l: Line) => l.r[2] >= (right.get(l.block) || 0) - Math.max(30, W * 0.08);
  const runIn = (a: Line, b: Line) => full(a) && !/[.!?:"”)]$/.test(a.text.trim()) && (/^[a-z0-9(,;–-]/.test(b.text.trim()) || !a.bold);
  // the right edge of each text block, to spot a paragraph's short last line
  const right = new Map<number, number>();
  for (const l of lines) right.set(l.block, Math.max(right.get(l.block) || 0, l.r[2]));
  for (const l of lines) {
    const t = l.text.trim();
    if (!t) { flush(); prev = null; continue; }
    const brk = !cur || !prev || l.block !== prev.block
      || l.r[1] - prev.r[3] > Math.max(prev.size, l.size) * 0.6          // a vertical gap
      || (l.bold !== prev.bold && !runIn(prev, l))                       // a bold heading line starts or ends
      || Math.abs(l.size - prev.size) > 1.5                              // a size change
      || (prev.r[2] < (right.get(prev.block) || 0) - Math.max(30, W * 0.08) && /[.!?:"”)]$/.test(prev.text.trim())); // the last line was short
    if (brk) flush();
    if (!cur) cur = { kind: "p", text: t, r: l.r, size: l.size, endsShort: false };
    else { cur.text = joinText(cur.text, t); cur.r = union(cur.r, l.r); }
    curBold = curBold && l.bold;
    prev = l;
  }
  flush();
  return out;
}

/* ---------------- drawings ---------------- */

// Boxes around everything drawn on the page that is not text: paths and images.
export function inkBoxes(m: any, page: any, box: R): R[] {
  const out: R[] = [];
  const pageArea = area(box);
  const W = box[2] - box[0];
  // The PDF's clip regions: a shaded bar drawn page-tall but clipped to its
  // chart only counts inside the chart.
  const clips: R[] = [box];
  let maskArea: R = box;
  const pushClip = (b: number[] | null) => clips.push(b ? clip([b[0], b[1], b[2], b[3]], clips[clips.length - 1]) : clips[clips.length - 1]);
  const add = (b: number[]) => {
    const r = clip([b[0], b[1], b[2], b[3]], clips[clips.length - 1]);
    if (r[2] < r[0] || r[3] < r[1] || !(r[2] > r[0] || r[3] > r[1])) return; // empty after clipping
    if (area(r) > pageArea * 0.5) return;                       // page backgrounds and huge clip shapes
    if (r[3] - r[1] < 2.5 && r[2] - r[0] > W * 0.5) return;     // horizontal rules across the page
    if (r[2] - r[0] < 1 && r[3] - r[1] < 1) return;
    if (r[3] < box[1] + (box[3] - box[1]) * 0.07 || r[1] > box[3] - (box[3] - box[1]) * 0.06) return; // header and footer art
    out.push(r);
  };
  const white = (cs: any, c: number[]) => {
    if (!c || !c.length) return false;
    const n = c.length;
    if (n === 4) return c.every((v) => v < 0.05);       // CMYK
    return c.every((v) => v > 0.95);                    // gray or RGB
  };
  const dev = new m.Device({
    fillPath(path: any, _eo: boolean, ctm: number[], cs: any, color: number[]) { if (!white(cs, color)) add(path.getBounds(null, ctm)); path.destroy?.(); },
    strokePath(path: any, stroke: any, ctm: number[]) { add(path.getBounds(stroke, ctm)); path.destroy?.(); },
    fillImage(img: any, ctm: number[]) {
      const xs = [ctm[4], ctm[4] + ctm[0], ctm[4] + ctm[2], ctm[4] + ctm[0] + ctm[2]];
      const ys = [ctm[5], ctm[5] + ctm[1], ctm[5] + ctm[3], ctm[5] + ctm[1] + ctm[3]];
      const r = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      if (r[2] - r[0] > 60 && r[3] - r[1] > 40) add(r); // skip logos and icons
      img.destroy?.();
    },
    fillShade(shade: any, ctm: number[]) { try { add(shade.getBounds(ctm)); } catch { /* ignore */ } },
    clipPath(path: any, _eo: boolean, ctm: number[]) { pushClip(path.getBounds(null, ctm)); path.destroy?.(); },
    clipStrokePath(path: any, stroke: any, ctm: number[]) { pushClip(path.getBounds(stroke, ctm)); path.destroy?.(); },
    clipText(text: any, ctm: number[]) { pushClip(text.getBounds(null, ctm)); text.destroy?.(); },
    clipStrokeText(text: any, stroke: any, ctm: number[]) { pushClip(text.getBounds(stroke, ctm)); text.destroy?.(); },
    clipImageMask(img: any, ctm: number[]) {
      const xs = [ctm[4], ctm[4] + ctm[0], ctm[4] + ctm[2], ctm[4] + ctm[0] + ctm[2]];
      const ys = [ctm[5], ctm[5] + ctm[1], ctm[5] + ctm[3], ctm[5] + ctm[1] + ctm[3]];
      pushClip([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]); img.destroy?.();
    },
    beginMask(bbox: number[]) { maskArea = [bbox[0], bbox[1], bbox[2], bbox[3]]; },
    endMask() { pushClip(maskArea); },
    popClip() { if (clips.length > 1) clips.pop(); },
  });
  try { page.run(dev, m.Matrix.identity); } finally { dev.close(); dev.destroy?.(); }
  return out;
}

// Local rule: group drawings that touch, keep the big groups, then grow each
// group to take in its title, labels and source line.
function localFigures(ink: R[], lines: Line[], box: R, body: number): R[] {
  let groups = ink.map((r) => r.slice() as R);
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
      if (near(groups[i], groups[j], 4)) { groups[i] = union(groups[i], groups[j]); groups.splice(j, 1); j--; changed = true; }
    }
  }
  groups = groups.filter((g) => g[2] - g[0] > 60 && g[3] - g[1] > 40);
  const grown = groups.map((g) => {
    for (let k = 0; k < 3; k++) {
      for (const l of lines) {
        if (!l.text.trim() || isBodyLine(l, box, body)) continue;
        const reach: R = [g[0] - 14, g[1] - 26, g[2] + 14, g[3] + 16];
        if (near(l.r, reach, 0) && l.r[2] - l.r[0] < (box[2] - box[0]) * 0.7) g = union(g, l.r);
      }
    }
    return g;
  });
  // Grown boxes that now overlap are one figure.
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < grown.length; i++) for (let j = i + 1; j < grown.length; j++) {
      if (near(grown[i], grown[j], 0)) { grown[i] = union(grown[i], grown[j]); grown.splice(j, 1); j--; changed = true; }
    }
  }
  return grown;
}

// A line of running text, as opposed to a chart label.
function isBodyLine(l: Line, box: R, body: number): boolean {
  return Math.abs(l.size - body) < 0.6 && l.r[2] - l.r[0] > (box[2] - box[0]) * 0.55;
}

// Tighten a box from the model: take in the drawings and labels that are
// mostly inside it, so a chart never loses an axis or its source line.
function snap(b: R, ink: R[], lines: Line[], body: number, box: R): R {
  let r = b;
  for (const k of ink) if (centerIn(k, b)) r = union(r, k);
  for (const l of lines) if (l.text.trim() && centerIn(l.r, b) && !isBodyLine(l, box, body)) r = union(r, l.r);
  return r;
}

function dedupe(boxes: R[]): R[] {
  const out: R[] = [];
  for (const b of boxes.sort((x, y) => area(y) - area(x))) {
    const inside = out.find((o) => { const i = clip(b, o); return i[2] > i[0] && i[3] > i[1] && area(i) > area(b) * 0.6; });
    if (inside) continue;
    out.push(b);
  }
  return out;
}

/* ---------------- rendering ---------------- */

function renderPng(m: any, doc: any, index: number, scale: number): Uint8Array {
  const page = doc.loadPage(index);
  const pix = page.toPixmap(m.Matrix.scale(scale, scale), m.ColorSpace.DeviceRGB, false, true);
  const png = pix.asPNG();
  pix.destroy?.(); page.destroy?.();
  return png;
}

// One figure, in grayscale (the Kindle shows 16 grays), about FIG_PX wide.
function renderFigure(m: any, doc: any, index: number, r: R): Uint8Array {
  const pad = 4;
  const x0 = r[0] - pad, y0 = r[1] - pad, x1 = r[2] + pad, y1 = r[3] + pad;
  const s = Math.min(3, FIG_PX / (x1 - x0));
  const page = doc.loadPage(index);
  const pix = new m.Pixmap(m.ColorSpace.DeviceGray, [Math.floor(x0 * s), Math.floor(y0 * s), Math.ceil(x1 * s), Math.ceil(y1 * s)], false);
  pix.clear(255);
  const dev = new m.DrawDevice(m.Matrix.identity, pix);
  try { page.run(dev, m.Matrix.scale(s, s)); } finally { dev.close(); dev.destroy?.(); }
  const png = pix.asPNG();
  pix.destroy?.(); page.destroy?.();
  return png;
}
export const mupdfForTest = mupdf;
