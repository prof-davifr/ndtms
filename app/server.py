"""Servidor do NDT Microwave Scanner.

Uso:  python server.py   -> abre http://localhost:8000 no navegador.
O hardware (real ou simulador) é escolhido na própria interface, em "Conexão".
"""
import argparse
import io
import os
import threading
import time
import traceback
import webbrowser

import numpy as np
import serial.tools.list_ports
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import processing
import scan as scanmod
from grbl import Grbl, GrblError, LimitHit, SimGrbl, find_grbl_port
from vna import SimVna, Vna, VnaError, find_vna_port

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")

# Faixa segura após o referenciamento (WPos, mm). Chaves: +X/+Y em +2, −X em ≈ −28, −Y em ≈ −43.
SAFE = {"X": (-26.0, 0.0), "Y": (-41.0, 0.0)}

app = FastAPI(title="NDT Microwave Scanner")


class Machine:
    def __init__(self):
        self.grbl = None
        self.vna = None
        self.scanner = None
        self.simulated = False
        self.busy = None  # descrição da operação longa em andamento
        self.last_error = None
        self.messages = []

    def msg(self, text):
        self.msg_id = getattr(self, "msg_id", 0) + 1
        self.messages.append({"id": self.msg_id, "t": time.strftime("%H:%M:%S"), "text": text})
        del self.messages[:-100]


M = Machine()


def ok(**kw):
    return {"ok": True, **kw}


def need(grbl=True, vna=False, idle=True):
    if grbl and not M.grbl:
        raise HTTPException(400, "Mesa (GRBL) não conectada")
    if vna and not M.vna:
        raise HTTPException(400, "VNA não conectado")
    if idle and M.scanner and M.scanner.running:
        raise HTTPException(409, "Scan em andamento")
    if idle and M.busy:
        raise HTTPException(409, f"Ocupado: {M.busy}")


def run_busy(label, fn):
    M.busy = label
    try:
        return fn()
    except LimitHit as e:
        M.msg(f"Fim de curso acionado: {e}")
        raise HTTPException(409, f"Fim de curso acionado ({e}). Use 'Destravar' e afaste o eixo.")
    except (GrblError, VnaError, ValueError) as e:
        raise HTTPException(400, str(e))
    finally:
        M.busy = None


# ---------------- conexão ----------------
class ConnectReq(BaseModel):
    grbl_port: str | None = None
    vna_port: str | None = None
    simulate: bool = False


@app.get("/api/ports")
def ports():
    return {"ports": [{"device": p.device, "desc": p.description} for p in serial.tools.list_ports.comports()],
            "grbl": find_grbl_port(), "vna": find_vna_port()}


@app.post("/api/connect")
def connect(r: ConnectReq):
    disconnect()
    try:
        if r.simulate:
            M.grbl = SimGrbl()
            M.grbl.connect()
            M.vna = SimVna(M.grbl.position_at)
            M.vna.connect()
        else:
            M.grbl = Grbl(r.grbl_port or None)
            M.grbl.connect()
            try:
                M.vna = Vna(r.vna_port or None)
                M.vna.connect()
            except Exception as e:
                M.vna = None
                M.msg(f"VNA não conectado: {e}")
    except Exception as e:
        traceback.print_exc()
        disconnect()
        raise HTTPException(400, f"Falha ao conectar: {e}")
    M.simulated = r.simulate
    M.scanner = scanmod.Scanner(M.grbl, M.vna) if M.vna else None
    M.msg(f"Conectado: mesa {M.grbl.port}" + (f", VNA {M.vna.port}" if M.vna else ", sem VNA"))
    return ok()


@app.post("/api/disconnect")
def disconnect():
    if M.scanner and M.scanner.running:
        M.scanner.stop()
        time.sleep(0.5)
    for dev in (M.grbl, M.vna):
        try:
            dev and dev.close()
        except Exception:
            pass
    M.grbl = M.vna = M.scanner = None
    return ok()


@app.get("/api/state")
def state():
    s = {"connected": bool(M.grbl), "simulated": M.simulated, "busy": M.busy,
         "messages": M.messages[-30:], "safe": None}
    if M.grbl:
        rng = M.grbl.safe_range(SAFE)
        s["safe"] = {a: [round(lo, 1), round(hi, 1)] for a, (lo, hi) in rng.items()} if rng else None
        s["grbl"] = M.grbl.info()
        s["grbl"]["port"] = M.grbl.port
    if M.vna:
        s["vna"] = {"port": M.vna.port, "f1": M.vna.f1, "f2": M.vna.f2, "n": M.vna.n,
                    "sweep_time": M.vna.sweep_time}
    sc = M.scanner
    if sc:
        s["scan"] = {"running": sc.running, "progress": sc.progress, "error": sc.error,
                     "has_result": sc.result is not None,
                     "file": sc.result.get("file") if sc.result else None}
    return s


# ---------------- movimento ----------------
class JogReq(BaseModel):
    axis: str
    dist: float
    feed: float = 300


class GotoReq(BaseModel):
    x: float | None = None
    y: float | None = None
    feed: float = 400


