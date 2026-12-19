// Local run without hosting: `ANTHROPIC_API_KEY=... node dev/local-server.mjs`, then open http://localhost:3000
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import handler from "../api/claude.js";

const root = new URL("..", import.meta.url).pathname;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/manifest+json", ".json": "application/json" };
http.createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path === "/api/claude") return handler(req, res);
  const file = normalize(join(root, path === "/" ? "index.html" : path));
  if (!file.startsWith(root) || file.includes("/api/") || file.includes("/dev/") || file.includes("/node_modules/")) { res.statusCode = 404; return res.end(); }
  try { const data = await readFile(file); res.setHeader("content-type", types[extname(file)] || "application/octet-stream"); res.end(data); }
  catch { res.statusCode = 404; res.end("not found"); }
}).listen(process.env.PORT || 3000, () => console.log("http://localhost:" + (process.env.PORT || 3000)));
