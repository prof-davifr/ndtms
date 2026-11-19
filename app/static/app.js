"use strict";
const $ = (id) => document.getElementById(id);
const PLOT_CFG = { responsive: true, displaylogo: false };
const LAYOUT = { margin: { l: 55, r: 15, t: 10, b: 45 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "#fff" };
const KIND_LABEL = { mag: "|S11|", db: "|S11| (dB)", phase: "Fase (°)", real: "Re(S11)", imag: "Im(S11)" };

let st = {};            // último /api/state
let meta = null;        // metadados do scan exibido
let sel = { i: 0, j: 0 }; // ponto selecionado no C-scan
let lastLogLen = 0;
let refreshing = false;

async function api(path, body) {
  const opt = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.detail || r.statusText);
  return j;
}

function note(text, err) {
  const el = document.createElement("div");
  el.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (err) el.style.color = "var(--danger)";
  $("log").prepend(el);
}

async function act(fn, label) {
  try { await fn(); if (label) note(label); }
  catch (e) { note(e.message, true); }
  poll();
}

// ---------------- conexão ----------------
async function loadPorts() {
  const p = await api("/api/ports");
  for (const [id, auto] of [["sel-grbl", p.grbl], ["sel-vna", p.vna]]) {
    const s = $(id);
    s.innerHTML = `<option value="">auto${auto ? " (" + auto + ")" : ""}</option>` +
      p.ports.map((x) => `<option value="${x.device}">${x.device} – ${x.desc}</option>`).join("");
  }
}

$("btn-connect").onclick = () => act(() => api("/api/connect", {
  grbl_port: $("sel-grbl").value || null, vna_port: $("sel-vna").value || null, simulate: $("chk-sim").checked,
}), "Conectado");
$("btn-disconnect").onclick = () => act(() => api("/api/disconnect", {}), "Desconectado");

// ---------------- movimento ----------------
$("btn-estop").onclick = () => act(() => api("/api/stop", {}), "PARADA");
$("btn-unlock").onclick = () => act(() => api("/api/unlock", {}), "Destravado");
$("btn-ref").onclick = () => act(() => api("/api/reference", {}), "Referência XY concluída");
$("btn-origin").onclick = () => act(() => api("/api/origin", {}), "Origem definida");
$("btn-goto").onclick = () => {
  const x = $("go-x").value, y = $("go-y").value;
  act(() => api("/api/goto", { x: x === "" ? null : +x, y: y === "" ? null : +y }));
};
$("btn-pull").onclick = () => {
  const [axis, d] = $("sel-pull").value.split(",");
  act(() => api("/api/pulloff", { axis, dist: +d }), `Afastado ${axis} ${d} mm`);
};
$("btn-gcode").onclick = () => {
  const cmd = $("gcode").value.trim();
  if (cmd) act(async () => { const r = await api("/api/gcode", { cmd }); note(`${cmd} → ${(r.reply || []).join(" | ") || "ok"}`); });
};
$("gcode").onkeydown = (e) => { if (e.key === "Enter") $("btn-gcode").click(); };
document.querySelectorAll("[data-jog]").forEach((b) => {
  b.onclick = () => {
    const [axis, sign] = b.dataset.jog.split(",");
    const d = +sign * +$("sel-jog").value;
    act(() => api("/api/jog", { axis, dist: d, feed: axis === "Z" ? 200 : 400 }));
  };
});

// ---------------- scan ----------------
function scanParams() {
  return {
    mode: $("s-mode").value, x0: +$("s-x0").value, x1: +$("s-x1").value, y0: +$("s-y0").value, y1: +$("s-y1").value,
    step: +$("s-step").value, npts: +$("s-n").value, f1: +$("s-f1").value * 1e9, f2: +$("s-f2").value * 1e9,
    feed: +$("s-feed").value, name: $("s-name").value,
  };
}

function estimate() {
  const p = scanParams();
  if (!(p.step > 0)) return;
  const nx = Math.round(Math.abs(p.x1 - p.x0) / p.step) + 1, ny = Math.round(Math.abs(p.y1 - p.y0) / p.step) + 1;
  const T = 0.02 + p.npts / 300; // ~300 pontos de frequência por segundo (medido)
  let t;
  if (p.mode === "step") t = nx * ny * (T + 0.25 + Math.sqrt(4 * p.step / 10));
  else {
    const v = p.feed > 0 ? p.feed / 60 : Math.min(8, p.step / T);
    t = nx * ((Math.abs(p.y1 - p.y0) + 3) / v + (Math.abs(p.y1 - p.y0) + 3) / 8 + 1.5);
  }
  $("s-estimate").textContent = `${nx} × ${ny} = ${nx * ny} pontos · varredura ≈ ${(T * 1000).toFixed(0)} ms · tempo estimado ≈ ${fmtTime(t)}`;
}
["s-mode", "s-x0", "s-x1", "s-y0", "s-y1", "s-step", "s-n", "s-feed"].forEach((id) => $(id).addEventListener("input", estimate));

