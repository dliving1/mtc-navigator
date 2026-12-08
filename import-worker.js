/* Writes one document into OPFS (/docs/<encoded path>) from a Blob, streaming in chunks so
   even the 205 MB handbook never sits in memory. Zip entries are verified against their CRC-32;
   deflated entries are inflated on the fly. The old copy is only replaced once the new one checks out. */
'use strict';

const TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(crc, buf) { for (let i = 0; i < buf.length; i++) crc = TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8); return crc; }

async function docsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('docs', { create: true });
}

self.onmessage = async ev => {
  const { id, path, blob, method, crc, size } = ev.data;
  const name = encodeURIComponent(path), tmp = name + '.part';
  let handle;
  try {
    const dir = await docsDir();
    const fh = await dir.getFileHandle(tmp, { create: true });
    handle = await fh.createSyncAccessHandle();
    handle.truncate(0);
    let stream = blob.stream();
    if (method === 8) stream = stream.pipeThrough(new DecompressionStream('deflate-raw'));
    else if (method !== 0) throw new Error('Unsupported zip compression method ' + method);
    const reader = stream.getReader();
    let pos = 0, c = 0xFFFFFFFF, lastReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (crc != null) c = crc32(c, value);
      handle.write(value, { at: pos });
      pos += value.byteLength;
      if (pos - lastReport > 4 * 1048576) { lastReport = pos; self.postMessage({ id, type: 'progress', written: pos }); }
    }
    handle.flush(); handle.close(); handle = null;
    if (size != null && pos !== size) throw new Error(`size mismatch for ${path} (${pos} ≠ ${size})`);
    if (crc != null && ((c ^ 0xFFFFFFFF) >>> 0) !== (crc >>> 0)) throw new Error(`checksum mismatch for ${path} – the zip may be damaged`);
    // Swap the verified copy into place. Safari only accepts move(directory, name);
    // if moving isn't possible at all, copy instead.
    let moved = false;
    if (typeof fh.move === 'function') {
      try { await dir.removeEntry(name); } catch { }
      try { await fh.move(dir, name); moved = true; } catch { }
    }
    if (!moved) {
      const src = await fh.getFile();
      const dst = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
      dst.truncate(0);
      const r = src.stream().getReader(); let p = 0;
      for (;;) { const { done, value } = await r.read(); if (done) break; dst.write(value, { at: p }); p += value.byteLength; }
      dst.flush(); dst.close();
      await dir.removeEntry(tmp);
    }
    self.postMessage({ id, type: 'done', written: pos });
  } catch (e) {
    try { handle?.close(); } catch { }
    try { (await docsDir()).removeEntry(tmp); } catch { }
    self.postMessage({ id, type: 'error', error: e.message || String(e) });
  }
};
