// A short abstract for the top of each article, like the abstract of a paper.
// Claude reads the cleaned article text and writes one paragraph. It must only
// restate what the article says. If this fails, the article ships without one.
import Anthropic from "@anthropic-ai/sdk";
import type { Log } from "./articles";

const MODEL = "claude-opus-5-5";
const MAX_INPUT_CHARS = 120_000; // about 30k tokens; long reads get their opening and most of the body

const SYSTEM = `You write the abstract that goes at the top of an article on an e-reader, like the abstract of an academic paper.

Rules:
- One paragraph, 3 to 5 sentences, at most 110 words.
- State the article's main claim or question first, then the key evidence or steps, then the conclusion or what the reader should take away.
- Restate only what the article says. Do not add facts, opinions, praise, or criticism.
- Write in plain present tense ("The author argues…", "The essay shows…"). No preamble, no heading, no bullet points, no markdown.
- If the text is not an article (an error page, a paywall notice, a list of links), reply with exactly: NONE`;

export function plainText(xhtml: string): string {
  return xhtml
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|h[1-6]|li|blockquote|figcaption|pre|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

export async function writeAbstract(key: string, a: { title: string; author: string; site: string; xhtml: string }, log: Log): Promise<string> {
  let text = plainText(a.xhtml);
  if (text.length > MAX_INPUT_CHARS) text = text.slice(0, MAX_INPUT_CHARS) + "\n\n[…the article continues]";
  const client = new Anthropic({ apiKey: key });
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    output_config: { effort: "low" },
    system: SYSTEM,
    messages: [{
      role: "user",
      content: `Title: ${a.title}\nAuthor: ${a.author || "unknown"}\nSite: ${a.site || "unknown"}\n\n<article>\n${text}\n</article>`,
    }],
  } as any);
  if (res.stop_reason === "refusal") throw new Error("refused");
  const out = res.content.map((b: any) => (b.type === "text" ? b.text : "")).join("").replace(/\s+/g, " ").trim();
  await log("info", `abstract: ${res.usage.input_tokens} in / ${res.usage.output_tokens} out tokens`);
  if (!out || out === "NONE" || out.length > 1200) return "";
  return out;
}
