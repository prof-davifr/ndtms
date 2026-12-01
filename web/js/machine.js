// Estado da máquina e operações da interface (o que o server.py faz no app em Python):
// conexão, validação da faixa segura, jog, referenciamento, VNA e scan.
import { sleep } from "./timer.js";
import { Grbl, GrblError, LimitHit, SimGrbl } from "./grbl.js";
import { SimVna, Vna } from "./vna.js";
import { Scanner, DEFAULT_PARAMS, tubeError } from "./scan.js";

// Faixa segura após o referenciamento (WPos, mm). Chaves: +X/+Y em +2, −X em ≈ −28, −Y em ≈ −43.
export const SAFE = { X: [-26.0, 0.0], Y: [-41.0, 0.0] };

export class Machine {
  constructor({ onMessage = () => {}, requireReference = true } = {}) {
    this.grbl = null;
    this.vna = null;
    this.scanner = null;
    this.simulated = false;
    this.busy = null; // descrição da operação longa em andamento
    this.onMessage = onMessage;
    this.loaded = null; // scan aberto de um arquivo
    this.save = null; // função que grava o resultado de um scan e devolve o nome do arquivo
    // Sem referência, o (0, 0) fica onde a mesa estava ao ligar, e a área do scan pode passar
    // do curso. Só os testes com o simulador desligam esta exigência.
    this.requireReference = requireReference;
  }

  msg(text) {
    this.onMessage(text);
  }

  need({ grbl = true, vna = false, idle = true } = {}) {
    if (grbl && !this.grbl) throw new Error("Mesa (GRBL) não conectada");
    if (vna && !this.vna) throw new Error("VNA não conectado");
    if (idle && this.scanner?.running) throw new Error("Scan em andamento");
    if (idle && this.busy) throw new Error(`Ocupado: ${this.busy}`);
  }

  async runBusy(label, fn) {
    this.busy = label;
    try {
      return await fn();
    } catch (e) {
      if (e instanceof LimitHit) {
        this.msg(`Fim de curso acionado: ${e.message}`);
        throw new Error(`Fim de curso acionado (${e.message}). Use 'Destravar' e afaste o eixo.`);
      }
      throw e;
    } finally {
      this.busy = null;
    }
  }

  // ---------------- conexão ----------------
  /** Conecta a mesa e o VNA. As portas são objetos SerialPort (Web Serial). */
  async connect({ grblPort = null, vnaPort = null, simulate = false } = {}) {
    await this.disconnect();
    try {
      if (simulate) {
        this.grbl = new SimGrbl();
        await this.grbl.connect();
        this.vna = new SimVna((t) => this.grbl.position_at(t));
        await this.vna.connect();
      } else {
        this.grbl = new Grbl(grblPort);
        await this.grbl.connect();
        try {
          this.vna = new Vna(vnaPort);
          await this.vna.connect();
        } catch (e) {
          try {
            await this.vna?.close();
          } catch {}
          this.vna = null;
          this.msg(`VNA não conectado: ${e.message}`);
        }
      }
    } catch (e) {
      console.error(e);
      await this.disconnect();
      throw new Error(`Falha ao conectar: ${e.message}`);
    }
    this.simulated = simulate;
    this.scanner = this.vna ? new Scanner(this.grbl, this.vna) : null;
    this.msg(`Conectado: mesa ${this.grbl.port}` + (this.vna ? `, VNA ${this.vna.port}` : ", sem VNA"));
  }

  async disconnect() {
    if (this.scanner?.running) {
      this.scanner.stop();
      await sleep(500);
    }
    for (const dev of [this.grbl, this.vna]) {
      try {
        if (dev) await dev.close();
      } catch {}
    }
    this.grbl = this.vna = this.scanner = null;
  }

  safeRange() {
    const rng = this.grbl?.safe_range(SAFE);
    if (!rng) return null;
    const r1 = (v) => Math.round(v * 10) / 10;
    return { X: rng.X.map(r1), Y: rng.Y.map(r1) };
  }

