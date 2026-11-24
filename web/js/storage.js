// Pasta de dados dos scans. Com a File System Access API (Chrome e Edge), o usuário escolhe
// uma vez a pasta ndtms\dados e os scans são gravados e listados nela; o navegador guarda a
// escolha (IndexedDB), mas pede de novo a permissão a cada sessão. Sem a API, ou sem pasta,
// cada scan vira um download.

const DB = "ndtms";
const STORE = "kv";
const KEY = "pasta-dados";

export const hasFsAccess = typeof window !== "undefined" && "showDirectoryPicker" in window;

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}

export class DataFolder {
  constructor() {
    this.dir = null; // FileSystemDirectoryHandle
    this.granted = false;
  }

  get name() {
    return this.dir?.name ?? null;
  }

  /** Recupera a pasta escolhida antes (sem pedir permissão: isso exige um clique). */
  async restore() {
    if (!hasFsAccess) return;
    try {
      this.dir = (await idb("readonly", (s) => s.get(KEY))) ?? null;
      if (this.dir) this.granted = (await this.dir.queryPermission({ mode: "readwrite" })) === "granted";
    } catch {
      this.dir = null;
    }
  }

  /** Pede de novo a permissão da pasta salva. Precisa ser chamado num clique. */
  async authorize() {
    if (!this.dir) return this.choose();
    this.granted = (await this.dir.requestPermission({ mode: "readwrite" })) === "granted";
    return this.granted;
  }

  /** Abre o seletor de pasta. Precisa ser chamado num clique. */
  async choose() {
    this.dir = await window.showDirectoryPicker({ id: "ndtms-dados", mode: "readwrite" });
    this.granted = true;
    await idb("readwrite", (s) => s.put(this.dir, KEY));
    return true;
  }

  get ready() {
    return Boolean(this.dir && this.granted);
  }

  /** Grava o arquivo na pasta, ou faz o download se não houver pasta autorizada. */
  async save(name, bytes) {
    if (!this.ready) {
      download(name, bytes, "application/octet-stream");
      return name;
    }
    const fh = await this.dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
    return name;
  }

  /** Arquivos .npz da pasta, do mais novo para o mais antigo (pelo nome). */
  async list() {
    if (!this.ready) return [];
    const out = [];
    for await (const [name, h] of this.dir.entries()) if (h.kind === "file" && name.endsWith(".npz")) out.push(name);
    return out.sort().reverse();
  }

  async read(name) {
    const f = await (await this.dir.getFileHandle(name)).getFile();
    return new Uint8Array(await f.arrayBuffer());
  }
}

export function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