class GcodeReq(BaseModel):
    cmd: str


def check_target(x=None, y=None, margin=0.0):
    """Recusa alvos fora da faixa segura (só quando a mesa está referenciada)."""
    rng = M.grbl.safe_range(SAFE)
    if rng is None:
        return
    for ax, v in (("X", x), ("Y", y)):
        if v is None:
            continue
        lo, hi = rng[ax]
        if v - margin < lo - 1e-6 or v + margin > hi + 1e-6:
            extra = f" (inclui {margin} mm de sobrecurso)" if margin else ""
            raise HTTPException(400, f"{ax} = {v:.1f} mm fica fora da faixa segura [{lo:.1f}, {hi:.1f}]{extra}")


@app.post("/api/jog")
def jog(r: JogReq):
    need()
    axis = r.axis.upper()
    if axis not in "XYZ" or len(axis) != 1:
        raise HTTPException(400, "Eixo inválido")
    if axis == "Z" and abs(r.dist) > 10:
        raise HTTPException(400, "Jog do Z limitado a 10 mm por vez")
    if M.grbl.limits.get(axis):
        # com a chave já pressionada o hard limit não dispara de novo: o eixo poderia forçar o batente
        raise HTTPException(409, f"Chave de {axis} pressionada: use 'Afastar da chave' (Avançado)")
    if axis in "XY":
        target = M.grbl.wpos["XY".index(axis)] + r.dist
        check_target(**{axis.lower(): target})
    return run_busy(f"jog {axis}", lambda: (M.grbl.move_rel(axis, r.dist, min(r.feed, 480)), ok())[1])


@app.post("/api/goto")
def goto(r: GotoReq):
    need()
    if any(M.grbl.limits.get(a) for a in "XY"):
        raise HTTPException(409, "Há uma chave de fim de curso pressionada: afaste o eixo antes")
    check_target(r.x, r.y)
    return run_busy("movendo", lambda: (M.grbl.move_to(r.x, r.y, feed=min(r.feed, 480)), ok())[1])


@app.post("/api/stop")
def stop():
    """Parada imediata: interrompe o scan, segura o movimento e reseta o GRBL."""
    if M.scanner and M.scanner.running:
        M.scanner.stop()
    if M.grbl:
        M.grbl.hold()
        time.sleep(0.3)
        M.grbl.reset()
    M.msg("PARADA acionada")
    return ok()


@app.post("/api/unlock")
def unlock():
    need(idle=False)
    try:
        if M.grbl.alarm:
            M.grbl.reset()
        M.grbl.unlock()
    except GrblError as e:
        raise HTTPException(400, str(e))
    return ok()


@app.post("/api/pulloff")
def pulloff(r: JogReq):
    """Afasta um eixo que está em cima de uma chave."""
    need()
    def fn():
        if M.grbl.alarm:
            M.grbl.reset()
        M.grbl.pull_off(r.axis.upper(), r.dist)
        return ok()
    return run_busy("afastando da chave", fn)


@app.post("/api/reference")
def reference():
    need()
    def fn():
        M.msg("Referenciando X e Y (procurando as chaves +X e +Y)…")
        M.grbl.reference("XY")
        M.msg("Referência XY concluída: (0, 0) está a 2 mm das chaves +X e +Y")
        return ok()
    return run_busy("referenciando XY", fn)


@app.post("/api/origin")
def origin():
    need()
    M.grbl.set_origin("XY")
    time.sleep(0.15)  # espera um status com a nova WPos
    M.msg("Origem XY definida na posição atual"
          + (" (a referência e a faixa segura continuam valendo)" if M.grbl.safe_range(SAFE)
             else " (mesa não referenciada: área não será validada)"))
    return ok()


@app.post("/api/gcode")
def gcode(r: GcodeReq):
    need()
    cmd = r.cmd.strip()
    if cmd.upper() in ("$H",):
        raise HTTPException(400, "$H desativado: o firmware atual faria homing do Z, que não tem chave")
    return run_busy("G-code", lambda: ok(reply=M.grbl.send(cmd)))


# ---------------- VNA ----------------
class VnaCfg(BaseModel):
    f1: float
    f2: float
    n: int


@app.post("/api/vna/config")
def vna_config(r: VnaCfg):
    need(grbl=False, vna=True)
    return run_busy("configurando VNA", lambda: (M.vna.configure(r.f1, r.f2, r.n), ok())[1])


@app.get("/api/vna/sweep")
def vna_sweep():
    need(grbl=False, vna=True)
    def fn():
        _, _, s, _ = M.vna.sweep()
        return {"freqs": M.vna.freqs.tolist(), "re": s.real.tolist(), "im": s.imag.tolist()}
    return run_busy("medindo", fn)


# ---------------- scan ----------------
class ScanReq(BaseModel):
    mode: str = "continuous"
    x0: float
    x1: float
    y0: float
    y1: float
    step: float = 1.0
    f1: float = 3e9
    f2: float = 4e9
    npts: int = 101
    feed: float = 0
    name: str = "scan"


