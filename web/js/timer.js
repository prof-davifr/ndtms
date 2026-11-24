// Relógio do app. Os timers rodam num Web Worker porque o Chrome freia os timers da
// página quando a aba fica em segundo plano (até 1 disparo por segundo), e o scan e a
// consulta de status da mesa precisam de 20–50 ms. Fora do navegador (testes no Node),
// usa o setTimeout comum.
let worker = null;
let seq = 0;
const pending = new Map();

if (typeof Worker !== "undefined" && typeof Blob !== "undefined" && typeof URL?.createObjectURL === "function") {
  try {
    const src = "onmessage = (e) => { const [id, ms] = e.data; setTimeout(() => postMessage(id), ms); };";
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    worker.onmessage = (e) => {
      const resolve = pending.get(e.data);
      if (resolve) {
        pending.delete(e.data);
        resolve();
      }
    };
  } catch {
    worker = null;
  }
}

export function sleep(ms) {
  if (!worker) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    worker.postMessage([id, ms]);
  });
}

/** Tempo em segundos, monotônico (equivale ao time.perf_counter do Python). */
export const now = () => performance.now() / 1000;