$("btn-scan").onclick = () => act(async () => { await api("/api/scan/start", scanParams()); meta = null; }, "Scan iniciado");
$("btn-scan-stop").onclick = () => act(() => api("/api/scan/stop", {}), "Parando scan…");

function fmtTime(s) {
  if (s == null) return "—";
  s = Math.round(s);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

// ---------------- estado ----------------
async function poll() {
  try { st = await api("/api/state"); } catch { return; }
  const g = st.grbl;
  const badges = [];
  if (st.connected) badges.push(`<span class="badge ${st.simulated ? "sim" : "on"}">Mesa ${g.port}</span>`);
  else badges.push(`<span class="badge">Mesa desconectada</span>`);
  if (st.vna) badges.push(`<span class="badge ${st.simulated ? "sim" : "on"}">VNA ${st.vna.port} · ${(st.vna.sweep_time * 1000).toFixed(0)} ms/varredura</span>`);
  else badges.push(`<span class="badge">VNA desconectado</span>`);
  if (st.busy) badges.push(`<span class="badge sim">${st.busy}…</span>`);
  $("conn-badges").innerHTML = badges.join("");

  if (g) {
    $("px").textContent = g.wpos[0].toFixed(2);
    $("py").textContent = g.wpos[1].toFixed(2);
    $("pz").textContent = g.wpos[2].toFixed(2);
    $("state").textContent = g.state;
    $("state").className = "pill " + g.state;
    $("refinfo").textContent = st.safe
      ? `Referenciada. Faixa segura: X ${st.safe.X[0]}…${st.safe.X[1]}, Y ${st.safe.Y[0]}…${st.safe.Y[1]} mm`
      : "⚠ Não referenciada: jog e scan não são validados. Use 'Referenciar XY'.";
    $("refinfo").style.color = st.safe ? "" : "var(--danger)";
    const al = $("alarm");
    if (g.alarm || g.state === "Alarm") {
      al.textContent = g.alarm ? `${g.alarm}: fim de curso acionado ou parada. Use 'Destravar' e, se preciso, 'Afastar da chave'.`
        : "Mesa travada (Alarm). Use 'Destravar' ou 'Referenciar XY'.";
      al.classList.remove("hidden");
    } else al.classList.add("hidden");
  } else {
    ["px", "py", "pz"].forEach((id) => ($(id).textContent = "—"));
    $("state").textContent = "—";
  }

  const sc = st.scan;
  if (sc) {
    const p = sc.progress;
    const frac = p.total ? p.done / p.total : 0;
    $("prog-bar").style.width = `${(frac * 100).toFixed(1)}%`;
    $("prog-text").textContent = sc.error ? `Erro: ${sc.error}` :
      sc.running ? `${p.msg} · ${p.done}/${p.total} · restante ≈ ${fmtTime(p.eta)}` : (p.msg || "");
    $("btn-scan").disabled = sc.running;
    if (sc.has_result && (sc.running || !meta || meta.file !== sc.file)) refreshScan(sc.running);
  }
  const ms = st.messages || [];
  if (ms.length && ms.at(-1).id < lastLogLen) lastLogLen = 0; // servidor reiniciado
  for (const m of ms) {
    if (m.id > lastLogLen) { note(m.text); lastLogLen = m.id; }
  }
}

// ---------------- visualização ----------------
function viewOpts() {
  const fidx = $("v-all").checked ? -1 : +$("v-f").value;
  return { fidx, kind: $("v-kind").value, bg: $("v-bg").checked };
}

async function refreshScan(force) {
  if (refreshing) return;
  refreshing = true;
  try {
    const m = await api("/api/scan/meta");
    if (!meta || meta.file !== m.file || meta.freqs.length !== m.freqs.length || force) {
      const first = !meta || meta.freqs.length !== m.freqs.length;
      meta = m;
      if (first) { $("v-f").max = m.freqs.length - 1; $("v-f").value = Math.floor(m.freqs.length / 2); }
    }
    meta = m;
    const info = [`${m.file || "em andamento"}`, `${m.params.mode === "step" ? "passo a passo" : "contínuo"}`,
      `${m.xs.length}×${m.ys.length} pts, passo ${m.params.step} mm`, `${(m.freqs[0] / 1e9).toFixed(2)}–${(m.freqs.at(-1) / 1e9).toFixed(2)} GHz`];
    if (m.duration_s) info.push(`duração ${fmtTime(m.duration_s)}`);
    if (m.feed) info.push(`${m.feed.toFixed(0)} mm/min`);
    $("scan-info").textContent = info.join(" · ");
    await drawAll();
  } catch (e) { /* sem scan ainda */ }
  refreshing = false;
}

async function drawAll() {
  if (!meta) return;
  const o = viewOpts();
  $("v-ftext").textContent = o.fidx < 0 ? "todas" : `${(meta.freqs[o.fidx] / 1e9).toFixed(3)} GHz`;
  const q = `kind=${o.kind}&bg=${o.bg}`;
  const m = await api(`/api/scan/map?fidx=${o.fidx}&${q}`);
  Plotly.react("p-cscan", [{
    type: "heatmap", x: m.xs, y: m.ys, z: m.z, colorscale: "Jet", zsmooth: $("v-smooth").checked ? "best" : false,
    colorbar: { title: { text: KIND_LABEL[o.kind], side: "right" } }, hovertemplate: "X %{x:.2f}<br>Y %{y:.2f}<br>%{z:.4g}<extra></extra>",
  }, {
    type: "scatter", mode: "markers", x: [meta.xs[sel.i]], y: [meta.ys[sel.j]], hoverinfo: "skip",
    marker: { symbol: "cross-thin-open", size: 16, color: "#000", line: { width: 2 } },
  }], { ...LAYOUT, xaxis: { title: "X (mm)" }, yaxis: { title: "Y (mm)", scaleanchor: "x" }, showlegend: false }, PLOT_CFG);
  bindClick();
  drawPoint();
}

async function drawPoint() {
  if (!meta) return;
  sel.i = Math.min(sel.i, meta.xs.length - 1);
  sel.j = Math.min(sel.j, meta.ys.length - 1);
  const o = viewOpts();
  const q = `kind=${o.kind}&bg=${o.bg}`;
  const [a, b] = await Promise.all([
    api(`/api/scan/ascan?i=${sel.i}&j=${sel.j}&${q}`),
    api(`/api/scan/bscan?axis=y&index=${sel.i}&${q}`),
  ]);
  $("as-label").textContent = `X ${meta.xs[sel.i].toFixed(2)}, Y ${meta.ys[sel.j].toFixed(2)} mm`;
  $("bs-label").textContent = `ao longo de Y em X = ${meta.xs[sel.i].toFixed(2)} mm`;
  Plotly.react("p-ascan", [{ x: a.freqs.map((f) => f / 1e9), y: a.v, mode: "lines", line: { width: 1.5 } }],
    { ...LAYOUT, xaxis: { title: "Frequência (GHz)" }, yaxis: { title: KIND_LABEL[o.kind] } }, PLOT_CFG);
  Plotly.react("p-bscan", [{ type: "heatmap", x: b.freqs.map((f) => f / 1e9), y: b.pos, z: b.z, colorscale: "Jet",
    colorbar: { title: { text: KIND_LABEL[o.kind], side: "right" } } }],
    { ...LAYOUT, xaxis: { title: "Frequência (GHz)" }, yaxis: { title: "Y (mm)" } }, PLOT_CFG);
  const fq = `fidx=${o.fidx}&${q}`;
  $("exp-csv").href = `/api/scan/export.csv?${fq}`;
  $("exp-npz").href = `/api/scan/export.npz`;
}

let clickBound = false;
function bindClick() {
  if (clickBound) return;
  clickBound = true;
  $("p-cscan").on("plotly_click", (ev) => {
    const pt = ev.points[0];
    sel.i = meta.xs.indexOf(pt.x); sel.j = meta.ys.indexOf(pt.y);
    if (sel.i < 0) sel.i = nearest(meta.xs, pt.x);
    if (sel.j < 0) sel.j = nearest(meta.ys, pt.y);
    drawAll();
  });
}
const nearest = (arr, v) => arr.reduce((bi, x, i) => (Math.abs(x - v) < Math.abs(arr[bi] - v) ? i : bi), 0);

["v-kind", "v-bg", "v-smooth", "v-all"].forEach((id) => $(id).addEventListener("change", drawAll));
$("v-f").addEventListener("input", () => { if (meta) $("v-ftext").textContent = `${(meta.freqs[+$("v-f").value] / 1e9).toFixed(3)} GHz`; });
$("v-f").addEventListener("change", drawAll);

async function loadSaved() {
  const r = await api("/api/scans");
  $("v-saved").innerHTML = `<option value="">Abrir scan salvo…</option>` + r.files.map((f) => `<option>${f}</option>`).join("");
}
$("v-saved").onchange = () => {
  const f = $("v-saved").value;
  if (f) act(async () => { await api("/api/scans/load", { file: f }); meta = null; await refreshScan(true); }, `Aberto ${f}`);
};

// A-scan ao vivo na posição atual
$("btn-live").onclick = () => act(async () => {
  const r = await api("/api/vna/sweep");
  const kind = $("v-kind").value;
  const v = r.re.map((re, k) => {
    const im = r.im[k], m = Math.hypot(re, im);
    return { mag: m, db: 20 * Math.log10(m), phase: (Math.atan2(im, re) * 180) / Math.PI, real: re, imag: im }[kind];
  });
  $("as-label").textContent = `ao vivo em X ${$("px").textContent}, Y ${$("py").textContent}`;
  Plotly.react("p-ascan", [{ x: r.freqs.map((f) => f / 1e9), y: v, mode: "lines", line: { width: 1.5 } }],
    { ...LAYOUT, xaxis: { title: "Frequência (GHz)" }, yaxis: { title: KIND_LABEL[kind] } }, PLOT_CFG);
});

// ---------------- início ----------------
loadPorts();
loadSaved();
estimate();
poll();
setInterval(poll, 400);
setInterval(() => { if (st.scan && !st.scan.running) loadSaved(); }, 5000);
