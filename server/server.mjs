// Server-side speech recognition: REST for files, WebSocket for live audio.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { WebSocketServer } from "ws";
import { LANGUAGES } from "./languages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const env = process.env;
const PORT = Number(env.PORT) || 3000;
const HOST = env.HOST || "127.0.0.1";
const API_KEY = env.API_KEY || "";
const WORKERS = Number(env.WORKERS) || Math.max(1, availableParallelism() - 1);
const MAX_STREAMS = Number(env.MAX_STREAMS) || WORKERS;
const MAX_UPLOAD = 25 * 1024 * 1024;        // about 13 minutes of 16 kHz mono
const MAX_BACKLOG = 10 * 16000;             // samples waiting before a stream is dropped as overloaded
const MAX_STREAM = 30 * 60 * 16000;         // samples per live stream
const IDLE_MS = 30_000;

if (API_KEY.length < 16) {
  console.error("Set API_KEY (at least 16 characters).");
  process.exit(1);
}

// ---- worker pool ----
const pool = [];
function startWorker(slot) {
  const worker = new Worker(join(HERE, "worker.mjs"), { workerData: { root: ROOT, preload: env.PRELOAD || "" } });
  const w = { worker, up: false, load: 0, jobs: new Map() };
  pool[slot] = w;
  worker.on("message", (m) => {
    if (m.type === "up") w.up = true;
    else w.jobs.get(m.id)?.(m);
  });
  worker.on("error", (err) => console.error("worker:", err.message));
  worker.on("exit", () => {
    for (const notify of w.jobs.values()) notify({ type: "error", error: "engine restarted, retry" });
    w.jobs.clear();
    setTimeout(() => startWorker(slot), 1000);
  });
}
for (let i = 0; i < WORKERS; i++) startWorker(i);

const leastBusy = () => pool.filter((w) => w.up).sort((a, b) => a.load - b.load)[0];

// ---- auth ----
const digest = (s) => createHash("sha256").update(s).digest();
const authorized = (key) => timingSafeEqual(digest(key), digest(API_KEY));

// ---- browser origins ----
// Pages on other hosts (e.g. the Vercel frontend) must be listed in ALLOWED_ORIGINS, comma-separated, no trailing slash.
const ORIGINS = new Set((env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean));
function originAllowed(req) {
  const { origin, host } = req.headers;
  if (!origin) return true; // not a browser: the API key still applies
  return ORIGINS.has(origin) || origin === `https://${host}` || origin === `http://${host}`;
}

// Terms to boost travel base64url-encoded in a header or subprotocol, not in the URL: they may be personal names.
const decodeTerms = (value) => Buffer.from(value ?? "", "base64url").toString().slice(0, 500);

// ---- HTTP ----
const STATIC = new Map(
  [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/client.js", "client.js", "text/javascript; charset=utf-8"],
    ["/config.js", "config.js", "text/javascript; charset=utf-8"],
    ["/pcm-worklet.js", "pcm-worklet.js", "text/javascript; charset=utf-8"],
  ].map(([url, file, type]) => [url, { body: readFileSync(join(HERE, "public", file)), type }]),
);

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_UPLOAD) throw Object.assign(new Error("file too large (25 MB max)"), { status: 413 });
    parts.push(part);
  }
  return Buffer.concat(parts);
}

