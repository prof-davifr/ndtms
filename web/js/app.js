// Interface do NDT Microwave Scanner (versão só no navegador).
import { hasSerial, portVid } from "./serial.js";
import { GRBL_VIDS } from "./grbl.js";
import { VNA_VIDS } from "./vna.js";
import { Machine } from "./machine.js";
import { cscan, bscan, ascan, apply } from "./processing.js";
import { fileName, toNpz, fromNpz, cscanCsv, scanAxis, scanXs, DEFAULT_PARAMS } from "./scan.js";
import { DataFolder, hasFsAccess, download } from "./storage.js";

const $ = (id) => document.getElementById(id);
const PLOT_CFG = { responsive: true, displaylogo: false };
const LAYOUT = { margin: { l: 55, r: 15, t: 10, b: 45 }, paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "#fff" };
const KIND_LABEL = { mag: "|S11|", db: "|S11| (dB)", phase: "Fase (°)", real: "Re(S11)", imag: "Im(S11)" };
const VID_NAMES = { 0x2341: "Arduino", 0x2a03: "Arduino", 0x1a86: "CH340", 0x0403: "FTDI", 0x10c4: "CP210x", 0x04b4: "NanoVNA V2" };
const axisTitle = (text) => ({ title: { text } });

const M = new Machine({ onMessage: (t) => note(t) });
const folder = new DataFolder();
M.save = async (r) => {
  const name = fileName(r);
  await folder.save(name, await toNpz(r));
  note(folder.ready ? `Salvo em ${folder.name}: ${name}` : `Salvo como download: ${name}`);
  return name;
};

let ports = []; // portas seriais autorizadas
let shown = null; // scan exibido (objeto de resultado)
let shownDone = -1; // progresso já desenhado
let sel = { i: 0, j: 0 }; // ponto selecionado no C-scan
let drawing = false;
let redraw = false;
let wasWaiting = false; // modo Tubulação: o scan já esperava o giro no último render

function note(text, err) {
  const el = document.createElement("div");
  el.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (err) el.style.color = "var(--danger)";
  $("log").prepend(el);
}

async function act(fn, label) {
  try {
    await fn();
    if (label) note(label);
  } catch (e) {
    console.error(e);
    note(e.message, true);
  }
  render();
}

// ---------------- portas ----------------
function portName(p) {
  const vid = portVid(p);
  const info = p.getInfo ? p.getInfo() : {};
  const hex = (v) => v.toString(16).padStart(4, "0");
  return vid != null ? `${VID_NAMES[vid] ?? "USB"} (${hex(vid)}:${hex(info.usbProductId)})` : "porta serial";
}

const autoPort = (vids) => ports.find((p) => vids.includes(portVid(p))) ?? null;

async function loadPorts() {
  if (!hasSerial) return;
  ports = await navigator.serial.getPorts();
  for (const [id, vids] of [["sel-grbl", GRBL_VIDS], ["sel-vna", VNA_VIDS]]) {
    const s = $(id);
    const keep = s.value;
    const auto = autoPort(vids);
    s.innerHTML = `<option value="">auto${auto ? ` (${portName(auto)})` : ""}</option>` +
      ports.map((p, k) => `<option value="${k}">${portName(p)}</option>`).join("");
    if (keep && +keep < ports.length) s.value = keep;
  }
}

function chosenPort(id, vids) {
  const v = $(id).value;
  return v === "" ? autoPort(vids) : ports[+v];
}

async function addPort(id) {
  const p = await navigator.serial.requestPort();
  await loadPorts();
  $(id).value = String(ports.indexOf(p));
}

$("btn-add-grbl").onclick = () => act(() => addPort("sel-grbl"));
$("btn-add-vna").onclick = () => act(() => addPort("sel-vna"));

$("btn-connect").onclick = () => act(async () => {
  const simulate = $("chk-sim").checked;
  if (!simulate && !hasSerial) throw new Error("Sem Web Serial neste navegador: marque 'Simulador' ou use o Chrome/Edge");
  const grblPort = simulate ? null : chosenPort("sel-grbl", GRBL_VIDS);
  if (!simulate && !grblPort) throw new Error("Mesa não encontrada: clique em 'Autorizar…' e escolha a porta do Arduino");
  await M.connect({ grblPort, vnaPort: simulate ? null : chosenPort("sel-vna", VNA_VIDS), simulate });
});
$("btn-disconnect").onclick = () => act(() => M.disconnect(), "Desconectado");

