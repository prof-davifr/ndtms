// Acesso às portas seriais pela Web Serial API (Chrome e Edge no computador).
import { now, sleep } from "./timer.js";

export const hasSerial = typeof navigator !== "undefined" && "serial" in navigator;

const hex = (v) => v.toString(16).padStart(4, "0");

export function portLabel(port) {
  const info = port.getInfo ? port.getInfo() : {};
  return info.usbVendorId != null ? `USB ${hex(info.usbVendorId)}:${hex(info.usbProductId)}` : "porta serial";
}

export function portVid(port) {
  return port.getInfo ? port.getInfo().usbVendorId : undefined;
}

/** Porta aberta com um leitor contínuo. Os dados chegam em `onData(Uint8Array)`. */
export class SerialLink {
  constructor(port) {
    this.port = port;
    this.reader = null;
    this.writer = null;
    this.isOpen = false;
    this.onData = null;
    this.onError = null;
  }

  async open(baudRate) {
    await this.port.open({ baudRate, bufferSize: 65536 });
    this.writer = this.port.writable.getWriter();
    this.isOpen = true;
    this._loop();
  }

  async _loop() {
    // Erros como overrun deixam a porta utilizável: o laço pega um leitor novo.
    // Se o cabo sai, `readable` fica null e o laço termina.
    while (this.isOpen && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value && this.onData) this.onData(value);
        }
      } catch (e) {
        if (this.isOpen && this.onError) this.onError(e);
      } finally {
        this.reader.releaseLock();
      }
    }
    if (this.isOpen && this.onError) this.onError(new Error("porta fechada"));
  }

  write(data) {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    return this.writer.write(bytes);
  }

  setDTR(value) {
    return this.port.setSignals({ dataTerminalReady: value });
  }

  async close() {
    this.isOpen = false;
    try {
      await this.reader?.cancel();
    } catch {}
    try {
      this.writer?.releaseLock();
    } catch {}
    try {
      await this.port.close();
    } catch {}
  }
}

/** Buffer de bytes com leitura de tamanho exato e tempo limite (como serial.read(n)). */
export class ByteBuffer {
  constructor() {
    this.chunks = [];
    this.length = 0;
    this.wake = null;
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.length += chunk.length;
    if (this.wake) this.wake();
  }

  clear() {
    this.chunks = [];
    this.length = 0;
  }

  take(n) {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - o);
      out.set(c.subarray(0, k), o);
      o += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.length -= n;
    return out;
  }

  /** Lê n bytes; depois de `ms` milissegundos devolve o que tiver chegado. */
  async read(n, ms) {
    const end = now() + ms / 1000;
    while (this.length < n) {
      const left = end - now();
      if (left <= 0) break;
      await new Promise((resolve) => {
        this.wake = resolve;
        sleep(Math.min(left * 1000, 200)).then(resolve);
      });
      this.wake = null;
    }
    return this.take(Math.min(n, this.length));
  }
}
