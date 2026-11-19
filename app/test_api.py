"""Teste de ponta a ponta pela API HTTP.

Uso:  python test_api.py sim     (simulador)
      python test_api.py real    (máquina: referencia XY e faz um scan pequeno)
Requer o servidor rodando (python server.py --no-browser)."""
import json
import sys
import time
import urllib.request

BASE = "http://127.0.0.1:8000"


def call(path, body=None):
    req = urllib.request.Request(BASE + path, method="POST" if body is not None else "GET",
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"FALHOU {path}: {e.code} {e.read().decode()}")


def wait_scan():
    while True:
        s = call("/api/state")["scan"]
        p = s["progress"]
        print(f"  {p['done']}/{p['total']} eta={p['eta']} {p['msg']}", end="\r")
        if not s["running"]:
            print()
            if s["error"]:
                raise SystemExit("ERRO NO SCAN: " + s["error"])
            return s
        time.sleep(1)


mode = sys.argv[1] if len(sys.argv) > 1 else "sim"
area = json.load(open(sys.argv[2], encoding="utf-8")) if len(sys.argv) > 2 else {}  # arquivo JSON opcional
call("/api/connect", {"simulate": mode == "sim"})
st = call("/api/state")
print("conectado:", st["grbl"]["port"], st.get("vna", {}).get("port"), "estado", st["grbl"]["state"])
time.sleep(0.5)
for ax, pressed in call("/api/state")["grbl"]["limits"].items():
    if pressed and ax in "XY":  # neste teste o eixo só pode ter parado na chave + (referência anterior)
        print(f"chave {ax} pressionada: afastando −3 mm")
        call("/api/pulloff", {"axis": ax, "dist": -3})
t = time.time()
call("/api/reference", {})
st = call("/api/state")
print(f"referenciado em {time.time() - t:.1f}s:", st["grbl"]["wpos"], st["grbl"]["referenced"])

for scan_mode in area.get("modes", ["continuous", "step"]):
    p = {"mode": scan_mode, "x0": -6, "x1": -20, "y0": -10, "y1": -30, "step": 2, "npts": 51,
         "f1": 3e9, "f2": 4e9, "name": f"teste_{mode}_{scan_mode}"}
    p.update({k: v for k, v in area.items() if k != "modes"})
    t = time.time()
    call("/api/scan/start", p)
    s = wait_scan()
    m = call("/api/scan/meta")
    mp = call("/api/scan/map?fidx=-1&kind=mag&bg=true")
    z = [v for row in mp["z"] for v in row if v is not None]
    nn = sum(v is None for row in mp["z"] for v in row)
    print(f"{scan_mode}: {time.time() - t:.1f}s, arquivo {s['file']}, grade {len(m['xs'])}x{len(m['ys'])}, "
          f"NaN={nn}, mapa min={min(z):.4f} max={max(z):.4f}")
    # coluna (X) com maior contraste
    cols = [sum(v for v in col if v is not None) / max(1, sum(v is not None for v in col)) for col in zip(*mp["z"])]
    print("  média por X:", " ".join(f"{x:.0f}:{c:.3f}" for x, c in zip(m["xs"], cols)))
print("estado final:", call("/api/state")["grbl"])