// ---------------- movimento ----------------
$("btn-estop").onclick = () => act(() => M.stop());
$("btn-unlock").onclick = () => act(() => M.unlock(), "Destravado");
$("btn-ref").onclick = () => act(() => M.reference());
$("btn-origin").onclick = () => act(() => M.origin());
$("btn-goto").onclick = () => {
  const x = $("go-x").value;
  const y = $("go-y").value;
  act(() => M.goto(x === "" ? null : +x, y === "" ? null : +y));
};
$("btn-pull").onclick = () => {
  const [axis, d] = $("sel-pull").value.split(",");
  act(() => M.pullOff(axis, +d), `Afastado ${axis} ${d} mm`);
};
$("btn-gcode").onclick = () => {
  const cmd = $("gcode").value.trim();
  if (cmd) act(async () => note(`${cmd} → ${(await M.gcode(cmd)).join(" | ") || "ok"}`));
};
$("gcode").onkeydown = (e) => {
  if (e.key === "Enter") $("btn-gcode").click();
};
document.querySelectorAll("[data-jog]").forEach((b) => {
  b.onclick = () => {
    const [axis, sign] = b.dataset.jog.split(",");
    act(() => M.jog(axis, +sign * +$("sel-jog").value, axis === "Z" ? 200 : 400));
  };
});

// ---------------- scan ----------------
function scanParams() {
  return {
    mode: $("s-mode").value,
    x0: +$("s-x0").value,
    x1: +$("s-x1").value,
    y0: +$("s-y0").value,
    y1: +$("s-y1").value,
    step: +$("s-step").value,
    npts: +$("s-n").value,
    f1: +$("s-f1").value * 1e9,
    f2: +$("s-f2").value * 1e9,
    feed: +$("s-feed").value,
    name: $("s-name").value,
    specimen: $("s-specimen").value,
    tube_n: +$("s-tube-n").value,
    tube_step: +$("s-tube-step").value,
  };
}

/** Mostra os campos do tipo de CP escolhido. */
function updateSpecimen() {
  const tube = $("s-specimen").value === "tube";
  document.querySelectorAll(".flat-only").forEach((el) => el.classList.toggle("hidden", tube));
  document.querySelectorAll(".tube-only").forEach((el) => el.classList.toggle("hidden", !tube));
  $("s-tube-hint").classList.toggle("hidden", !tube);
  $("s-step-label").textContent = tube ? "Passo Y (mm)" : "Passo (mm)";
  estimate();
}
$("s-specimen").addEventListener("change", updateSpecimen);

/** Bipe curto para chamar o usuário (giro do tubo). */
function beep() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.15;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
    osc.onended = () => ctx.close();
  } catch {}
}

