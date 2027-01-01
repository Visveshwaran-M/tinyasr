"use strict";
const $ = (id) => document.getElementById(id);
let active = null;  // the running recording
// Backend address: what was typed (remembered in this browser), else config.js, else this host.
// Deliberately not read from the page URL: a crafted link could then collect the API key.
const backend = () => new URL($("server").value.trim() || window.ASR_BACKEND || location.origin);
const api = (path) => new URL(path, backend());
$("server").value = localStorage.getItem("tinyasr.server") || window.ASR_BACKEND || "";

const join = (words) => words.reduce((s, w, i) => s + (i && !w.join && !/^\s/.test(w.text) ? " " : "") + w.text, "");
const base64url = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// the terms box, encoded for a header or subprotocol; empty when nothing was typed
const termList = (prefix) => ($("terms").value.trim() ? [prefix + base64url($("terms").value.trim())] : []);

function release(rec) {
  rec.stream?.getTracks().forEach((t) => t.stop());
  rec.audio?.close();
  rec.stream = rec.audio = null;
}

function end(rec, message) {
  release(rec);
  if (active !== rec) return;
  active = null;
  $("mic").textContent = "Record";
  $("mic").disabled = false;
  $("status").textContent = message;
}

async function start() {
  const rec = { words: [], sentAt: [], sent: 0, latencies: [] };
  active = rec;
  $("mic").disabled = true;
  $("final").textContent = $("tail").textContent = $("stats").textContent = "";
  $("status").textContent = "Connecting…";
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    rec.audio = new AudioContext();
    await rec.audio.audioWorklet.addModule("pcm-worklet.js");
    const url = api(`/v1/stream?lang=${encodeURIComponent($("lang").value)}`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    rec.ws = new WebSocket(url, ["tinyasr", "key." + base64url($("key").value), ...termList("ctx.")]);
  } catch (err) {
    return end(rec, "Could not start: " + err.message);
  }

  rec.ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === "ready") return listen(rec);
    if (m.type === "error") return end(rec, "Server error: " + m.error);
    for (const e of m.events) {
      if (e.type === "commit") rec.words.push(...e.words);
      if (e.type === "replace") rec.words = e.words;
      if (e.type === "commit" || e.type === "replace") $("tail").textContent = "";
      if (e.type === "partial") $("tail").textContent = join([...e.open, ...e.tail]);
    }
    $("final").textContent = join(rec.words);
    if (m.type === "done") return end(rec, "Done.");
    // results report how many samples are processed; the matching send time gives the round trip
    const at = rec.sentAt.findLast((s) => s.samples <= m.samples);
    if (!at) return;
    rec.latencies.push(performance.now() - at.time);
    const sorted = [...rec.latencies].sort((a, b) => a - b);
    const pct = (p) => Math.round(sorted[Math.ceil(p * sorted.length) - 1]);
    $("stats").textContent = `Round trip p50 ${pct(0.5)} ms · p95 ${pct(0.95)} ms · server compute ${m.ms} ms per 100 ms chunk`;
  };
  rec.ws.onclose = (ev) => end(rec, ev.reason || (ev.code === 1000 ? "Done." : "Connection failed: check the API key, backend address and allowed origins."));
}

function listen(rec) {
  const source = rec.audio.createMediaStreamSource(rec.stream);
  const node = new AudioWorkletNode(rec.audio, "pcm16");
  node.port.onmessage = ({ data }) => {
    if (rec.ws.readyState !== WebSocket.OPEN) return;
    rec.sent += data.byteLength / 2;
    rec.sentAt.push({ samples: rec.sent, time: performance.now() });
    rec.ws.send(data);
  };
  source.connect(node);
  $("mic").textContent = "Stop";
  $("mic").disabled = false;
  $("status").textContent = "Listening…";
}

$("mic").onclick = () => {
  if (!active) return start();
  release(active);
  $("mic").disabled = true;
  $("status").textContent = "Finishing…";
  active.ws.send('{"type":"stop"}');
};

// ---- files: converted to 16 kHz mono WAV here, transcribed by the backend ----
async function toWav(file) {
  const ctx = new AudioContext();
  const decoded = await ctx.decodeAudioData(await file.arrayBuffer()).finally(() => ctx.close());
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const pcm = (await offline.startRendering()).getChannelData(0);
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + pcm.length * 2, true); text(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, pcm.length * 2, true);
  pcm.forEach((v, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, v)) * 32767, true));
  return view.buffer;
}

$("file").onchange = async () => {
  const file = $("file").files[0];
  if (!file || active) return;
  $("mic").disabled = $("file").disabled = true;
  $("final").textContent = $("tail").textContent = $("stats").textContent = "";
  $("status").textContent = "Transcribing…";
  try {
    const started = performance.now();
    const res = await fetch(api(`/v1/transcribe?lang=${encodeURIComponent($("lang").value)}`), {
      method: "POST",
      headers: { Authorization: `Bearer ${$("key").value}`, ...(termList("").length && { "X-Context": termList("")[0] }) },
      body: await toWav(file),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    $("final").textContent = out.text;
    $("stats").textContent = `Total ${Math.round(performance.now() - started)} ms · server compute ${out.processingMs} ms`;
    $("status").textContent = "Done.";
  } catch (err) {
    $("status").textContent = "Failed: " + err.message;
  } finally {
    $("mic").disabled = $("file").disabled = false;
    $("file").value = "";
  }
};

// ---- language list from the backend ----
async function loadLanguages() {
  try {
    const { languages } = await (await fetch(api("/v1/languages"))).json();
    const names = new Intl.DisplayNames(["en"], { type: "language" });
    const label = (code) => {
      const [base, ...variant] = code.split(/[-_]/);
      return names.of(base) + (variant.length ? ` (${variant.join(", ")})` : "");
    };
    $("lang").replaceChildren(...languages.map((code) => new Option(label(code), code)).sort((a, b) => a.text.localeCompare(b.text)));
    $("lang").value = "en";
    $("status").textContent = "Connected. Enter the API key, then record.";
  } catch {
    $("status").textContent = "Cannot reach the backend: check the Backend URL and ALLOWED_ORIGINS.";
  }
}

$("server").onchange = () => {
  localStorage.setItem("tinyasr.server", $("server").value.trim());
  loadLanguages();
};
loadLanguages();
