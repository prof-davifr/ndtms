// Motor de scan: modo passo a passo e modo contínuo (raster ao longo de Y), como o scan.py,
// e o modo Tubulação: a mesa fica num X só e o usuário gira o tubo à mão entre as linhas.
import { now, sleep } from "./timer.js";
import { interp, linspace, pyRound } from "./util.js";
import { LimitHit } from "./grbl.js";
import { emptyS11, gridLine } from "./processing.js";
import { readNpz, writeNpz } from "./npz.js";

export const MAX_FEED = 480.0; // mm/min ($110/$111 = 500)

export const DEFAULT_PARAMS = {
  mode: "continuous", // "continuous" | "step"
  x0: 0.0,
  x1: -10.0,
  y0: 0.0,
  y1: -10.0,
  step: 1.0, // mm (grade em X e Y; em Tubulação, só em Y)
  f1: 3e9,
  f2: 4e9,
  npts: 101,
  feed: 0.0, // mm/min no modo contínuo; 0 = automático (1 passo por varredura)
  overscan: 1.5, // mm antes/depois de cada linha no modo contínuo
  settle: 0.05, // s de espera após parar, no modo passo a passo
  name: "scan",
  specimen: "flat", // "flat" | "tube"
  tube_n: 4, // Tubulação: posições do tubo (pontos em X)
  tube_step: 1.0, // Tubulação: passo X, em mm de arco na superfície do tubo
  tube_x: null, // Tubulação: X da mesa (WPos), fixo durante o scan
};

/** Grade em X: posições da mesa no CP plano; mm de arco a partir da posição inicial no tubo. */
export function scanXs(p) {
  if (p.specimen === "tube") return linspace(0, (p.tube_n - 1) * p.tube_step, Math.max(p.tube_n, 1));
  return scanAxis(p, p.x0, p.x1);
}

/** Erro nos parâmetros do modo Tubulação, ou null. */
export function tubeError(p) {
  if (p.specimen !== "tube") return null;
  if (!(Number.isInteger(p.tube_n) && p.tube_n >= 1)) return "O número de posições do tubo deve ser um inteiro ≥ 1";
  if (!(p.tube_step > 0)) return "O passo X do tubo deve ser positivo";
  return null;
}

export function scanAxis(p, a0, a1) {
  const n = pyRound(Math.abs(a1 - a0) / p.step) + 1;
  return linspace(a0, a1, Math.max(n, 1));
}

/** Data e hora local como o datetime.isoformat(timespec="seconds") do Python. */
function isoLocal(d = new Date()) {
  const z = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
}

export class Scanner {
  constructor(grbl, vna, { log = () => {}, onLine = () => {} } = {}) {
    this.grbl = grbl;
    this.vna = vna;
    this.log = log;
    this.onLine = onLine; // chamado a cada linha (ou ponto) medida
    this.stopFlag = false;
    this.running = false;
    this.progress = { done: 0, total: 0, eta: null, msg: "" };
    this.result = null; // { S11, xs, ys, freqs, params, ... }
    this.error = null;
    this.task = null;
    this.waiting = null; // Tubulação: { index, total, x } enquanto espera o giro do tubo
    this.waited = 0; // s gastos na espera dos giros (fora da estimativa de tempo)
    this._resume = null;
  }

  // ---- controle ----
  /** Inicia o scan e devolve a promessa da execução. `save(result)` grava o resultado
   * no fim (com ou sem erro) e devolve o nome do arquivo. */
  start(params, save = null) {
    if (this.running) throw new Error("Já existe um scan em andamento");
    const p = { ...DEFAULT_PARAMS, ...params };
    if (!(p.step > 0)) throw new Error("O passo deve ser positivo");
    const te = tubeError(p);
    if (te) throw new Error(te);
    if (p.specimen === "tube" && !Number.isFinite(p.tube_x)) throw new Error("X da mesa não definido para o modo Tubulação");
    this.stopFlag = false;
    this.waiting = null;
    this.waited = 0;
    this.error = null;
    this.running = true;
    this.progress = { done: 0, total: 0, eta: null, msg: "Configurando o VNA" };
    this.task = this._run(p, save);
    return this.task;
  }

  stop() {
    this.stopFlag = true;
    this.waiting = null;
    this._resume?.();
  }

  /** Tubulação: o usuário girou o tubo; mede a linha seguinte. */
  proceed() {
    if (!this.waiting) throw new Error("O scan não está esperando o giro do tubo");
    this.waiting = null; // já: a interface esconde o botão e não confirma o mesmo giro duas vezes
    this._resume?.();
  }

  /** Tubulação: antes da linha i, espera o usuário girar o tubo e confirmar. */
  async _waitTurn(i, xs) {
    if (this.result.params.specimen !== "tube" || i === 0) return;
    const msg = this.progress.msg;
    const t = Date.now();
    this.waiting = { index: i, total: xs.length, x: xs[i] };
    this.progress.msg = `Gire o tubo para a posição ${i + 1}/${xs.length} (X = ${xs[i].toFixed(2)} mm de arco) e clique em 'Continuar'`;
    try {
      await new Promise((resolve) => {
        this._resume = resolve;
        if (this.stopFlag) resolve();
      });
    } finally {
      this._resume = null;
      this.waiting = null;
      this.waited += (Date.now() - t) / 1000;
      this.progress.msg = msg;
    }
  }

