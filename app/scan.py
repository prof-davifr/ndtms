"""Motor de scan: modo passo a passo e modo contínuo (raster ao longo de Y)."""
import dataclasses
import datetime
import json
import os
import threading
import time
import traceback

import numpy as np

import processing
from grbl import LimitHit

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "dados")
MAX_FEED = 480.0  # mm/min ($110/$111 = 500)


@dataclasses.dataclass
class ScanParams:
    mode: str = "continuous"  # "continuous" | "step"
    x0: float = 0.0
    x1: float = -10.0
    y0: float = 0.0
    y1: float = -10.0
    step: float = 1.0  # mm (grade em X e Y)
    f1: float = 3e9
    f2: float = 4e9
    npts: int = 101
    feed: float = 0.0  # mm/min no modo contínuo; 0 = automático (1 passo por varredura)
    overscan: float = 1.5  # mm antes/depois de cada linha no modo contínuo
    settle: float = 0.05  # s de espera após parar, no modo passo a passo
    name: str = "scan"

    def axis(self, a0, a1):
        n = int(round(abs(a1 - a0) / self.step)) + 1
        return np.linspace(a0, a1, max(n, 1))


class Scanner:
    def __init__(self, grbl, vna, log=print):
        self.grbl, self.vna, self.log = grbl, vna, log
        self.thread = None
        self.stop_flag = threading.Event()
        self.running = False
        self.progress = {"done": 0, "total": 0, "eta": None, "msg": ""}
        self.result = None  # dict com S11, xs, ys, freqs, params, ...
        self.error = None

    # ---- controle ----
    def start(self, p: ScanParams):
        if self.running:
            raise RuntimeError("Já existe um scan em andamento")
        if p.step <= 0:
            raise ValueError("O passo deve ser positivo")
        self.stop_flag.clear()
        self.error = None
        self.running = True
        self.thread = threading.Thread(target=self._run, args=(p,), daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_flag.set()

    # ---- execução ----
    def _run(self, p):
        t_start = time.time()
        try:
            self.vna.configure(p.f1, p.f2, p.npts)
            xs, ys = p.axis(p.x0, p.x1), p.axis(p.y0, p.y1)
            S = np.full((len(xs), len(ys), p.npts), np.nan + 0j)
            self.result = {
                "S11": S, "xs": xs, "ys": ys, "freqs": self.vna.freqs,
                "params": dataclasses.asdict(p), "started": datetime.datetime.now().isoformat(timespec="seconds"),
                "complete": False,
            }
            with self.grbl.lock:
                if p.mode == "step":
                    self._run_step(p, xs, ys, S)
                else:
                    self._run_continuous(p, xs, ys, S)
            self.result["complete"] = not self.stop_flag.is_set()
            self.progress["msg"] = "Concluído" if self.result["complete"] else "Interrompido"
        except LimitHit as e:
            self.error = f"Fim de curso acionado durante o scan ({e}). Use 'Destravar' e afaste o eixo."
            self.progress["msg"] = "Erro"
        except Exception as e:
            traceback.print_exc()
            self.error = str(e)
            self.progress["msg"] = "Erro"
        finally:
            if self.result is not None:
                self.result["duration_s"] = round(time.time() - t_start, 1)
                try:
                    self.result["file"] = save(self.result)
                except Exception as e:
                    self.error = (self.error or "") + f" | Falha ao salvar: {e}"
            self.running = False
            try:
                if not self.grbl.alarm and self.result is not None and self.error is None:
                    self.grbl.move_to(self.result["xs"][0], self.result["ys"][0], feed=MAX_FEED)
            except Exception:
                pass

    def _eta(self, done, total, t0):
        el = time.time() - t0
        self.progress.update(done=done, total=total, eta=round(el / done * (total - done), 1) if done else None)

    def _run_step(self, p, xs, ys, S):
        total, done, t0 = len(xs) * len(ys), 0, time.time()
        self.progress.update(msg="Scan passo a passo")
        for i, x in enumerate(xs):
            order = range(len(ys)) if i % 2 == 0 else range(len(ys) - 1, -1, -1)  # serpentina
            for j in order:
                if self.stop_flag.is_set():
                    return
                self.grbl.move_to(x, ys[j], feed=MAX_FEED)
                time.sleep(p.settle)
                _, _, s, _ = self.vna.sweep()
                S[i, j] = s
                done += 1
                self._eta(done, total, t0)

    def _run_continuous(self, p, xs, ys, S):
        T = self.vna.sweep_time
        feed = p.feed if p.feed > 0 else min(MAX_FEED, p.step / T * 60.0)
        v = feed / 60.0
        d = 1.0 if ys[-1] >= ys[0] else -1.0
        ya, yb = ys[0] - d * p.overscan, ys[-1] + d * p.overscan
        self.result.update(feed=feed, raw_y=[], raw_s=[], raw_line=[])
        self.progress.update(msg=f"Scan contínuo a {feed:.0f} mm/min ({v:.2f} mm/s, {v * T:.2f} mm por varredura)")
        t0 = time.time()
        for i, x in enumerate(xs):
            if self.stop_flag.is_set():
                return
            self.grbl.move_to(x, ya, feed=MAX_FEED)
            self.grbl.send(f"G90 G1 Y{yb:.3f} F{feed:.0f}")
            t_line = time.perf_counter()
            sweeps = []
            while True:
                ts0, ts1, s, order = self.vna.sweep()
                sweeps.append((ts0, ts1, s, order))
                if self.grbl.alarm:
                    raise LimitHit(self.grbl.alarm)
                if self.grbl.state == "Idle" and self.grbl.status_time > t_line + 0.3:
                    break
                if self.stop_flag.is_set():
                    self.grbl.hold()
                    time.sleep(0.3)
                    self.grbl.reset()
                    self.grbl.unlock()
                    return
            # instante de cada ponto de frequência -> posição Y pelo histórico do GRBL
            hist = self.grbl.history_array(t_line - 1.0)
            n = p.npts
            ty = np.array([a + (o + 0.5) / n * (b - a) for a, b, _, o in sweeps])  # (m, n)
            yy = np.interp(ty, hist[:, 0], hist[:, 2])
            ss = np.array([s for _, _, s, _ in sweeps])
            S[i] = processing.grid_line(ys, yy, ss)
            self.result["raw_y"].append(yy)
            self.result["raw_s"].append(ss)
            self.result["raw_line"].append(np.full(len(ss), i))
            self._eta(i + 1, len(xs), t0)


def save(r):
    os.makedirs(DATA_DIR, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    name = "".join(c for c in r["params"].get("name", "scan") if c.isalnum() or c in "-_") or "scan"
    path = os.path.join(DATA_DIR, f"{stamp}_{name}.npz")
    meta = {k: r[k] for k in ("params", "started", "complete", "duration_s") if k in r}
    meta["feed"] = r.get("feed")
    extra = {}
    if r.get("raw_s"):
        extra = dict(raw_y=np.concatenate(r["raw_y"]), raw_s=np.concatenate(r["raw_s"]),
                     raw_line=np.concatenate(r["raw_line"]))
    np.savez_compressed(path, S11=r["S11"], xs=r["xs"], ys=r["ys"], freqs=r["freqs"],
                        meta=json.dumps(meta), **extra)
    return os.path.basename(path)


def load(fname):
    z = np.load(os.path.join(DATA_DIR, os.path.basename(fname)), allow_pickle=False)
    meta = json.loads(str(z["meta"]))
    return {"S11": z["S11"], "xs": z["xs"], "ys": z["ys"], "freqs": z["freqs"],
            "params": meta.get("params", {}), "started": meta.get("started"),
            "complete": meta.get("complete"), "duration_s": meta.get("duration_s"),
            "feed": meta.get("feed"), "file": os.path.basename(fname)}


def list_saved():
    if not os.path.isdir(DATA_DIR):
        return []
    return sorted((f for f in os.listdir(DATA_DIR) if f.endswith(".npz")), reverse=True)
