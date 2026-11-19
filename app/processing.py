"""Processamento dos dados de scan: mapas C-scan, B-scan e A-scan.

S11 tem forma (nx, ny, nf), complexo, NaN onde não houve medida."""
import numpy as np

KINDS = ("mag", "db", "phase", "real", "imag")


def _apply(z, kind):
    if kind == "mag":
        return np.abs(z)
    if kind == "db":
        with np.errstate(divide="ignore"):
            return 20 * np.log10(np.abs(z))
    if kind == "phase":
        return np.degrees(np.angle(z))
    if kind == "real":
        return z.real
    if kind == "imag":
        return z.imag
    raise ValueError(f"tipo desconhecido: {kind}")


def background(S):
    """Fundo = média complexa de todas as posições, por frequência."""
    return np.nanmean(S.reshape(-1, S.shape[-1]), axis=0)


def prepare(S, subtract_bg=False):
    if subtract_bg:
        return S - background(S)[None, None, :]
    return S


def cscan(S, fidx, kind="mag", subtract_bg=False, normalize=False):
    """Mapa (ny, nx) numa frequência. fidx = -1 integra todas as frequências
    (média do módulo; com fundo subtraído, vira um mapa de 'energia do defeito')."""
    P = prepare(S, subtract_bg)
    if fidx is None or fidx < 0:
        z = np.nanmean(np.abs(P), axis=2) if kind in ("mag", "db") else np.nanmean(_apply(P, kind), axis=2)
        if kind == "db":
            with np.errstate(divide="ignore"):
                z = 20 * np.log10(z)
    else:
        z = _apply(P[:, :, fidx], kind)
    if normalize:
        lo, hi = np.nanmin(z), np.nanmax(z)
        z = (z - lo) / (hi - lo) if hi > lo else z * 0
    return z.T  # linhas = Y, colunas = X (como o heatmap espera)


def bscan(S, axis, index, kind="mag", subtract_bg=False):
    """Fatia (posição × frequência) ao longo de X (index = linha Y) ou de Y (index = coluna X)."""
    P = prepare(S, subtract_bg)
    line = P[:, index, :] if axis == "x" else P[index, :, :]
    return _apply(line, kind)


def ascan(S, i, j, kind="mag", subtract_bg=False):
    return _apply(prepare(S, subtract_bg)[i, j, :], kind)


def grid_line(ys_grid, samples_y, samples_s):
    """Interpola medidas contínuas de uma linha (posições irregulares) na grade regular.

    samples_y: (m, nf) posição Y de cada frequência em cada varredura
    samples_s: (m, nf) S11 complexo
    Retorna (ny, nf), NaN fora da faixa medida."""
    ny, nf = len(ys_grid), samples_s.shape[1]
    out = np.full((ny, nf), np.nan + 0j)
    for k in range(nf):
        y = samples_y[:, k]
        o = np.argsort(y)
        y, s = y[o], samples_s[o, k]
        if len(y) < 2:
            continue
        inside = (ys_grid >= y[0]) & (ys_grid <= y[-1])
        out[inside, k] = np.interp(ys_grid[inside], y, s.real) + 1j * np.interp(ys_grid[inside], y, s.imag)
    return out
