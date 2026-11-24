// Driver do GRBL 0.9j (Arduino Uno) e simulador com a mesma interface.
//
// Um leitor separa as mensagens do GRBL (status, ok/error, alarmes) e um laço consulta o
// status ('?') periodicamente, guardando um histórico (tempo, posição) usado pelo scan
// contínuo para saber onde a antena estava em cada medida.
import { now, sleep } from "./timer.js";
import { AsyncQueue, Mutex, Signal, interp } from "./util.js";
import { SerialLink, portLabel } from "./serial.js";

export class GrblError extends Error {}

/** Um fim de curso foi acionado (hard limit). */
export class LimitHit extends GrblError {}

const STATUS_RE = /<([A-Za-z]+)(.*)>/;
const HISTORY_MAX = 20000;

/** Fabricantes USB das placas Arduino e dos conversores USB-serial mais comuns. */
export const GRBL_VIDS = [0x2341, 0x2a03, 0x1a86, 0x0403, 0x10c4];

const r3 = (v) => Math.round(v * 1000) / 1000;

/** Partes comuns ao driver real e ao simulador. */
class Base {
  constructor() {
    this.state = "Desconectado";
    this.wpos = [0, 0, 0];
    this.mpos = [0, 0, 0];
    this.status_time = 0;
    this.alarm = null; // texto do último alarme, ou null
    this.referenced = { X: false, Y: false };
    this.limits = { X: false, Y: false, Z: false }; // chave pressionada agora
    this.guard = false; // vigia de fim de curso por software
    this.ref_mpos = null; // posição de máquina do ponto de referência
    this.history = []; // [t, x, y, z] em WPos
  }

  _record(t) {
    this.history.push([t, ...this.wpos]);
    if (this.history.length > HISTORY_MAX + 2000) this.history.splice(0, this.history.length - HISTORY_MAX);
  }

  /** Posição de trabalho interpolada no instante t (segundos de now()). */
  position_at(t) {
    const h = this.history;
    if (!h.length) return [...this.wpos];
    const ts = h.map((r) => r[0]);
    return [1, 2, 3].map((k) => interp(t, ts, h.map((r) => r[k])));
  }

  history_array(t0 = null) {
    return t0 == null ? [...this.history] : this.history.filter((r) => r[0] >= t0);
  }

  info() {
    return {
      state: this.state,
      wpos: this.wpos.map(r3),
      mpos: this.mpos.map(r3),
      alarm: this.alarm,
      referenced: { ...this.referenced },
      limits: { ...this.limits },
    };
  }

  // ---- operações de alto nível (usam as primitivas de cada classe) ----
  _alarmExc() {
    const a = this.alarm || "ALARM";
    return a.toLowerCase().includes("limit") || a.includes("Fim de curso") ? new LimitHit(a) : new GrblError(a);
  }

  /** Desliga o hard limit do firmware, que dispara falso com o ruído dos motores
   * (verificado na máquina), e passa a vigiar as chaves pelo status. Fica ativo
   * enquanto o app estiver conectado. */
  async enable_guard() {
    await this.send("$21=0");
    this.guard = true;
  }

  async move_to(x = null, y = null, z = null, feed = 300, wait = true) {
    const parts = ["X", "Y", "Z"].map((a, i) => [a, [x, y, z][i]]).filter(([, v]) => v != null)
      .map(([a, v]) => `${a}${v.toFixed(3)}`);
    if (!parts.length) return;
    await this.send(`G90 G1 ${parts.join(" ")} F${feed.toFixed(0)}`);
    if (wait) await this.wait_idle();
  }

  async move_rel(axis, dist, feed = 300, wait = true) {
    await this.send(`G91 G1 ${axis}${dist.toFixed(3)} F${feed.toFixed(0)}`);
    await this.send("G90");
    if (wait) await this.wait_idle();
  }

  async set_origin(axes = "XY") {
    await this.send("G10 L20 P1 " + [...axes].map((a) => `${a}0`).join(" "));
  }

  /** Afasta o eixo de uma chave acionada (a vigia fica suspensa durante o afastamento,
   * porque a chave começa pressionada). */
  async pull_off(axis, dist, feed = 200) {
    const guard = this.guard;
    this.guard = false;
    try {
      await this.unlock();
      await this.move_rel(axis, dist, feed);
      await sleep(200);
      if (this.limits[axis]) throw new GrblError(`A chave de ${axis} continua pressionada após afastar ${dist} mm`);
    } finally {
      this.guard = guard;
    }
  }

