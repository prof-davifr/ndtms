// Processamento dos dados de scan: mapas C-scan, B-scan e A-scan (como o processing.py).
//
// S11 fica em dois vetores planos { re, im } (Float64Array) com forma (nx, ny, nf):
// o ponto (i, j, k) está em (i * ny + j) * nf + k. NaN onde não houve medida.

export const KINDS = ["mag", "db", "phase", "real", "imag"];

/** Cria S11 vazio (tudo NaN). */
export function emptyS11(nx, ny, nf) {
  const n = nx * ny * nf;
  return { re: new Float64Array(n).fill(NaN), im: new Float64Array(n).fill(NaN), shape: [nx, ny, nf] };
}

export function apply(re, im, kind) {
  switch (kind) {
    case "mag":
      return Math.hypot(re, im);
    case "db":
      return 20 * Math.log10(Math.hypot(re, im));
    case "phase":
      return (Math.atan2(im, re) * 180) / Math.PI;
    case "real":
      return re;
    case "imag":
      return im;
    default:
      throw new Error(`tipo desconhecido: ${kind}`);
  }
}

/** Fundo = média complexa de todas as posições, por frequência (ignora NaN). */
export function background(S) {
  const [nx, ny, nf] = S.shape;
  const re = new Float64Array(nf);
  const im = new Float64Array(nf);
  const cnt = new Float64Array(nf);
  for (let p = 0; p < nx * ny; p++) {
    for (let k = 0; k < nf; k++) {
      const o = p * nf + k;
      if (Number.isNaN(S.re[o]) || Number.isNaN(S.im[o])) continue;
      re[k] += S.re[o];
      im[k] += S.im[o];
      cnt[k]++;
    }
  }
  for (let k = 0; k < nf; k++) {
    re[k] = cnt[k] ? re[k] / cnt[k] : NaN;
    im[k] = cnt[k] ? im[k] / cnt[k] : NaN;
  }
  return { re, im };
}

/** Devolve uma função (i, j, k) -> [re, im], já com o fundo subtraído se pedido. */
function accessor(S, subtractBg) {
  const [, ny, nf] = S.shape;
  const bg = subtractBg ? background(S) : null;
  return (i, j, k) => {
    const o = (i * ny + j) * nf + k;
    return bg ? [S.re[o] - bg.re[k], S.im[o] - bg.im[k]] : [S.re[o], S.im[o]];
  };
}

/** Mapa ny × nx (linhas = Y, colunas = X) numa frequência. fidx < 0 integra todas as
 * frequências (média do módulo; com fundo subtraído, vira um mapa de 'energia do defeito'). */
export function cscan(S, fidx, kind = "mag", subtractBg = false, normalize = false) {
  const [nx, ny, nf] = S.shape;
  const at = accessor(S, subtractBg);
  const z = Array.from({ length: ny }, () => new Float64Array(nx));
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      let v;
      if (fidx == null || fidx < 0) {
        const absMode = kind === "mag" || kind === "db";
        let sum = 0;
        let n = 0;
        for (let k = 0; k < nf; k++) {
          const [re, im] = at(i, j, k);
          const x = absMode ? Math.hypot(re, im) : apply(re, im, kind);
          if (Number.isNaN(x)) continue;
          sum += x;
          n++;
        }
        v = n ? sum / n : NaN;
        if (kind === "db") v = 20 * Math.log10(v);
      } else {
        const [re, im] = at(i, j, fidx);
        v = apply(re, im, kind);
      }
      z[j][i] = v;
    }
  }
  if (normalize) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const row of z) for (const v of row) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    for (const row of z) for (let i = 0; i < nx; i++) row[i] = hi > lo ? (row[i] - lo) / (hi - lo) : row[i] * 0;
  }
  return z;
}

/** Fatia (posição × frequência) ao longo de X (index = linha Y) ou de Y (index = coluna X). */
export function bscan(S, axis, index, kind = "mag", subtractBg = false) {
  const [nx, ny, nf] = S.shape;
  const at = accessor(S, subtractBg);
  const npos = axis === "x" ? nx : ny;
  return Array.from({ length: npos }, (_, p) => {
    const row = new Float64Array(nf);
    for (let k = 0; k < nf; k++) {
      const [re, im] = axis === "x" ? at(p, index, k) : at(index, p, k);
      row[k] = apply(re, im, kind);
    }
    return row;
  });
}

export function ascan(S, i, j, kind = "mag", subtractBg = false) {
  const at = accessor(S, subtractBg);
  return Float64Array.from({ length: S.shape[2] }, (_, k) => apply(...at(i, j, k), kind));
}

function interpSorted(x, xp, fp) {
  let lo = 0;
  let hi = xp.length - 1;
  if (x <= xp[0]) return fp[0];
  if (x >= xp[hi]) return fp[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid;
    else hi = mid;
  }
  const dx = xp[hi] - xp[lo];
  return dx > 0 ? fp[lo] + ((x - xp[lo]) / dx) * (fp[hi] - fp[lo]) : fp[lo];
}

/** Interpola medidas contínuas de uma linha (posições irregulares) na grade regular.
 *
 * samplesY: m vetores de nf posições Y (uma por frequência, em cada varredura)
 * samplesS: m varreduras { re, im }
 * Retorna { re, im } com ny × nf valores, NaN fora da faixa medida. */
export function gridLine(ysGrid, samplesY, samplesS) {
  const ny = ysGrid.length;
  const m = samplesY.length;
  const nf = m ? samplesY[0].length : 0;
  const re = new Float64Array(ny * nf).fill(NaN);
  const im = new Float64Array(ny * nf).fill(NaN);
  if (m < 2) return { re, im };
  for (let k = 0; k < nf; k++) {
    const idx = Array.from({ length: m }, (_, r) => r).sort((a, b) => samplesY[a][k] - samplesY[b][k]);
    const y = idx.map((r) => samplesY[r][k]);
    const sr = idx.map((r) => samplesS[r].re[k]);
    const si = idx.map((r) => samplesS[r].im[k]);
    for (let j = 0; j < ny; j++) {
      const g = ysGrid[j];
      if (g < y[0] || g > y[m - 1]) continue;
      re[j * nf + k] = interpSorted(g, y, sr);
      im[j * nf + k] = interpSorted(g, y, si);
    }
  }
  return { re, im };
}
