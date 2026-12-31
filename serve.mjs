// Local static server for the tinyasr web demo. No dependencies.
// Usage: node serve.mjs [port]   ->   http://localhost:8080/web/
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2]) || 8080;
// Only what the demo needs is reachable; the rest of the checkout is not served.
const ALLOWED = ["web", "models"].map((d) => join(ROOT, d) + sep);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  // No Content-Encoding on purpose: the page unpacks .gz itself and needs Content-Length for progress.
  ".gz": "application/gzip",
};

function reply(res, status, headers = {}) {
  res.writeHead(status, headers).end();
}

createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/" || pathname === "/web") return reply(res, 302, { Location: "/web/" });

    let file = join(ROOT, decodeURIComponent(pathname));
    if (pathname.endsWith("/")) file = join(file, "index.html");
    if (!ALLOWED.some((dir) => file.startsWith(dir))) return reply(res, 404);

    const info = await stat(file);
    if (!info.isFile()) return reply(res, 404);

    res.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Content-Length": info.size,
      // Cross-origin isolation enables SharedArrayBuffer, i.e. multi-threaded WebAssembly.
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    createReadStream(file)
      .on("error", () => res.destroy())
      .pipe(res);
  } catch {
    reply(res, 404);
  }
  // Loopback only: not reachable from the network.
}).listen(PORT, "127.0.0.1", () => console.log(`tinyasr demo: http://localhost:${PORT}/web/`));
