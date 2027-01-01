// Vocabulary lists: names and technical terms the engine should favour. Saved in this browser only.
// index.html reads the active list from the #terms box.
"use strict";

(() => {
  const el = id => document.getElementById(id);
  const KEY = "tinyasr.vocab";
  const LIMIT = 32;          // phrases the engine keeps per session
  const MAX_CHARS = 500;
  const OFF = "";            // no list: no boosting

  // starter examples: edit them to match what your own users actually say
  const STARTERS = {
    "Cardiology (starter)": "tachycardia, bradycardia, atrial fibrillation, angioplasty, echocardiogram, electrocardiogram, atorvastatin, clopidogrel, metoprolol, amlodipine, troponin, stenosis, ischemia",
    "General medicine (starter)": "paracetamol, amoxicillin, azithromycin, metformin, pantoprazole, cetirizine, hypertension, dyspnea, haemoglobin, creatinine, hypothyroidism, gastroenteritis",
    "Radiology (starter)": "radiograph, ultrasonography, tomography, opacity, consolidation, effusion, cardiomegaly, calcification, lesion, metastasis, hepatomegaly, spondylosis",
    "Technology (starter)": "Kubernetes, PostgreSQL, Grafana, Zipformer, WebAssembly, Docker, microservices",
  };

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY));
      if (saved && typeof saved.lists === "object") return saved;
    } catch {}
    return { active: OFF, lists: { ...STARTERS } };
  }
  const state = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} };
  const has = name => Object.prototype.hasOwnProperty.call(state.lists, name);

  // the engine reads words of 3 or more characters, so that is what counts against the limit
  const count = text => new Set(text.toLowerCase().split(/[\s,;]+/).filter(w => w.length >= 3)).size;

  function info() {
    const n = count(el("terms").value);
    el("vcount").textContent = !state.active ? "Off: choose a list or create one."
      : `${n} of ${LIMIT} words` + (n > LIMIT ? ". Too many: the engine will drop some." : ". Applied to every recording and file.");
    el("vcount").classList.toggle("over", n > LIMIT);
  }

  function render() {
    if (!has(state.active)) state.active = OFF;
    el("vlist").replaceChildren(new Option("No vocabulary", OFF), ...Object.keys(state.lists).sort().map(n => new Option(n, n)));
    el("vlist").value = state.active;
    el("terms").value = state.active ? state.lists[state.active] : "";
    el("terms").disabled = el("vdelete").disabled = el("vexport").disabled = !state.active;
    info();
  }

  function add(name, text) {
    let unique = name.trim().slice(0, 60) || "My list";
    for (let i = 2; has(unique) || unique === "__proto__"; i++) unique = `${name.trim().slice(0, 55) || "My list"} ${i}`;
    state.lists[unique] = text.slice(0, MAX_CHARS);
    state.active = unique;
    save();
    render();
  }

  el("vlist").onchange = () => { state.active = el("vlist").value; save(); render(); };
  el("terms").oninput = () => {
    if (state.active) { state.lists[state.active] = el("terms").value; save(); }
    info();
  };
  el("vnew").onclick = () => {
    const name = prompt("Name of the new list (for example: Orthopaedics)");
    if (name?.trim()) { add(name, ""); el("terms").focus(); }
  };
  el("vdelete").onclick = () => {
    if (!state.active || !confirm(`Delete the list "${state.active}"?`)) return;
    delete state.lists[state.active];
    state.active = OFF;
    save();
    render();
  };
  el("vexport").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([el("terms").value], { type: "text/plain;charset=utf-8" }));
    a.download = state.active.replace(/[^\p{L}\p{N} _-]/gu, "") + ".txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  el("vimport").onchange = async () => {
    const file = el("vimport").files[0];
    el("vimport").value = "";
    if (file) add(file.name.replace(/\.[^.]*$/, ""), (await file.text()).replace(/\s*[\r\n]+\s*/g, ", "));
  };

  render();
})();