  /** Homing por software: procura a chave do lado + de cada eixo, afasta `pull` mm e
   * define essa posição como 0. (O $H do 0.9j também faz o Z, que não tem chave.)
   *
   * A origem é gravada só no fim, quando todos os eixos já estão na posição final
   * (se alguma batida exigir reset de hardware, a posição de máquina é zerada). */
  async reference(axes = "XY", seek = 80.0, feed = 200, pull = 2.0) {
    if (this.alarm || this.state === "Alarm") {
      await this.reset();
      await this.unlock();
    }
    await sleep(300);
    const pressed = [...axes].filter((a) => this.limits[a]);
    if (pressed.length) throw new GrblError(`Chave de ${pressed.join(", ")} pressionada: use 'Afastar da chave' antes`);
    for (const axis of axes) {
      await this.unlock();
      let hit = false;
      try {
        await this.move_rel(axis, seek, feed);
      } catch (e) {
        if (!(e instanceof LimitHit)) throw e;
        hit = true;
      }
      if (!hit) throw new GrblError(`A chave +${axis} não foi encontrada em ${seek} mm`);
      await this.reset();
      await this.pull_off(axis, -pull);
    }
    await this.set_origin(axes);
    await sleep(300); // espera um status novo
    this.ref_mpos = [...this.mpos]; // referência em coordenadas de máquina
    for (const a of axes) this.referenced[a] = true;
  }

  /** Faixa segura {eixo: [min, max]} em coordenadas de trabalho atuais, ou null se a
   * mesa não estiver referenciada. `safe` é dada em relação ao ponto de referência,
   * guardado em coordenadas de máquina; por isso sobrevive a 'Origem aqui'. */
  safe_range(safe) {
    if (!Object.values(this.referenced).every(Boolean) || this.ref_mpos == null) return null;
    const out = {};
    ["X", "Y"].forEach((a, i) => {
      const off = this.mpos[i] - this.wpos[i]; // WPos = MPos - off
      out[a] = [this.ref_mpos[i] + safe[a][0] - off, this.ref_mpos[i] + safe[a][1] - off];
    });
    return out;
  }
}

export class Grbl extends Base {
  constructor(serialPort, { baud = 115200, pollInterval = 0.05 } = {}) {
    super();
    if (!serialPort) throw new GrblError("Arduino/GRBL não encontrado");
    this.serialPort = serialPort;
    this.port = portLabel(serialPort);
    this.baud = baud;
    this.poll_interval = pollInterval;
    this.link = null;
    this.responses = new AsyncQueue();
    this.banner = new Signal();
    this.running = false;
    this.log = [];
    this.cmdLock = new Mutex();
    this.decoder = new TextDecoder();
    this.rxbuf = "";
  }

  // ---- conexão ----
  async connect() {
    this.link = new SerialLink(this.serialPort);
    this.link.onData = (chunk) => this._onData(chunk);
    this.link.onError = () => {
      this.state = "Erro serial";
    };
    this.running = true;
    this.banner.clear();
    await this.link.open(this.baud);
    if (!(await this.banner.wait(3000))) await this._write("\r\n"); // sem reset ao abrir: pede status
    this._poller();
    await sleep(300);
    this.responses.clear();
    await this.send("$10=19"); // status com MPos, WPos e estado das chaves (Lim)
    await this.enable_guard();
  }

  async close() {
    this.running = false;
    await sleep(200);
    if (this.link) await this.link.close();
    this.link = null;
    this.state = "Desconectado";
  }

  // ---- E/S ----
  _write(data) {
    return this.link.write(data);
  }

  _onData(chunk) {
    this.rxbuf += this.decoder.decode(chunk, { stream: true });
    let k;
    while ((k = this.rxbuf.indexOf("\n")) >= 0) {
      const line = this.rxbuf.slice(0, k).trim();
      this.rxbuf = this.rxbuf.slice(k + 1);
      if (line) this._handle(line);
    }
  }

  _log(line) {
    this.log.push(line);
    if (this.log.length > 200) this.log.shift();
  }

