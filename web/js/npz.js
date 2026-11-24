// Leitura e gravação de arquivos .npz (zip de arquivos .npy), compatíveis com np.load e
// np.savez_compressed. Tipos tratados: <f8, <f4, <c16, <c8, <i8, <i4, |b1 e <U (texto).
//
// Um array é { dtype, shape, data }: data é Float64Array para números reais e inteiros,
// { re, im } para complexos e string para <U de dimensão 0.

// ---------------- CRC-32 ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function pipe(bytes, stream) {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

const deflate = (b) => pipe(b, new CompressionStream("deflate-raw"));
const inflate = (b) => pipe(b, new DecompressionStream("deflate-raw"));

// ---------------- .npy ----------------
const SIZES = { f8: 8, f4: 4, c16: 16, c8: 8, i8: 8, i4: 4, b1: 1 };

function npyHeader(descr, shape) {
  const shp = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  let h = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shp}, }`;
  const total = 10 + h.length + 1;
  h += " ".repeat((64 - (total % 64)) % 64) + "\n";
  const out = new Uint8Array(10 + h.length);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0], 0); // \x93NUMPY v1.0
  new DataView(out.buffer).setUint16(8, h.length, true);
  for (let i = 0; i < h.length; i++) out[10 + i] = h.charCodeAt(i);
  return out;
}

/** Serializa um array como .npy. */
export function toNpy({ dtype, shape, data }) {
  const count = shape.reduce((a, b) => a * b, 1);
  let body;
  if (dtype.startsWith("<U")) {
    const chars = [...data];
    const width = Math.max(1, chars.length);
    body = new Uint8Array(width * 4);
    const v = new DataView(body.buffer);
    chars.forEach((ch, i) => v.setUint32(i * 4, ch.codePointAt(0), true));
    return concat([npyHeader(`<U${width}`, shape), body]);
  }
  const code = dtype.replace(/^[<|]/, "");
  body = new Uint8Array(count * SIZES[code]);
  const v = new DataView(body.buffer);
  for (let i = 0; i < count; i++) {
    if (code === "f8") v.setFloat64(i * 8, data[i], true);
    else if (code === "c16") {
      v.setFloat64(i * 16, data.re[i], true);
      v.setFloat64(i * 16 + 8, data.im[i], true);
    } else if (code === "i8") v.setBigInt64(i * 8, BigInt(Math.trunc(data[i])), true);
    else throw new Error(`Tipo não suportado na gravação: ${dtype}`);
  }
  return concat([npyHeader(dtype, shape), body]);
}

/** Lê um .npy. */
export function fromNpy(bytes) {
  if (bytes[0] !== 0x93 || String.fromCharCode(...bytes.subarray(1, 6)) !== "NUMPY") throw new Error("Arquivo .npy inválido");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const major = bytes[6];
  const hlen = major === 1 ? v.getUint16(8, true) : v.getUint32(8, true);
  const hstart = major === 1 ? 10 : 12;
  const header = new TextDecoder().decode(bytes.subarray(hstart, hstart + hlen));
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
  const fortran = /'fortran_order':\s*True/.test(header);
  const shapeText = /'shape':\s*\(([^)]*)\)/.exec(header)?.[1] ?? "";
  const shape = shapeText.split(",").map((s) => s.trim()).filter(Boolean).map(Number);
  if (!descr) throw new Error("Cabeçalho .npy inválido");
  if (fortran && shape.length > 1) throw new Error("Arrays em ordem Fortran não são suportados");
  if (descr[0] === ">") throw new Error("Arrays big-endian não são suportados");
  const off = hstart + hlen;
  const count = shape.reduce((a, b) => a * b, 1);
  const b = new DataView(bytes.buffer, bytes.byteOffset + off, bytes.byteLength - off);
  const code = descr.replace(/^[<|=]/, "");
  if (code.startsWith("U")) {
    const width = Number(code.slice(1));
    const read = (i) => {
      let s = "";
      for (let c = 0; c < width; c++) {
        const cp = b.getUint32((i * width + c) * 4, true);
        if (cp === 0) break;
        s += String.fromCodePoint(cp);
      }
      return s;
    };
    return { dtype: descr, shape, data: shape.length === 0 ? read(0) : Array.from({ length: count }, (_, i) => read(i)) };
  }
  if (code === "c16" || code === "c8") {
    const w = code === "c16" ? 8 : 4;
    const re = new Float64Array(count);
    const im = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      re[i] = w === 8 ? b.getFloat64(i * 16, true) : b.getFloat32(i * 8, true);
      im[i] = w === 8 ? b.getFloat64(i * 16 + 8, true) : b.getFloat32(i * 8 + 4, true);
    }
    return { dtype: descr, shape, data: { re, im } };
  }
  const data = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    if (code === "f8") data[i] = b.getFloat64(i * 8, true);
    else if (code === "f4") data[i] = b.getFloat32(i * 4, true);
    else if (code === "i8") data[i] = Number(b.getBigInt64(i * 8, true));
    else if (code === "i4") data[i] = b.getInt32(i * 4, true);
    else if (code === "b1") data[i] = b.getUint8(i);
    else throw new Error(`Tipo não suportado: ${descr}`);
  }
  return { dtype: descr, shape, data };
}

// ---------------- zip ----------------
function concat(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

/** Monta um .npz comprimido a partir de { nome: array }. */
export async function writeNpz(arrays) {
  const [time, date] = dosTime(new Date());
  const local = [];
  const central = [];
  let offset = 0;
  for (const [key, arr] of Object.entries(arrays)) {
    const name = new TextEncoder().encode(`${key}.npy`);
    const raw = toNpy(arr);
    const comp = await deflate(raw);
    const crc = crc32(raw);
    const lh = new Uint8Array(30 + name.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true); // deflate
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, comp.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, comp.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    local.push(lh, comp);
    central.push(ch);
    offset += lh.length + comp.length;
  }
  const cd = concat(central);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  return concat([...local, cd, end]);
}

/** Lê um .npz e devolve { nome: array }. Aceita os arquivos do np.savez e do np.savez_compressed. */
export async function readNpz(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Arquivo .npz inválido (não é um zip)");
  const entries = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = {};
  for (let e = 0; e < entries; e++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("Diretório do zip inválido");
    const method = v.getUint16(p + 10, true);
    let csize = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true);
    const xlen = v.getUint16(p + 30, true);
    const clen = v.getUint16(p + 32, true);
    let lho = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
    if (csize === 0xffffffff || lho === 0xffffffff) {
      // campos zip64 no extra (0x0001): tamanho real, tamanho comprimido, deslocamento
      let x = p + 46 + nlen;
      const xend = x + xlen;
      while (x < xend) {
        const id = v.getUint16(x, true);
        const sz = v.getUint16(x + 2, true);
        if (id === 1) {
          let q = x + 4;
          if (v.getUint32(p + 24, true) === 0xffffffff) q += 8;
          if (csize === 0xffffffff) {
            csize = Number(v.getBigUint64(q, true));
            q += 8;
          }
          if (lho === 0xffffffff) lho = Number(v.getBigUint64(q, true));
        }
        x += 4 + sz;
      }
    }
    const start = lho + 30 + v.getUint16(lho + 26, true) + v.getUint16(lho + 28, true);
    const data = bytes.subarray(start, start + csize);
    let raw;
    if (method === 0) raw = data;
    else if (method === 8) raw = await inflate(data);
    else throw new Error(`Compressão não suportada no zip (método ${method})`);
    out[name.replace(/\.npy$/, "")] = fromNpy(raw);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}
