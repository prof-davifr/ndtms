"""NanoVNA V2 (usa o nanovna.py do laboratório) e um simulador com a mesma interface."""
import logging
import os
import sys
import threading
import time

import numpy as np
import serial.tools.list_ports

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import nanovna  # noqa: E402

nanovna.logger = logging.getLogger("nanovna")  # o driver usa 'logger' sem defini-lo

MAX_POINTS = 255  # o comando de leitura da FIFO tem contador de 1 byte


class VnaError(Exception):
    pass


def find_vna_port():
    # O Windows enumera o V2 como PORTS\VID_04B4&PID_0008 e o pyserial reporta VID=0,
    # por isso procuramos também no hwid.
    for p in serial.tools.list_ports.comports():
        if p.vid == 0x04B4 or "VID_04B4&PID_0008" in (p.hwid or "").upper():
            return p.device
    return None


class Vna:
    def __init__(self, port=None):
        self.port = port or find_vna_port()
        if not self.port:
            raise VnaError("NanoVNA V2 não encontrado")
        self.nv = None
        self.lock = threading.Lock()
        self.f1, self.f2, self.n = 3e9, 4e9, 101
        self.sweep_time = None

    def connect(self):
        self.nv = nanovna.NanoVNAV2(self.port)
        self.configure(self.f1, self.f2, self.n)

    def close(self):
        if self.nv:
            self.nv.close()
        self.nv = None

    @property
    def freqs(self):
        return np.linspace(self.f1, self.f2, self.n)

    def configure(self, f1, f2, n):
        n = int(n)
        if not 1 <= n <= MAX_POINTS:
            raise VnaError(f"Número de pontos deve estar entre 1 e {MAX_POINTS}")
        if not (50e3 <= f1 <= f2 <= 4.4e9):
            raise VnaError("Faixa de frequência inválida (50 kHz – 4,4 GHz)")
        with self.lock:
            self.f1, self.f2, self.n = float(f1), float(f2), n
            self.nv.set_sweep(self.f1, self.f2, n)
            time.sleep(0.05)
        for _ in range(2):  # a primeira leitura pode misturar a varredura anterior
            for _ in range(5):  # a primeira pode vir incompleta logo após mudar a faixa
                try:
                    t0, t1, *_ = self.sweep()
                    break
                except VnaError:
                    time.sleep(0.1)
            else:
                raise VnaError("O VNA não respondeu à nova configuração")
        self.sweep_time = t1 - t0

    def sweep(self):
        """Uma varredura. Retorna (t_inicio, t_fim, s11 complexo, ordem).

        Depois de limpar a FIFO, o V2 continua a varredura de onde estava, então os pontos
        chegam fora de ordem de frequência. `ordem[k]` é a posição (0..n-1) em que a
        frequência k foi medida, usada para estimar o instante de cada ponto."""
        n = self.n
        with self.lock:
            ser = self.nv.serial
            t0 = time.perf_counter()
            ser.write(bytes([0] * 8))
            ser.write(bytes([0x20, 0x30, 0x00]))  # limpa a FIFO
            ser.write(bytes([0x18, 0x30, n]))  # lê n valores
            arr = ser.read(n * 32)
            t1 = time.perf_counter()
        if len(arr) != n * 32:
            raise VnaError(f"Leitura incompleta do VNA ({len(arr)} de {n * 32} bytes)")
        b = np.frombuffer(arr, dtype=np.uint8).reshape(n, 32)
        v = b[:, :24].copy().view("<i4").reshape(n, 6).astype(float)
        idx = b[:, 24:26].copy().view("<u2").reshape(n)
        fwd = v[:, 0] + 1j * v[:, 1]
        refl = v[:, 2] + 1j * v[:, 3]
        s = np.full(n, np.nan + 0j)
        order = np.zeros(n)
        ok = idx < n
        s[idx[ok]] = refl[ok] / fwd[ok]
        order[idx[ok]] = np.nonzero(ok)[0]
        if np.isnan(s).any():
            raise VnaError("Varredura com pontos faltando")
        return t0, t1, s, order


class SimVna:
    """Simula uma antena sobre uma placa com um cilindro (como o sugador de solda)
    orientado ao longo de Y. Precisa de uma função que devolva a posição (x, y) no tempo t."""

    def __init__(self, position_fn=None, pts_per_s=300.0):
        self.port = "SIMULADOR"
        self.position_fn = position_fn or (lambda t: np.zeros(3))
        self.pts_per_s = pts_per_s
        self.f1, self.f2, self.n = 3e9, 4e9, 101
        self.sweep_time = None
        self.rng = np.random.default_rng(0)

    def connect(self):
        self.configure(self.f1, self.f2, self.n)

    def close(self):
        pass

    @property
    def freqs(self):
        return np.linspace(self.f1, self.f2, self.n)

    def configure(self, f1, f2, n):
        n = int(n)
        if not 1 <= n <= MAX_POINTS:
            raise VnaError(f"Número de pontos deve estar entre 1 e {MAX_POINTS}")
        self.f1, self.f2, self.n = float(f1), float(f2), n
        self.sweep_time = 0.02 + n / self.pts_per_s

    def _model(self, x, f):
        base = 0.8 * np.exp(-1j * 2 * np.pi * f * 2.0e-9)
        bump = 0.15 * np.exp(-((x + 12.0) / 4.0) ** 2) * np.exp(-1j * 2 * np.pi * f * 0.3e-9)
        return base + bump

    def sweep(self):
        t0 = time.perf_counter()
        dt = self.sweep_time
        f = self.freqs
        ts = t0 + 0.02 + (np.arange(self.n) + 0.5) / self.n * (dt - 0.02)
        time.sleep(dt)
        x = np.array([self.position_fn(t)[0] for t in ts])
        s = self._model(x, f)
        s += (self.rng.normal(size=self.n) + 1j * self.rng.normal(size=self.n)) * 1e-3
        return t0, time.perf_counter(), s, np.arange(self.n, dtype=float)
