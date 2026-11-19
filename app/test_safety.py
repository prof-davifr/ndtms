"""Teste das proteções de área (faixa segura) pela API.

Uso:  python test_safety.py sim | real
Referencia XY, muda a origem e confere que jog, 'ir para' e scan fora da faixa são recusados."""
import json
import sys
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8000"


def call(path, body=None, expect_error=False):
    req = urllib.request.Request(BASE + path, method="POST" if body is not None else "GET",
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            res = json.loads(r.read())
        if expect_error:
            raise SystemExit(f"FALHOU: {path} {body} deveria ter sido recusado")
        return res
    except urllib.error.HTTPError as e:
        detail = json.loads(e.read()).get("detail")
        if not expect_error:
            raise SystemExit(f"FALHOU {path}: {e.code} {detail}")
        print(f"  recusado como esperado: {detail}")
        return None


sim = (sys.argv[1] if len(sys.argv) > 1 else "sim") == "sim"
call("/api/connect", {"simulate": sim})
call("/api/reference", {})
st = call("/api/state")
print("após referenciar:", st["grbl"]["wpos"], "faixa", st["safe"])
assert st["safe"]["X"] == [-26.0, 0.0] and st["safe"]["Y"] == [-41.0, 0.0], st["safe"]

call("/api/goto", {"x": -13, "y": -20})
call("/api/origin", {})
time.sleep(0.2)
st = call("/api/state")
print("origem em (-13,-20):", st["grbl"]["wpos"], "faixa", st["safe"])
assert abs(st["safe"]["X"][0] + 13) < 0.2 and abs(st["safe"]["Y"][1] - 20) < 0.2, st["safe"]

print("jog +Y 25 mm (passaria da chave +Y):")
call("/api/jog", {"axis": "Y", "dist": 25}, expect_error=True)
print("ir para X=+14:")
call("/api/goto", {"x": 14, "y": 0}, expect_error=True)
print("scan com Y até +19.5 (sobrecurso passa de +20):")
call("/api/scan/start", {"mode": "continuous", "x0": 0, "x1": 5, "y0": 0, "y1": 19.5, "step": 1, "npts": 11},
     expect_error=True)
print("jog +Y 5 mm (dentro da faixa):")
call("/api/jog", {"axis": "Y", "dist": 5})
print("OK:", call("/api/state")["grbl"]["wpos"])