  // ---- execução ----
  async _run(p, save) {
    const tStart = Date.now();
    let xm0 = null; // X da mesa na primeira linha (volta para ele no fim)
    try {
      await this.vna.configure(p.f1, p.f2, p.npts);
      const xs = scanXs(p);
      const ys = scanAxis(p, p.y0, p.y1);
      const xm = p.specimen === "tube" ? Array.from(xs, () => p.tube_x) : Array.from(xs); // X da mesa por linha
      this.result = {
        S11: emptyS11(xs.length, ys.length, p.npts),
        xs,
        ys,
        freqs: this.vna.freqs,
        params: { ...p },
        started: isoLocal(),
        complete: false,
      };
      xm0 = xm[0];
      if (p.mode === "step") await this._runStep(p, xs, xm, ys, this.result.S11);
      else await this._runContinuous(p, xs, xm, ys, this.result.S11);
      this.result.complete = !this.stopFlag;
      this.progress.msg = this.result.complete ? "Concluído" : "Interrompido";
    } catch (e) {
      if (e instanceof LimitHit) this.error = `Fim de curso acionado durante o scan (${e.message}). Use 'Destravar' e afaste o eixo.`;
      else {
        console.error(e);
        this.error = e.message || String(e);
      }
      this.progress.msg = "Erro";
    } finally {
      if (this.result) {
        this.result.duration_s = Math.round((Date.now() - tStart) / 100) / 10;
        if (save) {
          try {
            this.result.file = await save(this.result);
          } catch (e) {
            this.error = (this.error || "") + ` | Falha ao salvar: ${e.message}`;
          }
        }
      }
      this.running = false;
      try {
        if (!this.grbl.alarm && this.result && this.error == null) {
          await this.grbl.move_to(xm0, this.result.ys[0], null, MAX_FEED);
        }
      } catch {}
    }
  }

  _eta(done, total, t0) {
    const el = (Date.now() - t0) / 1000 - this.waited;
    Object.assign(this.progress, { done, total, eta: done ? Math.round((el / done) * (total - done) * 10) / 10 : null });
  }

  async _runStep(p, xs, xm, ys, S) {
    const total = xs.length * ys.length;
    const nf = p.npts;
    let done = 0;
    const t0 = Date.now();
    this.progress.msg = "Scan passo a passo";
    for (let i = 0; i < xs.length; i++) {
      await this._waitTurn(i, xs);
      const order = [...ys.keys()];
      if (i % 2) order.reverse(); // serpentina
      for (const j of order) {
        if (this.stopFlag) return;
        await this.grbl.move_to(xm[i], ys[j], null, MAX_FEED);
        await sleep(p.settle * 1000);
        const [, , s] = await this.vna.sweep();
        const o = (i * ys.length + j) * nf;
        S.re.set(s.re, o);
        S.im.set(s.im, o);
        done++;
        this._eta(done, total, t0);
        this.onLine();
      }
    }
  }

  async _runContinuous(p, xs, xm, ys, S) {
    const T = this.vna.sweep_time;
    const feed = p.feed > 0 ? p.feed : Math.min(MAX_FEED, (p.step / T) * 60.0);
    const v = feed / 60.0;
    const d = ys[ys.length - 1] >= ys[0] ? 1.0 : -1.0;
    const ya = ys[0] - d * p.overscan;
    const yb = ys[ys.length - 1] + d * p.overscan;
    const nf = p.npts;
    const ny = ys.length;
    Object.assign(this.result, { feed, raw_y: [], raw_s: [], raw_line: [] });
    this.progress.msg = `Scan contínuo a ${feed.toFixed(0)} mm/min (${v.toFixed(2)} mm/s, ${(v * T).toFixed(2)} mm por varredura)`;
    const t0 = Date.now();
    for (let i = 0; i < xs.length; i++) {
      await this._waitTurn(i, xs);
      if (this.stopFlag) return;
      await this.grbl.move_to(xm[i], ya, null, MAX_FEED);
      await this.grbl.send(`G90 G1 Y${yb.toFixed(3)} F${feed.toFixed(0)}`);
      const tLine = now();
      const sweeps = [];
      for (;;) {
        sweeps.push(await this.vna.sweep());
        if (this.grbl.alarm) throw new LimitHit(this.grbl.alarm);
        if (this.grbl.state === "Idle" && this.grbl.status_time > tLine + 0.3) break;
        if (this.stopFlag) {
          await this.grbl.hold();
          await sleep(300);
          await this.grbl.reset();
          await this.grbl.unlock();
          return;
        }
      }
      // instante de cada ponto de frequência -> posição Y pelo histórico do GRBL
      const hist = this.grbl.history_array(tLine - 1.0);
      const ht = hist.map((r) => r[0]);
      const hy = hist.map((r) => r[2]);
      const yy = sweeps.map(([a, b, , o]) => Float64Array.from({ length: nf }, (_, k) => interp(a + ((o[k] + 0.5) / nf) * (b - a), ht, hy)));
      const ss = sweeps.map(([, , s]) => s);
      const line = gridLine(ys, yy, ss);
      S.re.set(line.re, i * ny * nf);
      S.im.set(line.im, i * ny * nf);
      this.result.raw_y.push(...yy);
      this.result.raw_s.push(...ss);
      this.result.raw_line.push(...ss.map(() => i));
      this._eta(i + 1, xs.length, t0);
      this.onLine();
    }
  }
}

