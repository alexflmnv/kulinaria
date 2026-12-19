// Serverless function: the only place that knows the Anthropic API key.
// The browser sends {prompt, images, search, tier}; the reply streams back as
// newline-delimited JSON: {"d":"text delta"} ... then {"done":true,"text":"...","sources":[...]}.
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const hits = new Map(); // simple per-instance rate limit

export const config = { maxDuration: 300 };

function limited(ip) {
  const now = Date.now(), win = 60_000, max = Number(process.env.RATE_PER_MIN || 12);
  const arr = (hits.get(ip) || []).filter((t) => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > max;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export default async function handler(req, res) {
  if (req.method !== "POST") { res.statusCode = 405; return res.end(); }
  const pass = process.env.APP_PASSWORD || "";
  if (pass && req.headers["x-app-key"] !== pass) { res.statusCode = 401; return res.end("unauthorized"); }
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0];
  if (limited(ip)) { res.statusCode = 429; return res.end("slow down"); }

  let body;
  try { body = await readBody(req); } catch { res.statusCode = 400; return res.end("bad json"); }
  const prompt = String(body.prompt || "").slice(0, 20000);
  if (!prompt) { res.statusCode = 400; return res.end("empty"); }
  const images = (Array.isArray(body.images) ? body.images : []).slice(0, 2)
    .filter((i) => i && /^image\/(jpeg|png|webp|gif)$/.test(i.media_type) && typeof i.data === "string" && i.data.length < 7_000_000);

  const content = [
    ...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.media_type, data: i.data } })),
    { type: "text", text: prompt },
  ];
  const messages = [{ role: "user", content }];
  const params = {
    model: MODEL,
    max_tokens: 64000,
    output_config: { effort: body.tier === "complex" ? "medium" : "low" },
    system: "Ты — помощник кулинарного приложения на русском языке. Отвечай точно в запрошенном формате. Когда просят JSON, выводи только JSON без пояснений и без markdown.",
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages,
  };
  if (body.search) params.tools = [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }];

  res.statusCode = 200;
  res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  const send = (o) => res.write(JSON.stringify(o) + "\n");

  try {
    let text = "", sources = [], final;
    // A web-search turn can pause; send it back so the server continues (at most 3 times).
    for (let round = 0; round < 4; round++) {
      const stream = client.beta.messages.stream(params);
      stream.on("text", (d) => { text += d; send({ d }); });
      final = await stream.finalMessage();
      for (const b of final.content) {
        if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
          for (const r of b.content) if (r.url && /^https:\/\//.test(r.url)) sources.push({ url: r.url, title: r.title || r.url });
        }
      }
      if (final.stop_reason !== "pause_turn") break;
      params.messages = [...messages, { role: "assistant", content: final.content }];
    }
    if (final.stop_reason === "refusal") { send({ error: "refusal" }); return res.end(); }
    send({ done: true, text, sources: sources.slice(0, 10), truncated: final.stop_reason === "max_tokens" });
  } catch (err) {
    console.error(err);
    const code = err instanceof Anthropic.RateLimitError ? "rate_limited"
      : err instanceof Anthropic.AuthenticationError ? "server_key"
      : "server";
    send({ error: code });
  }
  res.end();
}
