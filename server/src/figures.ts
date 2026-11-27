// Find the figures on PDF pages with a vision model. Each page goes in as an
// image; the model answers with one box per chart, diagram, photo or table.
// xAI (Grok) when XAI_API_KEY is set, else Claude when ANTHROPIC_API_KEY is set.
import Anthropic from "@anthropic-ai/sdk";
import type { Log } from "./articles";

export interface FigureKeys { xai?: string; xaiModel?: string; anthropic?: string }
type R = [number, number, number, number];

const CLAUDE_MODEL = "claude-opus-5-5";
const XAI_DEFAULT_MODEL = "grok-4";
const CONCURRENCY = 4;

const prompt = (w: number, h: number) => `This image is one page of a PDF, ${w} x ${h} pixels.

Find every figure on the page: charts, graphs, diagrams, maps, photos, and tables.
- Give each figure its own box, even when two or three sit side by side.
- Put the figure's title, subtitle, legend, axis labels and its "Source:" line inside its box.
- Do not box running body text, headings between paragraphs, page headers, page footers, or small logos and icons.
- Coordinates are pixels, origin at the top left: [left, top, right, bottom].

Reply with JSON only, no other text: {"figures": [[left, top, right, bottom], ...]}. If the page has no figures, reply {"figures": []}.`;

export async function aiFigures(
  keys: FigureKeys,
  pages: { index: number; png: Uint8Array; scale: number; box: R }[],
  log: Log,
): Promise<Map<number, R[]>> {
  const out = new Map<number, R[]>();
  const provider = keys.xai ? "xai" : "claude";
  let tokens = 0;
  const queue = pages.slice();
  const worker = async () => {
    for (let p; (p = queue.shift());) {
      const w = Math.round((p.box[2] - p.box[0]) * p.scale), h = Math.round((p.box[3] - p.box[1]) * p.scale);
      const { text, used } = provider === "xai" ? await askXai(keys, p.png, prompt(w, h)) : await askClaude(keys.anthropic!, p.png, prompt(w, h));
      tokens += used;
      out.set(p.index, parse(text).map((b) => [b[0] / p.scale + p.box[0], b[1] / p.scale + p.box[1], b[2] / p.scale + p.box[0], b[3] / p.scale + p.box[1]] as R));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pages.length) }, worker));
  await log("info", `AI figure finder (${provider === "xai" ? keys.xaiModel || XAI_DEFAULT_MODEL : CLAUDE_MODEL}): ${pages.length} pages, ${tokens} tokens`);
  return out;
}

function parse(text: string): R[] {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error(`no JSON in the answer: ${text.slice(0, 120)}`);
  const j = JSON.parse(m[0]);
  return (j.figures || [])
    .map((f: any) => (Array.isArray(f) ? f : f?.box))
    .filter((b: any) => Array.isArray(b) && b.length === 4 && b.every((v: any) => typeof v === "number"))
    .map((b: number[]) => [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])] as R);
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function askXai(keys: FigureKeys, png: Uint8Array, text: string): Promise<{ text: string; used: number }> {
  const body = {
    model: keys.xaiModel || XAI_DEFAULT_MODEL,
    temperature: 0,
    messages: [{ role: "user", content: [
      { type: "image_url", image_url: { url: `data:image/png;base64,${b64(png)}`, detail: "high" } },
      { type: "text", text },
    ] }],
  };
  const r = await fetch("https://api.x.ai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${keys.xai}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw new Error(`xAI HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as any;
  return { text: String(j.choices?.[0]?.message?.content || ""), used: j.usage?.total_tokens || 0 };
}

async function askClaude(key: string, png: Uint8Array, text: string): Promise<{ text: string; used: number }> {
  const client = new Anthropic({ apiKey: key });
  const res = await client.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: 1024,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64(png) } },
      { type: "text", text },
    ] }],
  } as any);
  if (res.stop_reason === "refusal") throw new Error("refused");
  const out = res.content.map((b: any) => (b.type === "text" ? b.text : "")).join("");
  return { text: out, used: res.usage.input_tokens + res.usage.output_tokens };
}