function fmtTime(s) {
  if (s == null) return "—";
  s = Math.round(s);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

function estimate() {
  const p = { ...DEFAULT_PARAMS, ...scanParams() };
  if (!(p.step > 0)) return;
  const tube = p.specimen === "tube";
  if (tube && !(Number.isInteger(p.tube_n) && p.tube_n >= 1 && p.tube_step > 0)) {
    $("s-estimate").textContent = "Posições do tubo: inteiro ≥ 1; passo X: positivo";
    return;
  }
  const nx = scanXs(p).length;
  const ny = scanAxis(p, p.y0, p.y1).length;
  const T = 0.02 + p.npts / 300; // ~300 pontos de frequência por segundo (medido)
  let t;
  if (p.mode === "step") t = nx * ny * (T + 0.25 + Math.sqrt((4 * p.step) / 10));
  else {
    const v = p.feed > 0 ? p.feed / 60 : Math.min(8, p.step / T);
    const len = Math.abs(p.y1 - p.y0) + 3;
    t = nx * (len / v + len / 8 + 1.5);
  }
  $("s-estimate").textContent = `${nx} × ${ny} = ${nx * ny} pontos · varredura ≈ ${(T * 1000).toFixed(0)} ms · tempo estimado ≈ ${fmtTime(t)}` +
    (tube ? ` + ${nx - 1} giro(s) do tubo` : "");
}
["s-mode", "s-x0", "s-x1", "s-y0", "s-y1", "s-step", "s-n", "s-feed", "s-tube-n", "s-tube-step"].forEach((id) => $(id).addEventListener("input", estimate));

$("btn-scan").onclick = () => act(async () => {
  if (!folder.ready && hasFsAccess && folder.dir) await folder.authorize(); // aproveita o clique
  const p = scanParams();
  if (M.grbl && !M.safeRange()) {
    // sem referência, o (0, 0) é onde a mesa estava ao ligar: a área do scan pode passar do curso
    const tube = p.specimen === "tube";
    const ask = "A mesa não está referenciada: as posições do scan podem passar dos limites da mesa.\n\n" +
      "Referenciar XY agora? A mesa vai até as chaves +X e +Y." +
      (tube ? "\n\nModo Tubulação: depois da referência, alinhe a antena sobre o tubo de novo e clique em 'Iniciar scan'." : "");
    if (!confirm(ask)) {
      note("Scan cancelado: mesa não referenciada");
      return;
    }
    await M.reference();
    if (tube) {
      note("Referência concluída. Alinhe a antena sobre o tubo com o jog e clique em 'Iniciar scan'.");
      return;
    }
  }
  const task = M.scanStart(p);
  shown = null;
  task.then(() => {
    const sc = M.scanner;
    if (sc?.error) note(`Erro no scan: ${sc.error}`, true);
    else if (sc?.result) note(`Scan ${sc.result.complete ? "concluído" : "interrompido"}`);
    loadSaved();
    render();
  });
});
$("btn-scan-stop").onclick = () => act(() => M.scanStop(), "Parando scan…");
$("btn-scan-next").onclick = () => act(() => M.scanContinue(), "Tubo girado: medindo a linha seguinte");

// ---------------- pasta de dados ----------------
function showFolder() {
  let text;
  if (!hasFsAccess) text = "Este navegador não grava em pastas: cada scan vira um download.";
  else if (!folder.dir) text = "Nenhuma pasta escolhida: cada scan vira um download.";
  else if (!folder.ready) text = `Pasta ${folder.name}: clique em 'Autorizar pasta' para gravar e listar os scans.`;
  else text = `Scans gravados em: ${folder.name}`;
  $("folder-info").textContent = text;
  $("btn-folder").disabled = !hasFsAccess;
  $("btn-folder-auth").classList.toggle("hidden", !(folder.dir && !folder.ready));
}

$("btn-folder").onclick = () => act(async () => {
  await folder.choose();
  showFolder();
  await loadSaved();
});
$("btn-folder-auth").onclick = () => act(async () => {
  await folder.authorize();
  showFolder();
  await loadSaved();
});

async function loadSaved() {
  const files = await folder.list().catch(() => []);
  const s = $("v-saved");
  s.innerHTML = `<option value="">Abrir scan salvo…</option>` + files.map((f) => `<option>${f}</option>`).join("");
  s.disabled = !folder.ready;
}

async function openScan(bytes, name) {
  if (M.scanner?.running) throw new Error("Scan em andamento");
  M.loaded = await fromNpz(bytes, name);
  shown = null;
  note(`Aberto ${name}`);
  render();
}

$("v-saved").onchange = () => {
  const f = $("v-saved").value;
  $("v-saved").value = "";
  if (f) act(async () => openScan(await folder.read(f), f));
};
$("v-file").onchange = () => {
  const f = $("v-file").files[0];
  $("v-file").value = "";
  if (f) act(async () => openScan(new Uint8Array(await f.arrayBuffer()), f.name));
};

// ---------------- estado ----------------
function render() {
  const st = M.state();
  const g = st.grbl;
  const badges = [];
  const cls = st.simulated ? "sim" : "on";
  badges.push(st.connected ? `<span class="badge ${cls}">Mesa ${g.port}</span>` : `<span class="badge">Mesa desconectada</span>`);
  badges.push(st.vna
    ? `<span class="badge ${cls}">VNA ${st.vna.port} · ${((st.vna.sweep_time ?? 0) * 1000).toFixed(0)} ms/varredura</span>`
    : `<span class="badge">VNA desconectado</span>`);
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
      al.textContent = g.alarm
        ? `${g.alarm}: fim de curso acionado ou parada. Use 'Destravar' e, se preciso, 'Afastar da chave'.`
        : "Mesa travada (Alarm). Use 'Destravar' ou 'Referenciar XY'.";
      al.classList.remove("hidden");
    } else al.classList.add("hidden");
  } else {
    ["px", "py", "pz"].forEach((id) => ($(id).textContent = "—"));
    $("state").textContent = "—";
    $("state").className = "pill";
    $("refinfo").textContent = "";
    $("alarm").classList.add("hidden");
  }

  const sc = st.scan;
  if (sc) {
    const p = sc.progress;
    $("prog-bar").style.width = `${((p.total ? p.done / p.total : 0) * 100).toFixed(1)}%`;
    $("prog-text").textContent = sc.error ? `Erro: ${sc.error}`
      : sc.running ? `${p.msg} · ${p.done}/${p.total} · restante ≈ ${fmtTime(p.eta)}` : p.msg || "";
    $("btn-scan").disabled = sc.running;
    $("prog-text").classList.toggle("waiting", Boolean(sc.waiting));
  } else $("btn-scan").disabled = false;
  const waiting = Boolean(sc?.waiting);
  $("btn-scan-next").classList.toggle("hidden", !waiting);
  if (waiting && !wasWaiting) {
    note(`Gire o tubo para a posição ${sc.waiting.index + 1}/${sc.waiting.total} e clique em 'Continuar'`);
    beep();
  }
  wasWaiting = waiting;

  // redesenha quando muda o scan exibido ou chega uma linha nova
  const cur = M.current();
  const done = cur && sc && cur === M.scanner.result ? `${sc.progress.done}/${sc.running}/${cur.file}` : "fixo";
  if (cur && (cur !== shown || done !== shownDone)) {
    if (cur !== shown) {
      $("v-f").max = cur.freqs.length - 1;
      $("v-f").value = Math.floor(cur.freqs.length / 2);
      sel = { i: 0, j: 0 };
    }
    shown = cur;
    shownDone = done;
    drawAll();
  }
}

