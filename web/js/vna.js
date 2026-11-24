// NanoVNA V2 pela Web Serial (protocolo binário do nanovna.py) e um simulador com a
// mesma interface.
import { now, sleep } from "./timer.js";
import { Mutex, linspace, normalRng } from "./util.js";
import { ByteBuffer, SerialLink, portLabel } from "./serial.js";

export const MAX_POINTS = 255; // o comando de leitura da FIFO tem contador de 1 byte
export const VNA_VIDS = [0x04b4];

export class VnaError extends Error {}

function checkConfig(f1, f2, n) {
  if (!(n >= 1 && n <= MAX_POINTS)) throw new VnaError(`Número de pontos deve estar entre 1 e ${MAX_POINTS}`);
  if (!(f1 >= 50e3 && f1 <= f2 && f2 <= 4.4e9)) throw new VnaError("Faixa de frequência inválida (50 kHz – 4,4 GHz)");
}

export class Vna {
  constructor(serialPort) {
    if (!serialPort) throw new VnaError("NanoVNA V2 não encontrado");
    this.serialPort = serialPort;
    this.port = portLabel(serialPort);
    this.link = null;
    this.rx = new ByteBuffer();
    this.lock = new Mutex();
    this.f1 = 3e9;
    this.f2 = 4e9;
    this.n = 101;
    this.sweep_time = null;
  }

  async connect() {
    this.link = new SerialLink(this.serialPort);
    this.link.onData = (chunk) => this.rx.push(chunk);
    await this.link.open(115200);
    await this.configure(this.f1, this.f2, this.n);
  }

  async close() {
    if (this.link) await this.link.close();
    this.link = null;
  }

  get freqs() {
    return linspace(this.f1, this.f2, this.n);
  }

  /** Registradores de início (0x00), passo (0x10) e número de pontos (0x20). */
  _sweepCommand(f1, f2, n) {
    const step = n > 1 ? (f2 - f1) / (n - 1) : 0;
    const b = new Uint8Array(24);
    const v = new DataView(b.buffer);
    b.set([0x23, 0x00], 0);
    v.setBigUint64(2, BigInt(Math.trunc(f1)), true);
    b.set([0x23, 0x10], 10);
    v.setBigUint64(12, BigInt(Math.trunc(step)), true);
    b.set([0x21, 0x20], 20);
    v.setUint16(22, n, true);
    return b;
  }

  async configure(f1, f2, n) {
    n = Math.trunc(n);
    checkConfig(f1, f2, n);
    await this.lock.run(async () => {
      this.f1 = Number(f1);
      this.f2 = Number(f2);
      this.n = n;
      await this.link.write(this._sweepCommand(this.f1, this.f2, n));
      await sleep(50);
    });
    let t0;
    let t1;
    for (let pass = 0; pass < 2; pass++) {
      // a primeira leitura pode misturar a varredura anterior
      let ok = false;
      for (let tries = 0; tries < 5 && !ok; tries++) {
        // a primeira pode vir incompleta logo após mudar a faixa
        try {
          [t0, t1] = await this.sweep();
          ok = true;
        } catch (e) {
          if (!(e instanceof VnaError)) throw e;
          await sleep(100);
        }
      }
      if (!ok) throw new VnaError("O VNA não respondeu à nova configuração");
    }
    this.sweep_time = t1 - t0;
  }

  /** Uma varredura. Retorna [t_inicio, t_fim, s11, ordem], com s11 = {re, im}.
   *
   * Depois de limpar a FIFO, o V2 continua a varredura de onde estava, então os pontos
   * chegam fora de ordem de frequência. `ordem[k]` é a posição (0..n-1) em que a
   * frequência k foi medida, usada para estimar o instante de cada ponto. */
  sweep() {
    return this.lock.run(async () => {
      const n = this.n;
      this.rx.clear();
      const t0 = now();
      const cmd = new Uint8Array(14);
      cmd.set([0x20, 0x30, 0x00], 8); // depois de 8 zeros (protocolo num estado conhecido): limpa a FIFO
      cmd.set([0x18, 0x30, n], 11); // lê n valores
      await this.link.write(cmd);
      const arr = await this.rx.read(n * 32, 3000);
      const t1 = now();
      if (arr.length !== n * 32) throw new VnaError(`Leitura incompleta do VNA (${arr.length} de ${n * 32} bytes)`);
      const v = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
      const re = new Float64Array(n).fill(NaN);
      const im = new Float64Array(n).fill(NaN);
      const order = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const o = i * 32;
        const idx = v.getUint16(o + 24, true);
        if (idx >= n) continue;
        const fr = v.getInt32(o, true);
        const fi = v.getInt32(o + 4, true);
        const rr = v.getInt32(o + 8, true);
        const ri = v.getInt32(o + 12, true);
        const d = fr * fr + fi * fi; // refl / fwd
        re[idx] = (rr * fr + ri * fi) / d;
        im[idx] = (ri * fr - rr * fi) / d;
        order[idx] = i;
      }
      if (re.some(Number.isNaN)) throw new VnaError("Varredura com pontos faltando");
      return [t0, t1, { re, im }, order];
    });
  }
}

/** Simula uma antena sobre uma placa com um cilindro (como o sugador de solda)
 * orientado ao longo de Y. Precisa de uma função que devolva a posição (x, y) no tempo t. */
export class SimVna {
  constructor(positionFn = null, ptsPerS = 300.0) {
    this.port = "SIMULADOR";
    this.positionFn = positionFn || (() => [0, 0, 0]);
    this.pts_per_s = ptsPerS;
    this.f1 = 3e9;
    this.f2 = 4e9;
    this.n = 101;
    this.sweep_time = null;
    this.normal = normalRng(0);
  }

  async connect() {
    await this.configure(this.f1, this.f2, this.n);
  }

  async close() {}

  get freqs() {
    return linspace(this.f1, this.f2, this.n);
  }

  async configure(f1, f2, n) {
    n = Math.trunc(n);
    if (!(n >= 1 && n <= MAX_POINTS)) throw new VnaError(`Número de pontos deve estar entre 1 e ${MAX_POINTS}`);
    this.f1 = Number(f1);
    this.f2 = Number(f2);
    this.n = n;
    this.sweep_time = 0.02 + n / this.pts_per_s;
  }

  _model(x, f) {
    const pb = -2 * Math.PI * f * 2.0e-9;
    const a = 0.15 * Math.exp(-(((x + 12.0) / 4.0) ** 2));
    const pd = -2 * Math.PI * f * 0.3e-9;
    return [0.8 * Math.cos(pb) + a * Math.cos(pd), 0.8 * Math.sin(pb) + a * Math.sin(pd)];
  }

  async sweep() {
    const t0 = now();
    const dt = this.sweep_time;
    const n = this.n;
    const f = this.freqs;
    await sleep(dt * 1000);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const ts = t0 + 0.02 + ((k + 0.5) / n) * (dt - 0.02);
      const [mr, mi] = this._model(this.positionFn(ts)[0], f[k]);
      re[k] = mr + this.normal() * 1e-3;
      im[k] = mi + this.normal() * 1e-3;
    }
    return [t0, now(), { re, im }, Float64Array.from({ length: n }, (_, k) => k)];
  }
}