  state() {
    const s = { connected: Boolean(this.grbl), simulated: this.simulated, busy: this.busy, safe: null };
    if (this.grbl) {
      s.safe = this.safeRange();
      s.grbl = { ...this.grbl.info(), port: this.grbl.port };
    }
    if (this.vna) s.vna = { port: this.vna.port, f1: this.vna.f1, f2: this.vna.f2, n: this.vna.n, sweep_time: this.vna.sweep_time };
    const sc = this.scanner;
    if (sc) {
      s.scan = { running: sc.running, progress: { ...sc.progress }, error: sc.error, has_result: sc.result != null,
        file: sc.result?.file ?? null, waiting: sc.waiting ? { ...sc.waiting } : null };
    }
    return s;
  }

  // ---------------- movimento ----------------
  /** Recusa alvos fora da faixa segura (só quando a mesa está referenciada). */
  checkTarget(x = null, y = null, margin = 0.0) {
    const rng = this.grbl.safe_range(SAFE);
    if (rng == null) return;
    for (const [ax, v] of [["X", x], ["Y", y]]) {
      if (v == null) continue;
      const [lo, hi] = rng[ax];
      if (v - margin < lo - 1e-6 || v + margin > hi + 1e-6) {
        const extra = margin ? ` (inclui ${margin} mm de sobrecurso)` : "";
        throw new Error(`${ax} = ${v.toFixed(1)} mm fica fora da faixa segura [${lo.toFixed(1)}, ${hi.toFixed(1)}]${extra}`);
      }
    }
  }

  async jog(axis, dist, feed = 300) {
    this.need();
    axis = String(axis).toUpperCase();
    if (!["X", "Y", "Z"].includes(axis)) throw new Error("Eixo inválido");
    if (axis === "Z" && Math.abs(dist) > 10) throw new Error("Jog do Z limitado a 10 mm por vez");
    if (this.grbl.limits[axis]) {
      // com a chave já pressionada o hard limit não dispara de novo: o eixo poderia forçar o batente
      throw new Error(`Chave de ${axis} pressionada: use 'Afastar da chave' (Avançado)`);
    }
    if (axis !== "Z") {
      const target = this.grbl.wpos["XY".indexOf(axis)] + dist;
      if (axis === "X") this.checkTarget(target, null);
      else this.checkTarget(null, target);
    }
    await this.runBusy(`jog ${axis}`, () => this.grbl.move_rel(axis, dist, Math.min(feed, 480)));
  }

  async goto(x = null, y = null, feed = 400) {
    this.need();
    if (this.grbl.limits.X || this.grbl.limits.Y) throw new Error("Há uma chave de fim de curso pressionada: afaste o eixo antes");
    this.checkTarget(x, y);
    await this.runBusy("movendo", () => this.grbl.move_to(x, y, null, Math.min(feed, 480)));
  }

  /** Parada imediata: interrompe o scan, segura o movimento e reseta o GRBL. */
  async stop() {
    if (this.scanner?.running) this.scanner.stop();
    if (this.grbl) {
      await this.grbl.hold();
      await sleep(300);
      await this.grbl.reset();
    }
    this.msg("PARADA acionada");
  }

  async unlock() {
    this.need({ idle: false });
    if (this.grbl.alarm) await this.grbl.reset();
    await this.grbl.unlock();
  }

  /** Afasta um eixo que está em cima de uma chave. */
  async pullOff(axis, dist) {
    this.need();
    await this.runBusy("afastando da chave", async () => {
      if (this.grbl.alarm) await this.grbl.reset();
      await this.grbl.pull_off(String(axis).toUpperCase(), dist);
    });
  }

  async reference() {
    this.need();
    await this.runBusy("referenciando XY", async () => {
      this.msg("Referenciando X e Y (procurando as chaves +X e +Y)…");
      await this.grbl.reference("XY");
      this.msg("Referência XY concluída: (0, 0) está a 2 mm das chaves +X e +Y");
    });
  }