@app.post("/api/scan/start")
def scan_start(r: ScanReq):
    need(vna=True)
    if not M.scanner:
        raise HTTPException(400, "VNA não conectado")
    if M.grbl.alarm or M.grbl.state == "Alarm":
        raise HTTPException(409, "Mesa em alarme: use 'Destravar' (ou 'Referenciar XY') antes")
    if any(M.grbl.limits.get(a) for a in "XY"):
        raise HTTPException(409, "Há uma chave de fim de curso pressionada: afaste o eixo antes")
    p = scanmod.ScanParams(**r.model_dump())
    if M.grbl.safe_range(SAFE):
        margin = p.overscan if p.mode == "continuous" else 0
        for v in (p.x0, p.x1):
            check_target(x=v)
        for v in (p.y0, p.y1):
            check_target(y=v, margin=margin)
    else:
        M.msg("Aviso: mesa não referenciada, área não validada (só a vigia dos fins de curso protege)")
    M.scanner.start(p)
    M.msg(f"Scan iniciado ({p.mode})")
    return ok()


@app.post("/api/scan/stop")
def scan_stop():
    if M.scanner:
        M.scanner.stop()
    return ok()


def current():
    if M.scanner and M.scanner.result is not None:
        return M.scanner.result
    if M.loaded is not None:
        return M.loaded
    raise HTTPException(404, "Nenhum scan disponível")


M.loaded = None


def clean(a):
    a = np.asarray(a, dtype=float)
    return [[None if not np.isfinite(v) else round(float(v), 5) for v in row] for row in a] if a.ndim == 2 \
        else [None if not np.isfinite(v) else round(float(v), 5) for v in a]


@app.get("/api/scan/meta")
def scan_meta():
    r = current()
    return {"xs": r["xs"].tolist(), "ys": r["ys"].tolist(), "freqs": r["freqs"].tolist(),
            "params": r["params"], "file": r.get("file"), "complete": r.get("complete"),
            "duration_s": r.get("duration_s"), "feed": r.get("feed"), "started": r.get("started")}


@app.get("/api/scan/map")
def scan_map(fidx: int = -1, kind: str = "mag", bg: bool = False, norm: bool = False):
    r = current()
    return {"z": clean(processing.cscan(r["S11"], fidx, kind, bg, norm)),
            "xs": r["xs"].tolist(), "ys": r["ys"].tolist()}


@app.get("/api/scan/ascan")
def scan_ascan(i: int, j: int, kind: str = "mag", bg: bool = False):
    r = current()
    return {"freqs": r["freqs"].tolist(), "v": clean(processing.ascan(r["S11"], i, j, kind, bg))}


@app.get("/api/scan/bscan")
def scan_bscan(axis: str, index: int, kind: str = "mag", bg: bool = False):
    r = current()
    pos = r["xs"] if axis == "x" else r["ys"]
    return {"pos": pos.tolist(), "freqs": r["freqs"].tolist(),
            "z": clean(processing.bscan(r["S11"], axis, index, kind, bg))}  # linhas = posição


@app.get("/api/scans")
def scans():
    return {"files": scanmod.list_saved()}


class LoadReq(BaseModel):
    file: str


@app.post("/api/scans/load")
def scans_load(r: LoadReq):
    try:
        M.loaded = scanmod.load(r.file)
    except Exception as e:
        raise HTTPException(400, f"Falha ao abrir: {e}")
    if M.scanner and not M.scanner.running:
        M.scanner.result = None
    return ok()


@app.get("/api/scan/export.csv")
def export_csv(fidx: int = -1, kind: str = "mag", bg: bool = False):
    r = current()
    z = processing.cscan(r["S11"], fidx, kind, bg)
    buf = io.StringIO()
    f = "todas" if fidx < 0 else f"{r['freqs'][fidx] / 1e9:.4f} GHz"
    buf.write(f"# C-scan {kind}, frequencia {f}, fundo subtraido={bg}\n")
    buf.write("y\\x," + ",".join(f"{x:.3f}" for x in r["xs"]) + "\n")
    for y, row in zip(r["ys"], z):
        buf.write(f"{y:.3f}," + ",".join("" if not np.isfinite(v) else f"{v:.6g}" for v in row) + "\n")
    name = (r.get("file") or "scan").replace(".npz", "")
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="{name}_{kind}.csv"'})


@app.get("/api/scan/export.npz")
def export_npz():
    r = current()
    if not r.get("file"):
        raise HTTPException(400, "Scan ainda não salvo")
    return FileResponse(os.path.join(scanmod.DATA_DIR, r["file"]), filename=r["file"])


# ---------------- frontend ----------------
@app.get("/")
def index():
    return FileResponse(os.path.join(STATIC, "index.html"))


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/vendor/plotly.min.js")
def plotly_js():
    import plotly
    return FileResponse(os.path.join(os.path.dirname(plotly.__file__), "package_data", "plotly.min.js"),
                        media_type="application/javascript")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    if not a.no_browser:
        threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{a.port}")).start()
    uvicorn.run(app, host=a.host, port=a.port, log_level="warning")