// ---------------- arquivos ----------------
/** Nome do arquivo como no app em Python: AAAAMMDD_HHMMSS_nome.npz. */
export function fileName(result, date = new Date()) {
  const z = (v) => String(v).padStart(2, "0");
  const stamp = `${date.getFullYear()}${z(date.getMonth() + 1)}${z(date.getDate())}_${z(date.getHours())}${z(date.getMinutes())}${z(date.getSeconds())}`;
  const name = [...(result.params?.name ?? "scan")].filter((c) => /[\p{L}\p{N}_-]/u.test(c)).join("") || "scan";
  return `${stamp}_${name}.npz`;
}

/** Serializa o resultado no mesmo formato do scan.save do app em Python. */
export function toNpz(r) {
  const meta = {};
  for (const k of ["params", "started", "complete", "duration_s"]) if (k in r) meta[k] = r[k];
  meta.feed = r.feed ?? null;
  const [nx, ny, nf] = r.S11.shape;
  const arrays = {
    S11: { dtype: "<c16", shape: [nx, ny, nf], data: r.S11 },
    xs: { dtype: "<f8", shape: [nx], data: r.xs },
    ys: { dtype: "<f8", shape: [ny], data: r.ys },
    freqs: { dtype: "<f8", shape: [nf], data: r.freqs },
    meta: { dtype: "<U", shape: [], data: JSON.stringify(meta) },
  };
  if (r.raw_s?.length) {
    const m = r.raw_s.length;
    const flat = (rows) => {
      const out = new Float64Array(m * nf);
      rows.forEach((row, q) => out.set(row, q * nf));
      return out;
    };
    arrays.raw_y = { dtype: "<f8", shape: [m, nf], data: flat(r.raw_y) };
    arrays.raw_s = { dtype: "<c16", shape: [m, nf], data: { re: flat(r.raw_s.map((s) => s.re)), im: flat(r.raw_s.map((s) => s.im)) } };
    arrays.raw_line = { dtype: "<i8", shape: [m], data: Float64Array.from(r.raw_line) };
  }
  return writeNpz(arrays);
}

/** Lê um .npz salvo por este app ou pelo app em Python. */
export async function fromNpz(bytes, file = null) {
  const z = await readNpz(bytes);
  for (const k of ["S11", "xs", "ys", "freqs"]) if (!z[k]) throw new Error(`O arquivo não tem '${k}'`);
  if (z.S11.shape.length !== 3) throw new Error("S11 deve ter 3 dimensões (nx, ny, nf)");
  const meta = z.meta ? JSON.parse(z.meta.data) : {};
  const S = z.S11.data.re ? z.S11.data : { re: z.S11.data, im: new Float64Array(z.S11.data.length) };
  const r = {
    S11: { re: S.re, im: S.im, shape: z.S11.shape },
    xs: z.xs.data,
    ys: z.ys.data,
    freqs: z.freqs.data,
    params: meta.params ?? {},
    started: meta.started ?? null,
    complete: meta.complete ?? null,
    duration_s: meta.duration_s ?? null,
    feed: meta.feed ?? null,
    file,
  };
  if (z.raw_s && z.raw_y && z.raw_line) {
    const [m, nf] = z.raw_s.shape;
    const row = (a, q) => a.slice(q * nf, (q + 1) * nf);
    r.raw_y = Array.from({ length: m }, (_, q) => row(z.raw_y.data, q));
    r.raw_s = Array.from({ length: m }, (_, q) => ({ re: row(z.raw_s.data.re, q), im: row(z.raw_s.data.im, q) }));
    r.raw_line = Array.from(z.raw_line.data);
  }
  return r;
}

/** Texto CSV do C-scan exibido (mesmo formato do app em Python). */
export function cscanCsv(r, z, fidx, kind, bg) {
  const f = fidx < 0 ? "todas" : `${(r.freqs[fidx] / 1e9).toFixed(4)} GHz`;
  const g = (v) => (Number.isFinite(v) ? String(Number(v.toPrecision(6))) : "");
  const lines = [`# C-scan ${kind}, frequencia ${f}, fundo subtraido=${bg ? "True" : "False"}`];
  lines.push("y\\x," + Array.from(r.xs, (x) => x.toFixed(3)).join(","));
  r.ys.forEach((y, j) => lines.push(`${y.toFixed(3)},` + Array.from(z[j], g).join(",")));
  return lines.join("\n") + "\n";
}
