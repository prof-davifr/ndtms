import { sleep } from "./timer.js";

/** Evento que pode ser esperado com tempo limite (como threading.Event). */
export class Signal {
  constructor() {
    this.flag = false;
    this.waiters = [];
  }

  set() {
    this.flag = true;
    for (const w of this.waiters.splice(0)) w(true);
  }

  clear() {
    this.flag = false;
  }

  /** Espera até `ms` milissegundos. Retorna true se o evento ocorreu. */
  wait(ms) {
    if (this.flag) return Promise.resolve(true);
    return new Promise((resolve) => {
      const w = (v) => resolve(v);
      this.waiters.push(w);
      sleep(ms).then(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          resolve(false);
        }
      });
    });
  }
}

/** Fila com espera e tempo limite (como queue.Queue). */
export class AsyncQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
  }

  put(x) {
    const w = this.waiters.shift();
    if (w) w(x);
    else this.items.push(x);
  }

  clear() {
    this.items.length = 0;
  }

  /** Retorna o próximo item, ou null se nada chegar em `ms` milissegundos. */
  get(ms) {
    if (this.items.length) return Promise.resolve(this.items.shift());
    return new Promise((resolve) => {
      const w = (v) => resolve(v);
      this.waiters.push(w);
      sleep(ms).then(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          resolve(null);
        }
      });
    });
  }
}

/** Executa uma tarefa assíncrona por vez, na ordem de chegada. */
export class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }

  run(fn) {
    const result = this.tail.then(() => fn());
    this.tail = result.catch(() => {});
    return result;
  }
}

/** Interpolação linear como np.interp: xp crescente, valores fora da faixa ficam nas pontas. */
export function interp(x, xp, fp) {
  const n = xp.length;
  if (n === 0) return NaN;
  if (x <= xp[0]) return fp[0];
  if (x >= xp[n - 1]) return fp[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid;
    else hi = mid;
  }
  const dx = xp[hi] - xp[lo];
  return dx > 0 ? fp[lo] + ((x - xp[lo]) / dx) * (fp[hi] - fp[lo]) : fp[lo];
}

/** Como np.linspace(a, b, n). */
export function linspace(a, b, n) {
  const out = new Float64Array(n);
  if (n === 1) {
    out[0] = a;
    return out;
  }
  const step = (b - a) / (n - 1);
  for (let i = 0; i < n; i++) out[i] = a + i * step;
  out[n - 1] = b;
  return out;
}

/** Arredondamento do Python 3 (metade para o par), para a grade sair igual à do app em Python. */
export function pyRound(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** Gerador pseudoaleatório com semente e distribuição normal (Box–Muller). */
export function normalRng(seed = 0) {
  let s = seed >>> 0;
  const uniform = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    const u = 1 - uniform();
    const v = uniform();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}
