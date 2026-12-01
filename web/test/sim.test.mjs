// Testes com a mesa e o VNA simulados, e compatibilidade dos .npz com o numpy.
// Uso:  node --test web/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Machine } from "../js/machine.js";
import { cscan, ascan, bscan, background } from "../js/processing.js";
import { fromNpz, toNpz, cscanCsv } from "../js/scan.js";

function hasNumpy() {
  try {
    execFileSync("python3", ["-I", "-c", "import numpy"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function connected() {
  const m = new Machine({ onMessage: () => {}, requireReference: false }); // os testes rápidos rodam sem referenciar
  await m.connect({ simulate: true });
  await m.unlock();
  return m;
}

test("scan contínuo sem referência acha o cilindro em X = -12", async () => {
  const m = await connected();
  try {
    await m.scanStart({ mode: "continuous", x0: -8, x1: -16, y0: -2, y1: -8, step: 2, npts: 21, name: "teste" });
    const r = m.current();
    assert.equal(m.scanner.error, null);
    assert.equal(r.complete, true);
    assert.deepEqual(r.S11.shape, [5, 4, 21]);
    const z = cscan(r.S11, -1, "mag", true);
    // linhas = Y, colunas = X; o pico do fundo subtraído fica na coluna de X = -12 (índice 2)
    const colMean = [0, 1, 2, 3, 4].map((i) => z.reduce((a, row) => a + row[i], 0) / z.length);
    assert.equal(colMean.indexOf(Math.max(...colMean)), 2);
    assert.ok(r.raw_s.length > 0 && r.raw_line.length === r.raw_s.length);
  } finally {
    await m.disconnect();
  }
});

test("scan passo a passo preenche todos os pontos", async () => {
  const m = await connected();
  try {
    await m.scanStart({ mode: "step", x0: -10, x1: -12, y0: -2, y1: -4, step: 1, npts: 11 });
    const r = m.current();
    assert.equal(m.scanner.error, null);
    assert.ok(r.S11.re.every(Number.isFinite));
    assert.equal(ascan(r.S11, 0, 0).length, 11);
    assert.equal(bscan(r.S11, "y", 1).length, 3);
    assert.equal(background(r.S11).re.length, 11);
  } finally {
    await m.disconnect();
  }
});

/** Espera `cond()` ficar verdadeira (laço curto, com tempo limite). */
async function until(cond, ms = 20000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("tempo esgotado");
    await new Promise((r) => setTimeout(r, 20));
  }
}

for (const mode of ["continuous", "step"]) {
  test(`tubulação (${mode}): X parado, espera o giro entre as linhas`, { timeout: 60000 }, async () => {
    const m = await connected();
    try {
      await m.goto(-12, -2);
      const task = m.scanStart({ mode, specimen: "tube", tube_n: 3, tube_step: 2, y0: -2, y1: -6, step: 1, npts: 11 });
      for (let k = 1; k < 3; k++) {
        await until(() => m.scanner.waiting);
        assert.equal(m.scanner.waiting.index, k);
        assert.equal(m.state().scan.waiting.total, 3);
        assert.ok(Math.abs(m.grbl.wpos[0] + 12) < 0.01, `X da mesa mudou: ${m.grbl.wpos[0]}`);
        m.scanContinue();
      }
      await task;
      const r = m.current();
      assert.equal(m.scanner.error, null);
      assert.equal(r.complete, true);
      assert.deepEqual(r.S11.shape, [3, 5, 11]);
      assert.deepEqual(Array.from(r.xs), [0, 2, 4]);
      assert.equal(r.params.specimen, "tube");
      assert.equal(r.params.tube_x, -12);
      assert.ok(r.S11.re.every(Number.isFinite));
      assert.ok(Math.abs(m.grbl.wpos[0] + 12) < 0.01);
      if (mode === "continuous") assert.deepEqual(new Set(r.raw_line), new Set([0, 1, 2]));
    } finally {
      await m.disconnect();
    }
  });
}

test("tubulação: parar durante a espera encerra o scan incompleto", { timeout: 60000 }, async () => {
  const m = await connected();
  try {
    assert.throws(() => m.scanContinue(), /não está esperando/);
    const task = m.scanStart({ specimen: "tube", tube_n: 4, tube_step: 3, y0: -2, y1: -4, step: 1, npts: 7 });
    await until(() => m.scanner.waiting);
    m.scanStop();
    await task;
    assert.equal(m.scanner.error, null);
    assert.equal(m.current().complete, false);
    assert.equal(m.scanner.waiting, null);
    assert.throws(() => m.scanStart({ specimen: "tube", tube_n: 2.5 }), /inteiro/);
    assert.throws(() => m.scanStart({ specimen: "tube", tube_step: 0 }), /positivo/);
  } finally {
    await m.disconnect();
  }
});

test("referência, faixa segura e recusa de alvos fora dela", { timeout: 120000 }, async () => {
  const m = await connected();
  try {
    m.requireReference = true; // o padrão do app
    assert.throws(() => m.scanStart({ x0: -2, x1: -4, y0: -3, y1: -5 }), /não referenciada/);
    await m.reference();
    const g = m.grbl.info();
    assert.equal(g.referenced.X && g.referenced.Y, true);
    assert.deepEqual(m.safeRange(), { X: [-26, 0], Y: [-41, 0] });
    await assert.rejects(m.goto(1, null), /fora da faixa segura/);
    await assert.rejects(m.jog("Y", -45), /fora da faixa segura/);
    assert.throws(() => m.scanStart({ x0: -2, x1: -4, y0: -1, y1: -5 }), /sobrecurso/);
    await m.goto(-5, -5);
    await m.origin();
    assert.deepEqual(m.safeRange(), { X: [-21, 5], Y: [-36, 5] });
    await m.goto(4, 4);
    await assert.rejects(m.gcode("$H"), /desativado/);
  } finally {
    await m.disconnect();
  }
});

test("fim de curso durante o movimento gera alarme e perde a referência", { timeout: 60000 }, async () => {
  const m = await connected();
  try {
    await assert.rejects(m.jog("X", 15, 480), /Fim de curso/);
    assert.ok(m.grbl.alarm);
    await assert.rejects(m.jog("X", -1), /./);
    await m.unlock();
    await m.jog("X", -1);
  } finally {
    await m.disconnect();
  }
});

test("npz: ida e volta, e leitura pelo numpy", { skip: !hasNumpy() && "numpy ausente" }, async () => {
  const m = await connected();
  const dir = mkdtempSync(join(tmpdir(), "ndtms-test-"));
  try {
    await m.scanStart({ mode: "continuous", x0: -11, x1: -13, y0: -2, y1: -5, step: 1, npts: 7, name: "ensaio ção" });
    const r = m.current();
    const bytes = await toNpz(r);
    const back = await fromNpz(bytes, "x.npz");
    assert.deepEqual(back.S11.shape, r.S11.shape);
    assert.deepEqual(Array.from(back.S11.im), Array.from(r.S11.im));
    assert.equal(back.params.name, "ensaio ção");
    assert.equal(back.raw_s.length, r.raw_s.length);

    const path = join(dir, "a.npz");
    writeFileSync(path, bytes);
    const out = execFileSync("python3", ["-I", "-c", `
import json, sys, numpy as np
d = np.load(sys.argv[1], allow_pickle=False)
meta = json.loads(str(d["meta"]))
print(json.dumps({"shape": list(d["S11"].shape), "dtype": str(d["S11"].dtype), "name": meta["params"]["name"],
  "s": [float(d["S11"][1, 2, 3].real), float(d["S11"][1, 2, 3].imag)], "raw": list(d["raw_s"].shape),
  "line": str(d["raw_line"].dtype), "nan": int(np.isnan(d["S11"]).sum())}))
# grava um arquivo como o app em Python faz, para o teste de leitura
np.savez_compressed(sys.argv[2], S11=d["S11"], xs=d["xs"], ys=d["ys"], freqs=d["freqs"], meta=json.dumps(meta),
                    raw_y=d["raw_y"], raw_s=d["raw_s"], raw_line=d["raw_line"])
`, path, join(dir, "b.npz")]).toString();
    const py = JSON.parse(out);
    assert.deepEqual(py.shape, [...r.S11.shape]);
    assert.equal(py.dtype, "complex128");
    assert.equal(py.name, "ensaio ção");
    const o = (1 * r.S11.shape[1] + 2) * r.S11.shape[2] + 3;
    assert.deepEqual(py.s, [r.S11.re[o], r.S11.im[o]]);
    assert.equal(py.line, "int64");
    assert.equal(py.nan, Array.from(r.S11.re).filter(Number.isNaN).length);

    const fromPy = await fromNpz(readFileSync(join(dir, "b.npz")), "b.npz");
    assert.deepEqual(Array.from(fromPy.S11.re), Array.from(r.S11.re));
    assert.deepEqual(Array.from(fromPy.xs), Array.from(r.xs));
    assert.equal(fromPy.raw_line.length, r.raw_line.length);

    const csv = cscanCsv(r, cscan(r.S11, 3, "db"), 3, "db", false);
    assert.equal(csv.split("\n").length, r.ys.length + 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await m.disconnect();
  }
});