// ---------------- visualização ----------------
const clean = (a) => Array.from(a, (v) => (Number.isFinite(v) ? v : null));

function viewOpts() {
  return { fidx: $("v-all").checked ? -1 : +$("v-f").value, kind: $("v-kind").value, bg: $("v-bg").checked };
}

function infoLine(r) {
  const p = r.params ?? {};
  const mode = p.mode === "step" ? "passo a passo" : "contínuo";
  const tube = p.specimen === "tube";
  const info = [r.file || "em andamento", tube ? `tubulação (${mode})` : mode,
    tube ? `${r.xs.length}×${r.ys.length} pts, passo X ${p.tube_step} mm de arco, passo Y ${p.step} mm`
      : `${r.xs.length}×${r.ys.length} pts, passo ${p.step} mm`,
    `${(r.freqs[0] / 1e9).toFixed(2)}–${(r.freqs[r.freqs.length - 1] / 1e9).toFixed(2)} GHz`];
  if (r.duration_s) info.push(`duração ${fmtTime(r.duration_s)}`);
  if (r.feed) info.push(`${r.feed.toFixed(0)} mm/min`);
  if (r.complete === false && !M.scanner?.running) info.push("incompleto");
  return info.join(" · ");
}

/** Desenha os três gráficos; chamadas durante um desenho viram um só redesenho no fim. */
async function drawAll() {
  if (drawing) {
    redraw = true;
    return;
  }
  drawing = true;
  try {
    do {
      redraw = false;
      drawPlots();
      await new Promise((r) => requestAnimationFrame(r));
    } while (redraw);
  } catch (e) {
    console.error(e);
    note(`Falha ao desenhar: ${e.message}`, true);
  } finally {
    drawing = false;
  }
}

function drawPlots() {
  const r = shown;
  if (!r || typeof Plotly === "undefined") return;
  const [nx, ny] = r.S11.shape;
  sel.i = Math.min(sel.i, nx - 1);
  sel.j = Math.min(sel.j, ny - 1);
  const o = viewOpts();
  $("scan-info").textContent = infoLine(r);
  $("v-ftext").textContent = o.fidx < 0 ? "todas" : `${(r.freqs[o.fidx] / 1e9).toFixed(3)} GHz`;
  const xs = Array.from(r.xs);
  const ys = Array.from(r.ys);
  const ghz = Array.from(r.freqs, (f) => f / 1e9);
  const z = cscan(r.S11, o.fidx, o.kind, o.bg);
  Plotly.react("p-cscan", [{
    type: "heatmap", x: xs, y: ys, z: z.map(clean), colorscale: "Jet", zsmooth: $("v-smooth").checked ? "best" : false,
    colorbar: { title: { text: KIND_LABEL[o.kind], side: "right" } },
    hovertemplate: "X %{x:.2f}<br>Y %{y:.2f}<br>%{z:.4g}<extra></extra>",
  }, {
    type: "scatter", mode: "markers", x: [xs[sel.i]], y: [ys[sel.j]], hoverinfo: "skip",
    marker: { symbol: "cross-thin-open", size: 16, color: "#000", line: { width: 2 } },
  }], { ...LAYOUT, xaxis: axisTitle(r.params?.specimen === "tube" ? "X (mm de arco)" : "X (mm)"), yaxis: { ...axisTitle("Y (mm)"), scaleanchor: "x" }, showlegend: false }, PLOT_CFG);
  bindClick();

  const a = ascan(r.S11, sel.i, sel.j, o.kind, o.bg);
  const b = bscan(r.S11, "y", sel.i, o.kind, o.bg);
  $("as-label").textContent = `X ${xs[sel.i].toFixed(2)}, Y ${ys[sel.j].toFixed(2)} mm`;
  $("bs-label").textContent = `ao longo de Y em X = ${xs[sel.i].toFixed(2)} mm${r.params?.specimen === "tube" ? " de arco" : ""}`;
  Plotly.react("p-ascan", [{ x: ghz, y: clean(a), mode: "lines", line: { width: 1.5 } }],
    { ...LAYOUT, xaxis: axisTitle("Frequência (GHz)"), yaxis: axisTitle(KIND_LABEL[o.kind]) }, PLOT_CFG);
  Plotly.react("p-bscan", [{ type: "heatmap", x: ghz, y: ys, z: b.map(clean), colorscale: "Jet",
    colorbar: { title: { text: KIND_LABEL[o.kind], side: "right" } } }],
    { ...LAYOUT, xaxis: axisTitle("Frequência (GHz)"), yaxis: axisTitle("Y (mm)") }, PLOT_CFG);
}