  async origin() {
    this.need();
    await this.grbl.set_origin("XY");
    await sleep(150); // espera um status com a nova WPos
    this.msg(
      "Origem XY definida na posição atual" +
        (this.grbl.safe_range(SAFE)
          ? " (a referência e a faixa segura continuam valendo)"
          : " (mesa não referenciada: área não será validada)"),
    );
  }

  async gcode(cmd) {
    this.need();
    cmd = cmd.trim();
    if (cmd.toUpperCase() === "$H") throw new Error("$H desativado: o firmware atual faria homing do Z, que não tem chave");
    return this.runBusy("G-code", () => this.grbl.send(cmd));
  }

  // ---------------- VNA ----------------
  async vnaConfig(f1, f2, n) {
    this.need({ grbl: false, vna: true });
    await this.runBusy("configurando VNA", () => this.vna.configure(f1, f2, n));
  }

  async vnaSweep() {
    this.need({ grbl: false, vna: true });
    return this.runBusy("medindo", async () => {
      const [, , s] = await this.vna.sweep();
      return { freqs: this.vna.freqs, re: s.re, im: s.im };
    });
  }

  // ---------------- scan ----------------
  /** Valida e inicia um scan. Devolve a promessa da execução. */
  scanStart(params) {
    this.need({ vna: true });
    if (!this.scanner) throw new Error("VNA não conectado");
    const g = this.grbl;
    if (g.alarm || g.state === "Alarm") throw new Error("Mesa em alarme: use 'Destravar' (ou 'Referenciar XY') antes");
    if (g.limits.X || g.limits.Y) throw new Error("Há uma chave de fim de curso pressionada: afaste o eixo antes");
    const p = { ...DEFAULT_PARAMS, ...params };
    const tube = p.specimen === "tube";
    const keys = tube ? ["y0", "y1", "step", "f1", "f2", "npts", "tube_n", "tube_step"] : ["x0", "x1", "y0", "y1", "step", "f1", "f2", "npts"];
    for (const k of keys) {
      if (!Number.isFinite(p[k])) throw new Error(`Valor inválido em '${k}'`);
    }
    const te = tubeError(p);
    if (te) throw new Error(te);
    if (tube) p.tube_x = Math.round(g.wpos[0] * 1000) / 1000; // a mesa fica no X atual
    if (g.safe_range(SAFE)) {
      const margin = p.mode === "continuous" ? p.overscan : 0;
      for (const v of tube ? [p.tube_x] : [p.x0, p.x1]) this.checkTarget(v, null);
      for (const v of [p.y0, p.y1]) this.checkTarget(null, v, margin);
    } else if (this.requireReference) {
      throw new Error("Mesa não referenciada: use 'Referenciar XY' antes do scan");
    } else {
      this.msg("Aviso: mesa não referenciada, área não validada (só a vigia dos fins de curso protege)");
    }
    this.loaded = null;
    const task = this.scanner.start(p, this.save);
    const mode = p.mode === "step" ? "passo a passo" : "contínuo";
    this.msg(tube ? `Scan iniciado (tubulação, ${mode}, mesa em X = ${p.tube_x.toFixed(2)} mm)` : `Scan iniciado (${p.mode})`);
    return task;
  }

  scanStop() {
    this.scanner?.stop();
  }

  /** Modo Tubulação: o tubo já foi girado; o scan mede a linha seguinte. */
  scanContinue() {
    if (!this.scanner?.running || !this.scanner.waiting) throw new Error("O scan não está esperando o giro do tubo");
    this.scanner.proceed();
  }

  /** Scan exibido: o do scanner (em andamento ou o último) ou o aberto de um arquivo. */
  current() {
    if (this.loaded) return this.loaded;
    return this.scanner?.result ?? null;
  }
}

export { GrblError, LimitHit };