  _handle(line) {
    const t = now();
    if (line.startsWith("<")) {
      const m = STATUS_RE.exec(line);
      if (!m) return;
      this.state = m[1];
      const lim = /Lim:([01]{3})/.exec(m[2]);
      if (lim) {
        // o 0.9j imprime na ordem Z, Y, X
        const [z, y, x] = [...lim[1]].map((c) => c === "1");
        this.limits = { X: x, Y: y, Z: z };
        // Vigia por software: o status é amostrado num instante (bem menos sensível ao
        // ruído que a interrupção do firmware), então basta 1 leitura. A parada é por
        // reset, que corta os motores na hora; um feed hold desaceleraria por 2–3 mm
        // além da chave (houve choque no Y assim).
        if (this.guard && (x || y) && !this.alarm) {
          this._write(Uint8Array.of(0x18)).catch(() => {});
          this.alarm = "ALARM: Fim de curso (vigia de software)";
          this.referenced = { X: false, Y: false };
          this._log(this.alarm);
        }
      }
      for (const f of m[2].matchAll(/(MPos|WPos):([-\d.]+,[-\d.]+,[-\d.]+)/g)) {
        const v = f[2].split(",").map(Number);
        if (f[1] === "MPos") this.mpos = v;
        else this.wpos = v;
      }
      this.status_time = t;
      this._record(t);
      return;
    }
    this._log(line);
    if (line.startsWith("Grbl")) {
      this.banner.set();
      return;
    }
    if (line.startsWith("ALARM")) {
      if (!(this.alarm && this.alarm.includes("Fim de curso"))) this.alarm = line; // mantém o motivo original
      if (line.includes("Abort")) this.referenced = { X: false, Y: false }; // reset durante movimento
      this.state = "Alarm";
      this.responses.put(line);
      return;
    }
    if (line.includes("Reset to continue")) {
      this.alarm = this.alarm || "ALARM";
      return;
    }
    this.responses.put(line);
  }

  async _poller() {
    while (this.running) {
      if (!this.alarm) this._write("?").catch(() => {}); // após hard limit o 0.9j não responde até o reset
      await sleep(this.poll_interval * 1000);
    }
  }

  // ---- primitivas ----
  /** Envia uma linha e espera 'ok'. Retorna as linhas de dados recebidas. */
  send(cmd, timeout = 5.0) {
    if (this.alarm && !cmd.startsWith("$")) return Promise.reject(this._alarmExc());
    return this.cmdLock.run(async () => {
      this.responses.clear();
      await this._write(cmd.trim() + "\n");
      const data = [];
      const end = now() + timeout;
      while (now() < end) {
        const line = await this.responses.get(100);
        if (line == null) continue;
        if (line === "ok") return data;
        if (line.startsWith("error")) throw new GrblError(`${cmd}: ${line}`);
        if (line.startsWith("ALARM")) throw line.toLowerCase().includes("limit") ? new LimitHit(line) : new GrblError(line);
        data.push(line);
      }
      throw new GrblError(`Sem resposta do GRBL para '${cmd}'`);
    });
  }

  async wait_idle(timeout = 300.0) {
    const tCmd = now();
    const end = tCmd + timeout;
    while (now() < end) {
      if (this.alarm) throw this._alarmExc();
      if (this.state === "Idle" && this.status_time > tCmd + 0.12) return;
      await sleep(20);
    }
    throw new GrblError("Tempo esgotado esperando o movimento terminar");
  }

  async hold() {
    await this._write("!");
  }

  async resume() {
    await this._write("~");
  }

  /** Para tudo e descarta a fila.
   *
   * Tenta o soft reset (Ctrl-X), que mantém a posição. Depois de um hard limit o 0.9j
   * não atende o Ctrl-X (verificado na máquina), então faz reset de hardware pelo DTR,
   * que reinicia o Arduino e zera a posição de máquina (a referência se perde). */
  async reset() {
    const hardLimit = Boolean(this.alarm) && this.alarm.includes("Hard limit");
    this.banner.clear();
    if (!hardLimit) {
      await this._write(Uint8Array.of(0x18));
      if (await this.banner.wait(1500)) {
        await sleep(200);
        this.alarm = null;
        this.responses.clear();
        return;
      }
    }
    await this.link.setDTR(false);
    await sleep(100);
    await this.link.setDTR(true);
    if (!(await this.banner.wait(5000))) throw new GrblError("O GRBL não reiniciou após o reset");
    await sleep(300);
    this.alarm = null;
    this.referenced = { X: false, Y: false };
    this.responses.clear();
  }