const toFloat = (buf) => {
  const out = new Float32Array(Math.floor(buf.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
  return out;
};

function parseWav(buf) {
  const bad = (message) => Object.assign(new Error(message), { status: 415 });
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw bad("not a WAV file");
  let format;
  for (let off = 12; off + 8 <= buf.length; ) {
    const id = buf.toString("ascii", off, off + 4), size = buf.readUInt32LE(off + 4), body = off + 8;
    if (id === "fmt " && body + 16 <= buf.length)
      format = [buf.readUInt16LE(body), buf.readUInt16LE(body + 2), buf.readUInt32LE(body + 4), buf.readUInt16LE(body + 14)];
    if (id === "data") {
      if (String(format) !== "1,1,16000,16") throw bad("WAV must be 16 kHz, mono, 16-bit PCM");
      return toFloat(buf.subarray(body, body + size));
    }
    off = body + size + (size % 2);
  }
  throw bad("WAV has no audio data");
}

async function transcribe(req, res, lang) {
  const terms = decodeTerms(req.headers["x-context"]);
  if (!LANGUAGES.has(lang)) return send(res, 400, { error: "unknown language" });
  const pcm = parseWav(await readBody(req));
  const w = leastBusy();
  if (!w) return send(res, 503, { error: "starting up" }, { "Retry-After": "5" });
  if (w.load >= 4) return send(res, 429, { error: "server busy" }, { "Retry-After": "5" });
  const id = randomUUID();
  w.load++;
  try {
    const out = await new Promise((resolve) => {
      w.jobs.set(id, resolve);
      w.worker.postMessage({ type: "file", id, lang, pcm, terms }, [pcm.buffer]);
    });
    if (out.type === "error") return send(res, 500, { error: out.error });
    const { text, words, processingMs } = out;
    send(res, 200, { text, words, processingMs });
  } finally {
    w.jobs.delete(id);
    w.load--;
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && STATIC.has(url.pathname)) {
      const { body, type } = STATIC.get(url.pathname);
      res.writeHead(200, { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache" });
      return res.end(body);
    }
    if (req.headers.origin && originAllowed(req)) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Context",
        "Access-Control-Max-Age": "600",
      });
      return res.end();
    }
    if (req.method === "GET" && url.pathname === "/v1/languages") return send(res, 200, { languages: [...LANGUAGES.keys()] });
    if (req.method === "GET" && url.pathname === "/health") {
      const up = pool.filter((w) => w.up).length;
      return send(res, up ? 200 : 503, { workers: up, streams });
    }
    if (req.method === "POST" && url.pathname === "/v1/transcribe") {
      if (!authorized(req.headers.authorization?.replace(/^Bearer /, "") ?? "")) return send(res, 401, { error: "unauthorized" });
      return await transcribe(req, res, url.searchParams.get("lang") || "en");
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    if (!err.status) console.error("request:", err.message);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : "internal error" }, { Connection: "close" });
  }
});

// ---- WebSocket: /v1/stream?lang=en ----
// Client -> server: binary 16 kHz mono 16-bit PCM; text {"type":"stop"} to finish.
// Server -> client: ready | events | done | error (JSON).
let streams = 0;
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, handleProtocols: () => "tinyasr" });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
  // browsers cannot set headers on a WebSocket, so the key travels as a subprotocol, never in the URL (URLs get logged)
  const key = Buffer.from(offered.find((p) => p.startsWith("key."))?.slice(4) ?? "", "base64url").toString();
  const reject = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  if (url.pathname !== "/v1/stream") return reject("404 Not Found");
  if (!originAllowed(req)) return reject("403 Forbidden");
  if (!authorized(key)) return reject("401 Unauthorized");
  const lang = url.searchParams.get("lang") || "en";
  if (!LANGUAGES.has(lang)) return reject("400 Bad Request");
  const terms = decodeTerms(offered.find((p) => p.startsWith("ctx."))?.slice(4));
  wss.handleUpgrade(req, socket, head, (ws) => stream(ws, lang, terms));
});

function stream(ws, lang, terms) {
  const w = leastBusy();
  if (!w || streams >= MAX_STREAMS) return ws.close(1013, "server busy");
  const id = randomUUID();
  let sent = 0, processed = 0, stopping = false, idle;
  streams++;
  w.load++;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ws.close(1001, "idle"), IDLE_MS);
  };
  touch();

  w.jobs.set(id, (m) => {
    if (m.samples) processed = m.samples;
    if (ws.readyState !== ws.OPEN) return;
    const { id: _, ...out } = m;
    ws.send(JSON.stringify(out));
    if (m.type === "done" || m.type === "error") ws.close(1000);
  });
  w.worker.postMessage({ type: "open", id, lang, terms });

  ws.on("message", (data, binary) => {
    touch();
    if (stopping) return;
    if (!binary) {
      if (data.toString() !== '{"type":"stop"}') return ws.close(1003, "unknown message");
      stopping = true;
      return w.worker.postMessage({ type: "close", id, finish: true });
    }
    const pcm = toFloat(data);
    sent += pcm.length;
    if (sent - processed > MAX_BACKLOG) return ws.close(1013, "server overloaded");
    if (sent > MAX_STREAM) return ws.close(1009, "stream too long");
    w.worker.postMessage({ type: "audio", id, pcm }, [pcm.buffer]);
  });
  ws.on("error", () => ws.terminate());
  ws.on("close", () => {
    clearTimeout(idle);
    streams--;
    w.load--;
    w.jobs.delete(id);
    if (!stopping) w.worker.postMessage({ type: "close", id, finish: false });
  });
}

server.listen(PORT, HOST, () => console.log(`tinyasr server on http://${HOST}:${PORT} (${WORKERS} workers, ${MAX_STREAMS} live streams)`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
