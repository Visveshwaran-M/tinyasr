// One recognition engine (WASM instance) per worker thread. Holds its loaded models and live sessions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { gunzipSync } from "node:zlib";
import { LANGUAGES } from "./languages.mjs";

const { root, preload } = workerData;
const relaxed = readFileSync(join(root, "web", "tinyasr-relaxed.wasm"));
const wasm = WebAssembly.validate(relaxed) ? relaxed : readFileSync(join(root, "web", "tinyasr.wasm"));
const { instance } = await WebAssembly.instantiate(wasm, { env: { now: () => performance.now() / 1000 } });
const x = instance.exports;

const BEAM = 1;
const TERM_BEAM = 4;           // used when terms are given: biasing only works in beam search
const TERM_SCORE = 2.5;
const FILE_STEP = 5 * 16000;   // samples per file step; the loop yields between steps so live streams keep moving
const models = new Map();      // file -> model pointer
const sessions = new Map();    // stream id -> { ptr, samples }

// memory can grow on any call, so views are always taken fresh
const mem = () => new Uint8Array(x.memory.buffer);
const str = (p) => {
  if (!p) return null;
  const m = mem();
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.subarray(p, e));
};
const put = (bytes) => {
  const p = x.tinyasr_alloc(bytes.length);
  mem().set(bytes, p);
  return [p, bytes.length];
};
const free = ([p, n]) => x.tinyasr_dealloc(p, n);

function withError(call) {
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const result = call(err, 512);
  const message = str(err);
  x.tinyasr_dealloc(err, 512);
  if (!result) throw new Error(message || "recognition engine error");
  return result;
}

const gz = (name) => gunzipSync(readFileSync(join(root, "models", `${name}.gz`)));
const vad = gz("silero_vad.onnx");
const para = gz("tinypar.tpar");

function model(lang) {
  const file = LANGUAGES.get(lang);
  if (models.has(file)) return models.get(file);
  const data = put(gz(file)), v = put(vad);
  const m = withError((err, n) => x.tinyasr_load(...data, ...v, err, n));
  free(data);
  free(v);
  const p = put(para), pe = x.tinyasr_alloc(256);
  x.tinyasr_set_para(m, ...p, pe, 256);
  free(p);
  x.tinyasr_dealloc(pe, 256);
  models.set(file, m);
  return m;
}

function withLang(lang, call) {
  const l = put(new TextEncoder().encode(lang + "\0"));
  try {
    return withError((err, n) => call(l[0], err, n));
  } finally {
    free(l);
  }
}

function withPcm(pcm, call) {
  const bytes = pcm.length * 4;
  const p = x.tinyasr_alloc(bytes);
  new Float32Array(x.memory.buffer, p, pcm.length).set(pcm);
  try {
    return call(p);
  } finally {
    x.tinyasr_dealloc(p, bytes);
  }
}

// names / technical terms sent by the client: the engine favours them while decoding
function boost(set, target, terms) {
  if (!terms) return;
  const t = put(new TextEncoder().encode(terms + "\0"));
  set(target, t[0], 0, 0, TERM_SCORE);
  free(t);
}

async function transcribe({ lang, pcm, terms }) {
  const m = model(lang);
  const f = withLang(lang, (l, err, n) => x.tinyasr_file_new(m, l, terms ? TERM_BEAM : BEAM, err, n));
  boost(x.tinyasr_file_set_context, f, terms);
  const words = [];
  const drain = () => {
    for (let r; (r = x.tinyasr_file_next(f)); ) words.push(...JSON.parse(str(r)));
  };
  const start = performance.now();
  try {
    for (let off = 0; off < pcm.length; off += FILE_STEP) {
      const part = pcm.subarray(off, off + FILE_STEP);
      withPcm(part, (p) => x.tinyasr_file_push(f, p, part.length));
      drain();
      await yieldLoop();
    }
    x.tinyasr_file_finish(f);
    drain();
  } finally {
    x.tinyasr_file_free(f);
  }
  const text = words.reduce((out, w, i) => out + (i && !w.join && !/^\s/.test(w.text) ? " " : "") + w.text, "");
  return { text, words, processingMs: Math.round(performance.now() - start) };
}

const handlers = {
  open({ id, lang, terms }) {
    const m = model(lang);
    const ptr = withLang(lang, (l, err, n) => x.tinyasr_session_new(m, l, x.tinyasr_clock(), terms ? TERM_BEAM : BEAM, 0, err, n));
    boost(x.tinyasr_session_set_context, ptr, terms);
    sessions.set(id, { ptr, samples: 0 });
    parentPort.postMessage({ id, type: "ready" });
  },
  audio({ id, pcm }) {
    const s = sessions.get(id);
    if (!s) return;
    const start = performance.now();
    const events = JSON.parse(str(withPcm(pcm, (p) => x.tinyasr_session_push(s.ptr, p, pcm.length))));
    s.samples += pcm.length;
    parentPort.postMessage({ id, type: "events", events, samples: s.samples, ms: Math.round(performance.now() - start) });
  },
  // finish: return the final words; otherwise just release the session
  close({ id, finish }) {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    if (finish) {
      const events = JSON.parse(str(x.tinyasr_session_finish(s.ptr)));
      parentPort.postMessage({ id, type: "done", events });
    }
    x.tinyasr_session_free(s.ptr);
  },
  async file(msg) {
    parentPort.postMessage({ id: msg.id, type: "result", ...(await transcribe(msg)) });
  },
};

parentPort.on("message", async (msg) => {
  try {
    await handlers[msg.type](msg);
  } catch (err) {
    // a WASM trap leaves the instance unusable: let the thread die, the server starts a fresh one
    if (err instanceof WebAssembly.RuntimeError) process.exit(1);
    parentPort.postMessage({ id: msg.id, type: "error", error: err.message });
  }
});

if (preload) model(preload);
parentPort.postMessage({ type: "up" });