  async unlock() {
    this.alarm = null;
    await this.send("$X");
  }
}

/** Mesa simulada: movimento linear no tempo e chaves nas duas pontas de X e Y
 * (posições de máquina medidas na mesa real). */
export class SimGrbl extends Base {
  static LIMITS = { X: [-28.0, 2.0], Y: [-43.0, 2.0] }; // em MPos, chave + em +2 mm

  constructor() {
    super();
    this.port = "SIMULADOR";
    this.seg = null; // [t0, p0, p1, duração]
    this.offset = [0, 0, 0]; // WPos = MPos - offset
    this.mpos = [-12.0, -20.0, 0.0];
    this.running = false;
    this.log = [];
    this.hard_limits = true;
    this.mode = "G90";
  }

  async connect() {
    this.running = true;
    this.state = "Alarm";
    this.alarm = null;
    this._tick();
  }

  async close() {
    this.running = false;
    this.state = "Desconectado";
  }

  _pos(t) {
    if (!this.seg) return this.mpos;
    const [t0, p0, p1, dur] = this.seg;
    const f = dur <= 0 ? 1.0 : Math.min(Math.max((t - t0) / dur, 0.0), 1.0);
    return p0.map((v, i) => v + (p1[i] - v) * f);
  }

  async _tick() {
    while (this.running) {
      const t = now();
      if (this.seg) {
        const p = this._pos(t);
        let hit = false;
        for (const [i, ax] of ["X", "Y"].entries()) {
          const [lo, hi] = SimGrbl.LIMITS[ax];
          const p0 = this.seg[1][i];
          if (this.hard_limits && ((p[i] >= hi && hi > p0) || (p[i] <= lo && lo < p0))) {
            this.mpos = p;
            this.seg = null;
            this.alarm = "ALARM: Hard limit";
            this.state = "Alarm";
            hit = true;
            break;
          }
        }
        if (!hit) {
          this.mpos = p;
          if (t >= this.seg[0] + this.seg[3]) {
            this.seg = null;
            this.state = "Idle";
          }
        }
      }
      this.wpos = this.mpos.map((v, i) => v - this.offset[i]);
      this.status_time = t;
      this._record(t);
      await sleep(20);
    }
  }

  async send(cmd) {
    cmd = cmd.trim().toUpperCase();
    if (cmd === "$X") {
      this.alarm = null;
      this.state = "Idle";
      return [];
    }
    if (cmd.startsWith("$21=")) {
      this.hard_limits = cmd.endsWith("1");
      return [];
    }
    if (cmd.startsWith("$")) return [];
    if (this.alarm) throw new LimitHit(this.alarm);
    if (this.state === "Alarm") throw new GrblError("error: Alarm lock");
    const words = {};
    for (const m of cmd.matchAll(/([A-Z])([-\d.]+)/g)) words[m[1]] = m[2];
    if (cmd.startsWith("G10")) {
      ["X", "Y", "Z"].forEach((a, i) => {
        if (a in words) this.offset[i] = this.mpos[i] - Number(words[a]);
      });
      return [];
    }
    if (cmd.includes("G91")) this.mode = "G91";
    if (cmd.includes("G90")) this.mode = "G90";
    const target = [...this.mpos];
    let moved = false;
    ["X", "Y", "Z"].forEach((a, i) => {
      if (a in words) {
        const v = Number(words[a]);
        target[i] = this.mode === "G91" ? this.mpos[i] + v : v + this.offset[i];
        moved = true;
      }
    });
    if (moved) {
      const feed = Number(words.F ?? 300) / 60.0;
      const dur = Math.hypot(...target.map((v, i) => v - this.mpos[i])) / feed;
      this.seg = [now(), [...this.mpos], target, dur];
      this.state = "Run";
    }
    return [];
  }

  async wait_idle(timeout = 300.0) {
    const end = now() + timeout;
    await sleep(30);
    while (now() < end) {
      if (this.alarm) throw new LimitHit(this.alarm);
      if (this.state === "Idle" && !this.seg) return;
      await sleep(20);
    }
    throw new GrblError("timeout");
  }

  async hold() {
    if (this.seg) {
      this.mpos = this._pos(now());
      this.seg = null;
      this.state = "Idle";
    }
  }

  async resume() {}

  async reset() {
    await this.hold();
    this.alarm = null;
    this.state = "Alarm";
  }

  async unlock() {
    await this.send("$X");
  }
}