const nearest = (arr, v) => arr.reduce((bi, x, i) => (Math.abs(x - v) < Math.abs(arr[bi] - v) ? i : bi), 0);
let clickBound = false;
function bindClick() {
  if (clickBound) return;
  clickBound = true;
  $("p-cscan").on("plotly_click", (ev) => {
    const pt = ev.points[0];
    sel = { i: nearest(Array.from(shown.xs), pt.x), j: nearest(Array.from(shown.ys), pt.y) };
    drawAll();
  });
}

["v-kind", "v-bg", "v-smooth", "v-all"].forEach((id) => $(id).addEventListener("change", drawAll));
$("v-f").addEventListener("input", () => {
  if (shown) $("v-ftext").textContent = `${(shown.freqs[+$("v-f").value] / 1e9).toFixed(3)} GHz`;
});
$("v-f").addEventListener("change", drawAll);

// ---------------- exportar ----------------
$("exp-csv").onclick = () => act(() => {
  if (!shown) throw new Error("Nenhum scan disponível");
  const o = viewOpts();
  const csv = cscanCsv(shown, cscan(shown.S11, o.fidx, o.kind, o.bg), o.fidx, o.kind, o.bg);
  const base = (shown.file || "scan").replace(/\.npz$/, "");
  download(`${base}_${o.kind}.csv`, csv, "text/csv");
});
$("exp-npz").onclick = () => act(async () => {
  if (!shown) throw new Error("Nenhum scan disponível");
  download(shown.file || fileName(shown), await toNpz(shown), "application/octet-stream");
});

// A-scan ao vivo na posição atual
$("btn-live").onclick = () => act(async () => {
  const r = await M.vnaSweep();
  const kind = $("v-kind").value;
  const v = Array.from(r.re, (re, k) => apply(re, r.im[k], kind));
  $("as-label").textContent = `ao vivo em X ${$("px").textContent}, Y ${$("py").textContent}`;
  Plotly.react("p-ascan", [{ x: Array.from(r.freqs, (f) => f / 1e9), y: clean(v), mode: "lines", line: { width: 1.5 } }],
    { ...LAYOUT, xaxis: axisTitle("Frequência (GHz)"), yaxis: axisTitle(KIND_LABEL[kind]) }, PLOT_CFG);
});

// ---------------- início ----------------
window.addEventListener("beforeunload", (e) => {
  if (M.grbl) e.preventDefault(); // fechar a aba desconecta a mesa e interrompe o scan
});
if (hasSerial) {
  navigator.serial.addEventListener("connect", loadPorts);
  navigator.serial.addEventListener("disconnect", loadPorts);
} else {
  $("nosupport").classList.remove("hidden");
  $("chk-sim").checked = true;
  ["btn-add-grbl", "btn-add-vna", "sel-grbl", "sel-vna"].forEach((id) => ($(id).disabled = true));
}
if (typeof Plotly === "undefined") note("Plotly não carregou (sem internet?): os gráficos não aparecem.", true);

await loadPorts();
await folder.restore();
showFolder();
await loadSaved();
updateSpecimen();
render();
setInterval(render, 250);
