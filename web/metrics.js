// Timing capture and display for the tinyasr demo. index.html calls the Metrics.* hooks; nothing leaves the browser.
"use strict";

window.Metrics = (() => {
  const el = id => document.getElementById(id);
  const now = () => performance.now();
  const MIC_CHUNK_SEC = 0.04;  // the worklet hands over audio in ~40 ms pieces

  const history = [];                      // finished runs, newest first
  const model = { fetch: null, load: null }; // last model download (from the local server) and load
  let run = null;                          // the current or last run
  const levels = [];                       // recent mic peaks for the waveform
  let dirty = true;

  const newRun = (kind, name) => ({
    kind, name, t0: now(), end: null, audio: 0, compute: 0, lat: [], delays: [], words: 0,
    firstWord: null, firstResult: null, finalize: null, decode: null, lid: null,
    firstChunk: null, stopAt: null, transcribeAt: null, done: false,
  });

  // ---- formatting ----
  const ms = v => v == null ? "–" : v >= 1000 ? (v / 1000).toFixed(2) + " s" : Math.round(v) + " ms";
  const sec = v => v == null || !v ? "–" : v.toFixed(1) + " s";
  const speed = r => r && r.compute > 0 && r.audio > 0 ? (r.audio * 1000 / r.compute).toFixed(1) + "×" : "–";
  const pct = (a, p) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.ceil(p * a.length) - 1)] : null;
  const elapsed = r => r ? (r.end ?? now()) - r.t0 : null;

  // ---- hooks ----
  function recStart() { run = newRun("Mic", "Recording " + new Date().toLocaleTimeString()); levels.length = 0; dirty = true; }

  function audio(x) {
    if (!run || run.done) return 0;
    if (run.firstChunk == null) run.firstChunk = now();
    run.audio += x.length / 16000;
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    levels.push(peak);
    if (levels.length > 200) levels.shift();
    dirty = true;
    return run.audio;
  }

  // one live chunk came back from the worker; words = the transcript of this recording as now shown
  function chunk(t, words, reset) {
    if (!run || run.done || run.kind !== "Mic") return;
    const trip = now() - t.sent;
    run.compute += t.ms;
    run.lat.push(trip);
    if (!reset && words.length > run.words) {
      const last = words[words.length - 1];
      // how far the newest word trails the speech: audio already heard past its end, plus processing and mic buffer
      if (Number.isFinite(last.end)) run.delays.push(Math.max(0, t.at - last.end + MIC_CHUNK_SEC) * 1000 + trip);
      if (run.firstWord == null && run.firstChunk != null)
        run.firstWord = Math.max(0, now() - run.firstChunk + MIC_CHUNK_SEC * 1000 - words[0].start * 1000);
    }
    run.words = words.length;
    dirty = true;
  }

  function recStop() { if (run && run.kind === "Mic") run.stopAt = now(); }

  function stopped(t) {
    if (!run || run.done || run.kind !== "Mic" || run.stopAt == null) return;
    run.compute += t.ms;
    run.finalize = now() - run.stopAt;
    finish();
  }

  function fileStart(name) { run = newRun("File", name); levels.length = 0; dirty = true; }
  function decoded(audioSec) { if (run) { run.decode = now() - run.t0; run.audio = audioSec; dirty = true; } }
  function transcribeStart() { if (run) run.transcribeAt = now(); }

  function fileResult(words) {
    if (!run || run.done || run.kind !== "File" || run.transcribeAt == null) return;
    if (run.firstResult == null && words.length) run.firstResult = now() - run.transcribeAt;
    run.words = words.length;
    dirty = true;
  }

  function fileDone(t) {
    if (!run || run.done || run.kind !== "File") return;
    run.compute = t.ms;
    finish();
  }

  function lid(duration) { if (run && !run.done) { run.lid = duration; dirty = true; } }
  function modelFetched(duration) { model.fetch = duration; dirty = true; }
  function modelLoaded(duration) { model.load = duration; dirty = true; }
  function abort() { if (run) { run.done = true; run.end = now(); dirty = true; } }

  function finish() {
    run.done = true;
    run.end = now();
    history.unshift(run);
    dirty = true;
  }

  // ---- display ----
  const HELP = {
    "Time taken": "Wall-clock time for the whole run: from pressing Record (or choosing a file) until the final text is ready.",
    "Audio length": "Duration of the audio that was recorded or loaded.",
    "Processing time": "Time the engine spent computing the transcript. Pauses and waiting are not counted.",
    "Speed (× real time)": "Audio length ÷ processing time. 1.5× means 1.5 s of audio is processed per second. Below 1× the engine falls behind live speech.",
    "Chunk latency, last": "Time for the latest ~40 ms audio piece to be processed and returned. Small values mean it needed little new computing.",
    "Chunk latency p50 / p95": "p50: half of the audio pieces returned faster than this (typical). p95: 95% returned faster than this (near worst case).",
    "First word latency": "Delay between the start of your first word and that word appearing on screen.",
    "Text delay, median": "Typical gap between saying a word and seeing it, measured each time new text appears.",
    "Finalize after Stop": "Time from pressing Stop until the final transcript is ready.",
    "Audio decode": "Time the browser took to read the file and convert it to 16 kHz mono audio.",
    "First result": "Time from the start of transcription until the first piece of text appeared.",
    "Language detection": "Time of the latest spoken-language check. It shows – when you pick a language yourself.",
    "Model fetch (local)": "Time to read the model file from your local server into the browser. No internet is involved.",
    "Model load": "Time to prepare the model in memory. It happens once per model in each tab.",
  };

  // built once and kept, so an open explanation and keyboard focus survive the refreshes
  const cache = new Map();
  function tile(label) {
    let t = cache.get(label);
    if (t) return t;
    const d = document.createElement("div"), s = document.createElement("span"), b = document.createElement("b"),
      i = document.createElement("button"), p = document.createElement("p");
    d.className = "tile";
    s.textContent = label;
    i.type = "button"; i.className = "info"; i.textContent = "i";
    i.setAttribute("aria-label", "What is " + label + "?");
    i.setAttribute("aria-expanded", "false");
    p.className = "help"; p.textContent = HELP[label]; p.hidden = true;
    i.onclick = () => { p.hidden = !p.hidden; i.setAttribute("aria-expanded", String(!p.hidden)); };
    s.append(i);
    d.append(s, b, p);
    cache.set(label, t = { d, b });
    return t;
  }

  function tiles() {
    const r = run, live = !r || r.kind === "Mic";
    const data = [
      ["Time taken", r ? ms(elapsed(r)) : "–"],
      ["Audio length", sec(r?.audio)],
      ["Processing time", r?.compute ? ms(r.compute) : "–"],
      ["Speed (× real time)", speed(r)],
      ...(live ? [
        ["Chunk latency, last", ms(r?.lat.at(-1))],
        ["Chunk latency p50 / p95", r?.lat.length ? `${ms(pct(r.lat, .5))} / ${ms(pct(r.lat, .95))}` : "–"],
        ["First word latency", ms(r?.firstWord)],
        ["Text delay, median", ms(pct(r?.delays ?? [], .5))],
        ["Finalize after Stop", ms(r?.finalize)],
      ] : [
        ["Audio decode", ms(r.decode)],
        ["First result", ms(r.firstResult)],
      ]),
      ["Language detection", ms(r?.lid)],
      ["Model fetch (local)", ms(model.fetch)],
      ["Model load", ms(model.load)],
    ];
    const nodes = data.map(([label, value]) => {
      const t = tile(label);
      t.b.textContent = value;
      return t.d;
    });
    const box = el("tiles");
    // swap the tiles only when the set changes (mic <-> file run)
    if (nodes.length !== box.children.length || nodes.some((n, k) => box.children[k] !== n)) box.replaceChildren(...nodes);
  }

  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  function fit(canvas) {
    const ratio = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    }
    const g = canvas.getContext("2d");
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, h);
    return { g, w, h };
  }

  function wave() {
    const { g, w, h } = fit(el("wave"));
    g.fillStyle = css(run && !run.done && run.kind === "Mic" ? "--live" : "--faint");
    const bars = Math.floor(w / 4), shown = levels.slice(-bars);
    for (let i = 0; i < bars; i++) {
      const v = shown[i - (bars - shown.length)] || 0, bh = Math.max(2, Math.min(1, Math.sqrt(v)) * h);
      g.fillRect(i * 4, (h - bh) / 2, 2, bh);
    }
  }

  const PAD = { l: 54, r: 8, t: 8, b: 18 };
  let hover = null;  // pointer x in the chart, CSS px

  function chart() {
    const { g, w, h } = fit(el("latchart")), tip = el("tip");
    const all = run?.kind === "Mic" ? run.lat : [], data = all.slice(-150), first = all.length - data.length;
    g.font = "11px system-ui, sans-serif";
    g.fillStyle = css("--muted");
    if (data.length < 2) {
      tip.style.display = "none";
      g.textAlign = "center";
      g.fillText("Record to see live latency", w / 2, h / 2);
      return;
    }
    const step = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000].find(s => s * 4 >= Math.max(...data)) || 25000;
    const top = step * Math.max(1, Math.ceil(Math.max(...data) / step));
    const X = i => PAD.l + i / (data.length - 1) * (w - PAD.l - PAD.r);
    const Y = v => PAD.t + (1 - v / top) * (h - PAD.t - PAD.b);
    g.textAlign = "right"; g.textBaseline = "middle"; g.lineWidth = 1; g.strokeStyle = css("--line");
    for (let v = 0; v <= top; v += step) {
      g.beginPath(); g.moveTo(PAD.l, Y(v)); g.lineTo(w - PAD.r, Y(v)); g.stroke();
      g.fillText(v + " ms", PAD.l - 6, Y(v));
    }
    g.textBaseline = "alphabetic";
    g.textAlign = "left"; g.fillText("chunk " + (first + 1), PAD.l, h - 4);
    g.textAlign = "right"; g.fillText("chunk " + all.length, w - PAD.r, h - 4);
    g.strokeStyle = css("--series"); g.lineWidth = 2; g.lineJoin = "round";
    g.beginPath();
    data.forEach((v, i) => i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v)));
    g.stroke();
    if (hover == null) { tip.style.display = "none"; return; }
    const i = Math.max(0, Math.min(data.length - 1, Math.round((hover - PAD.l) / (w - PAD.l - PAD.r) * (data.length - 1))));
    g.strokeStyle = css("--faint"); g.lineWidth = 1;
    g.beginPath(); g.moveTo(X(i), PAD.t); g.lineTo(X(i), h - PAD.b); g.stroke();
    g.fillStyle = css("--series"); g.strokeStyle = css("--surface"); g.lineWidth = 2;
    g.beginPath(); g.arc(X(i), Y(data[i]), 4, 0, 7); g.fill(); g.stroke();
    tip.textContent = `chunk ${first + i + 1}: ${ms(data[i])}`;
    tip.style.display = "block";
    tip.style.left = Math.max(0, Math.min(w - tip.offsetWidth, X(i) - tip.offsetWidth / 2)) + "px";
    tip.style.top = Math.max(0, Y(data[i]) - 30) + "px";
  }

  const COLUMNS = ["Run", "Audio", "Total", "Processing", "Speed", "p50", "p95", "First word / result", "Finalize"];
  const row = r => [
    r.name, sec(r.audio), ms(elapsed(r)), ms(r.compute), speed(r), ms(pct(r.lat, .5)), ms(pct(r.lat, .95)),
    ms(r.kind === "Mic" ? r.firstWord : r.firstResult), ms(r.finalize),
  ];

  let drawn = -1;
  function table() {
    if (drawn === history.length) return;
    drawn = history.length;
    el("runs").replaceChildren(...[COLUMNS, ...history.map(row)].map((cells, i) => {
      const tr = document.createElement("tr");
      tr.append(...cells.map(c => { const td = document.createElement(i ? "td" : "th"); td.textContent = c; td.title = c; return td; }));
      return tr;
    }));
    el("export").disabled = !history.length;
  }

  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // quoted, and defused for spreadsheets: a file name must not run as a formula
  const csvCell = v => `"${String(v).replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
  function exportCsv() {
    const head = ["run", "type", "audio_s", "total_ms", "processing_ms", "latency_p50_ms", "latency_p95_ms", "first_word_or_result_ms", "text_delay_p50_ms", "finalize_ms", "language_detection_ms"];
    const n = v => v == null ? "" : Math.round(v);
    const rows = history.map(r => [r.name, r.kind, r.audio.toFixed(2), n(elapsed(r)), n(r.compute), n(pct(r.lat, .5)), n(pct(r.lat, .95)),
      n(r.kind === "Mic" ? r.firstWord : r.firstResult), n(pct(r.delays, .5)), n(r.finalize), n(r.lid)]);
    download("tinyasr-metrics.csv", [head, ...rows].map(r => r.map(csvCell).join(",")).join("\r\n"), "text/csv");
  }

  // ---- page controls ----
  const transcript = () => el("out").querySelector(".empty") ? "" : el("out").textContent.trim();

  function wire() {
    const canvas = el("latchart");
    canvas.addEventListener("pointermove", ev => { hover = ev.offsetX; dirty = true; });
    canvas.addEventListener("pointerleave", () => { hover = null; dirty = true; });
    addEventListener("resize", () => { dirty = true; });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { dirty = true; });

    el("copy").onclick = async () => {
      const b = el("copy");
      try { await navigator.clipboard.writeText(transcript()); b.textContent = "Copied"; }
      catch { b.textContent = "Copy failed"; }
      setTimeout(() => { b.textContent = "Copy text"; }, 1500);
    };
    el("txt").onclick = () => download("transcript.txt", transcript(), "text/plain;charset=utf-8");
    el("export").onclick = exportCsv;
    new MutationObserver(() => {
      const n = transcript() ? transcript().split(/\s+/).length : 0;
      el("count").textContent = `${n} word${n === 1 ? "" : "s"}`;
      el("copy").disabled = el("txt").disabled = !n;
    }).observe(el("out"), { childList: true, subtree: true, characterData: true });

    // Space starts and stops recording, unless a control has the focus
    addEventListener("keydown", ev => {
      if (ev.code !== "Space" || ev.repeat || ev.target.closest("button, select, input, textarea, video, label, summary")) return;
      ev.preventDefault();
      el("mic").click();
    });

    let depth = 0;
    const zone = el("dropzone"), show = on => zone.classList.toggle("show", on);
    addEventListener("dragenter", ev => { if (ev.dataTransfer?.types.includes("Files")) { depth++; show(true); } });
    addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; show(false); } });
    addEventListener("drop", () => { depth = 0; show(false); });

    let last = 0;
    (function frame(t) {
      const running = run && !run.done;
      if (dirty || (running && t - last > 200)) {
        dirty = false; last = t;
        const s = Math.floor(run?.kind === "Mic" ? run.audio : (elapsed(run) ?? 0) / 1000);
        el("timer").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
        tiles(); wave(); chart(); table();
      }
      requestAnimationFrame(frame);
    })(0);
  }
  wire();

  return { recStart, audio, chunk, recStop, stopped, fileStart, decoded, transcribeStart, fileResult, fileDone, lid, modelFetched, modelLoaded, abort };
})();
