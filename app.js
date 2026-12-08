/* SAAA MTC Navigator – offline iPad web app.
   Documents live in the Origin Private File System (OPFS) under /docs, one file per
   library path (URI-encoded). Imports are written by import-worker.js. PDFs open in the
   bundled PDF.js viewer, fed by byte ranges so large handbooks never load whole. */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const LS = { catalog: 'mtc.catalog', remote: 'mtc.catalog.remote', meta: 'mtc.meta', auto: 'mtc.autoCheck', lastAuto: 'mtc.lastAutoCheck', tip: 'mtc.installTipSeen' };
const MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

const state = {
  bundled: null,     // catalog.json shipped with the app
  catalog: null,     // newest catalog known (bundled, imported or fetched)
  byPath: new Map(),
  installed: new Map(), // path -> size (from OPFS)
  meta: readJSON(LS.meta, {}),
  view: 'course',
  libFilter: 'all',
  libFolder: '',
  swWaiting: null,
};

function readJSON(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function writeJSON(k, v) { localStorage.setItem(k, JSON.stringify(v)); }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const baseName = p => p.split('/').pop();
const extOf = p => (p.split('.').pop() || '').toLowerCase();
function fmtSize(n) { if (n == null) return ''; if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB'; return (n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0) + ' MB'; }
function fmtDate(s, withTime) {
  if (!s) return '–'; const d = new Date(s); if (isNaN(d)) return s;
  const o = { day: 'numeric', month: 'short', year: 'numeric' }; if (withTime) { o.hour = 'numeric'; o.minute = '2-digit'; }
  return d.toLocaleString('en-AU', o);
}
function ago(s) {
  if (!s) return ''; const days = Math.floor((Date.now() - new Date(s)) / 86400000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago';
}

/* ---------- storage (OPFS) ---------- */
const fname = p => encodeURIComponent(p);
let _dir;
async function docsDir() {
  if (!_dir) { const root = await navigator.storage.getDirectory(); _dir = await root.getDirectoryHandle('docs', { create: true }); }
  return _dir;
}
async function getDocFile(path) {
  try { const d = await docsDir(); return await (await d.getFileHandle(fname(path))).getFile(); } catch { return null; }
}
async function scanInstalled() {
  state.installed.clear();
  try {
    const d = await docsDir();
    for await (const [name, h] of d.entries()) {
      if (h.kind !== 'file' || name.endsWith('.part')) continue;
      const f = await h.getFile();
      state.installed.set(decodeURIComponent(name), f.size);
    }
  } catch (e) { console.warn('OPFS unavailable', e); }
}

/* ---------- catalog ---------- */
function newer(a, b) { if (!a) return b; if (!b) return a; return new Date(b.generated) > new Date(a.generated) ? b : a; }
function setCatalog(c) {
  state.catalog = c;
  state.byPath = new Map((c?.docs || []).map(d => [d.path, d]));
}
function pickCatalog() { setCatalog(newer(newer(state.bundled, readJSON(LS.catalog, null)), readJSON(LS.remote, null))); }

function docStatus(path) {
  if (!state.installed.has(path)) return 'missing';
  const d = state.byPath.get(path), m = state.meta[path];
  if (!d) return 'ok';
  if (m?.sha256 && d.sha256) return m.sha256 === d.sha256 ? 'ok' : 'outdated';
  return state.installed.get(path) === d.size ? 'ok' : 'outdated';
}
function counts() {
  const docs = state.catalog?.docs || []; let ok = 0, missing = 0, outdated = 0;
  for (const d of docs) { const s = docStatus(d.path); if (s === 'ok') ok++; else if (s === 'missing') missing++; else outdated++; }
  return { total: docs.length, ok, missing, outdated };
}

/* ---------- views & routing ---------- */
function route() {
  const h = location.hash || '#/course';
  if (!h.startsWith('#/')) return; // in-page anchor, handled separately
  const [p, qs] = h.slice(2).split('?');
  const params = new URLSearchParams(qs || '');
  const view = ['course', 'library', 'updates'].includes(p) ? p : 'course';
  state.view = view;
  if (view === 'library') state.libFolder = params.get('folder') || '';
  $$('.view').forEach(v => v.hidden = v.id !== 'view-' + view);
  $$('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.view === view));
  $('#q').placeholder = view === 'library' ? 'Search documents…' : 'Search topics (e.g. torque, 43.13, tyre)…';
  renderSide();
  if (view === 'library') renderLibrary();
  if (view === 'updates') renderUpdates();
  if (view === 'course') applyCourseFilter();
  closeMenu();
  window.scrollTo(0, 0);
}

let navHTML = '';
function renderSide() {
  const side = $('#side');
  if (state.view === 'library') {
    const groups = state.catalog?.groups || [];
    side.innerHTML = '<a class="n2" href="#/library">Library</a>' + groups.map(g => `<a class="n3" href="#grp-${esc(g.id)}">${esc(g.title)}</a>`).join('');
  } else {
    side.innerHTML = navHTML;
  }
}
function openMenu() { document.body.classList.add('menu-open'); $('#scrim').hidden = false; $('#menuBtn').setAttribute('aria-expanded', 'true'); }
function closeMenu() { document.body.classList.remove('menu-open'); $('#scrim').hidden = true; $('#menuBtn').setAttribute('aria-expanded', 'false'); }

function jumpTo(id) {
  const el = document.getElementById(id); if (!el) return;
  closeMenu();
  el.scrollIntoView({ block: 'start' });
}

/* ---------- course ---------- */
async function loadCourse() {
  const html = await (await fetch('content.html')).text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  navHTML = doc.getElementById('navsrc')?.innerHTML || '';
  $('#course').innerHTML = doc.getElementById('mainsrc')?.innerHTML || '<p>Course content missing.</p>';
  $$('#course a[href^="http"]').forEach(a => { a.classList.add('ext'); a.target = '_blank'; a.rel = 'noopener'; });
  $$('#course section.topic').forEach(s => s.dataset.raw = s.innerHTML);
  decorateLinks();
  renderSide();
}
function decorateLinks() {
  $$('#course a.loc[data-doc]').forEach(a => {
    const s = docStatus(a.dataset.doc);
    a.classList.toggle('missing', s === 'missing');
    a.classList.toggle('outdated', s === 'outdated');
    a.title = s === 'missing' ? 'Not on this iPad yet' : s === 'outdated' ? 'A newer copy is available' : '';
  });
}
function applyCourseFilter() {
  const v = $('#q').value.trim().toLowerCase();
  const topics = $$('#course section.topic');
  topics.forEach(s => {
    s.innerHTML = s.dataset.raw;
    if (!v) { s.classList.remove('hide'); return; }
    const hit = s.textContent.toLowerCase().includes(v);
    s.classList.toggle('hide', !hit);
    if (hit) {
      const w = document.createTreeWalker(s, NodeFilter.SHOW_TEXT); const ns = []; while (w.nextNode()) ns.push(w.currentNode);
      ns.forEach(n => { const i = n.nodeValue.toLowerCase().indexOf(v); if (i < 0) return;
        const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + v.length); r.surroundContents(document.createElement('mark')); });
    }
  });
  decorateLinks();
  document.body.classList.toggle('filtering', !!v);
  let any = false;
  $$('#course h2').forEach(h => {
    if (!h.id.startsWith('module')) return;
    let n = h.nextElementSibling, vis = false;
    while (n && n.tagName !== 'H2') { if (n.classList.contains('topic') && !n.classList.contains('hide')) vis = true; n = n.nextElementSibling; }
    h.classList.toggle('empty', !vis); if (vis) any = true;
  });
  $('#noHits').hidden = !(v && !any);
}

/* ---------- library ---------- */
function renderLibrary() {
  const c = state.catalog; const lib = $('#library');
  if (!c) { lib.innerHTML = '<p>No library catalogue yet.</p>'; return; }
  const q = $('#q').value.trim().toLowerCase();
  const f = state.libFilter, folder = state.libFolder;
  $$('.seg button').forEach(b => b.classList.toggle('on', b.dataset.filter === f));
  let html = '';
  if (folder) html += `<p class="result">Showing <b>${esc(folder)}</b> · <a href="#/library">Show whole library</a></p>`;
  let shown = 0;
  for (const g of c.groups) {
    const docs = c.docs.filter(d => d.group === g.id)
      .filter(d => !folder || d.path.startsWith(folder + '/') || d.path === folder)
      .filter(d => f === 'all' || docStatus(d.path) === f)
      .filter(d => !q || (d.title + ' ' + d.path).toLowerCase().includes(q));
    if (!docs.length) continue;
    shown += docs.length;
    html += `<div class="group" id="grp-${esc(g.id)}"><h3>${esc(g.title)}</h3><ul class="docs">` + docs.map(d => {
      const s = docStatus(d.path);
      const chip = s === 'ok' ? '<span class="chip ok">On iPad</span>' : s === 'missing' ? '<span class="chip missing">Not on iPad</span>' : '<span class="chip outdated">Update available</span>';
      const bits = [d.ext.toUpperCase(), fmtSize(d.size)];
      if (d.online?.lastChanged) bits.push('updated online ' + fmtDate(d.online.lastChanged));
      else if (d.online?.status === 'none') bits.push('no online source');
      else if (d.online?.status === 'manual') bits.push('check casa.gov.au by hand');
      else if (d.online?.checked) bits.push('checked online ' + fmtDate(d.online.checked));
      return `<li><button class="doc" data-doc="${esc(d.path)}"><span class="t"><b>${esc(d.title)}</b><small>${esc(bits.join(' · '))}</small></span>${chip}</button></li>`;
    }).join('') + '</ul></div>';
  }
  lib.innerHTML = html || '<p class="muted">Nothing matches.</p>';
  const k = counts();
  $('#libSummary').textContent = `${k.ok + k.outdated} of ${k.total} documents on this iPad` + (k.outdated ? ` · ${k.outdated} need updating` : '') + (q || f !== 'all' ? ` · showing ${shown}` : '');
}

/* ---------- updates ---------- */
async function renderUpdates() {
  const c = state.catalog, k = counts();
  $('#stInstalled').textContent = `${k.ok + k.outdated} / ${k.total}`;
  $('#stInstalledSub').textContent = k.missing ? `${k.missing} not imported yet` : k.outdated ? `${k.outdated} need updating` : 'All documents present';
  $('#stCatalog').textContent = c ? fmtDate(c.generated) : '–';
  $('#stCatalogSub').textContent = c ? `${c.docs.length} documents · built on PC` : '';
  $('#stChecked').textContent = c?.lastCheck ? ago(c.lastCheck) : 'never';
  $('#stCheckedSub').textContent = c?.lastCheck ? fmtDate(c.lastCheck, true) + (c.checkSummary ? ` · ${c.checkSummary}` : '') : 'Run the update checker on your PC';
  try {
    const e = await navigator.storage.estimate();
    $('#stStorage').textContent = fmtSize(e.usage);
    const persisted = await navigator.storage.persisted?.();
    $('#stStorageSub').textContent = (e.quota ? `of ${fmtSize(e.quota)} available` : '') + (persisted ? ' · kept permanently' : '');
    $('#persistBtn').hidden = !!persisted;
  } catch { }
  $('#autoCheck').checked = readJSON(LS.auto, true);
  const dl = c?.download;
  $('#dlLink').hidden = $('#dlHelp').hidden = !dl;
  if (dl) $('#dlLink').href = dl;
  const ch = (c?.changes || []).slice(0, 15);
  $('#changesPanel').hidden = !ch.length;
  $('#changes').innerHTML = ch.map(x => `<li><b>${esc(fmtDate(x.date))}</b> – ${esc(x.title || x.path)}${x.note ? ` <span class="muted">(${esc(x.note)})</span>` : ''} ${docStatus(x.path) === 'outdated' ? '<span class="chip outdated">not imported</span>' : ''}</li>`).join('');
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  $('#appInfo').textContent = `App version ${window.MTC_VERSION || 'dev'} · ${standalone ? 'installed on Home Screen' : 'running in the browser'} · ${navigator.onLine ? 'online' : 'offline'}`;
}
function refreshAll() {
  decorateLinks();
  if (state.view === 'library') renderLibrary();
  if (state.view === 'updates') renderUpdates();
  const k = counts();
  $('#updDot').hidden = !(k.outdated || (k.missing && k.missing === k.total));
}

async function checkForUpdates({ silent } = {}) {
  const out = $('#checkResult');
  const show = (cls, html) => { if (silent) return; out.hidden = false; out.className = 'result ' + cls; out.innerHTML = html; };
  if (!navigator.onLine) { show('warn', 'This iPad is offline. Connect to the internet and try again.'); return; }
  show('', 'Checking…');
  let remote;
  try {
    const r = await fetch('catalog.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    remote = await r.json();
  } catch (e) { show('bad', 'Could not reach the app’s host: ' + esc(e.message)); return; }
  writeJSON(LS.remote, remote);
  localStorage.setItem(LS.lastAuto, new Date().toISOString());
  const before = state.catalog?.generated;
  pickCatalog();
  refreshAll();
  const k = counts();
  const outdated = (state.catalog.docs || []).filter(d => docStatus(d.path) === 'outdated');
  if (outdated.length) {
    const html = `<b>${outdated.length} document${outdated.length > 1 ? 's have' : ' has'} a newer copy</b> (downloaded by your PC ${ago(state.catalog.generated)}):<ul>` +
      outdated.slice(0, 12).map(d => `<li>${esc(d.title)}</li>`).join('') + (outdated.length > 12 ? `<li>…and ${outdated.length - 12} more</li>` : '') +
      '</ul>Import the newest <b>MTC-Update-…zip</b> from the Files app to bring them onto this iPad.' +
      (state.catalog.download ? ` <a href="${esc(state.catalog.download)}" target="_blank" rel="noopener">Download it from GitHub ↗</a>` : '');
    show('warn', html);
    if (silent) showBanner(`${outdated.length} document${outdated.length > 1 ? 's have' : ' has'} newer copies. <a href="#/updates">Update now</a>`);
  } else if (k.missing) {
    show('warn', `No newer copies, but ${k.missing} document${k.missing > 1 ? 's are' : ' is'} not on this iPad yet. Import <b>MTC-Library-Full.zip</b>.`);
  } else {
    show('ok', `Everything is up to date. The PC last checked online ${ago(state.catalog.lastCheck) || 'at an unknown time'}` +
      (before && before !== state.catalog.generated ? ' (library catalogue refreshed)' : '') + '.');
  }
}
function maybeAutoCheck() {
  if (!readJSON(LS.auto, true) || !navigator.onLine) return;
  const last = localStorage.getItem(LS.lastAuto);
  if (last && Date.now() - new Date(last) < 12 * 3600 * 1000) return;
  checkForUpdates({ silent: true });
}

function showBanner(html) { const b = $('#banner'); b.innerHTML = html; b.hidden = false; }

/* ---------- import ---------- */
function progress(on, title, frac, text) {
  $('#progress').hidden = !on; if (!on) return;
  if (title) $('#pTitle').textContent = title;
  if (frac != null) $('#pBar').style.width = Math.round(frac * 100) + '%';
  if (text != null) $('#pText').textContent = text;
}

async function readZip(file) {
  const tailLen = Math.min(file.size, 65557);
  const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip file');
  let count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  if (cdOff === 0xFFFFFFFF || count === 0xFFFF) { // zip64
    const loc = file.size - tailLen + eocd - 20;
    const l = new DataView(await file.slice(loc, loc + 20).arrayBuffer());
    if (l.getUint32(0, true) !== 0x07064b50) throw new Error('Bad zip64 locator');
    const z = Number(l.getBigUint64(8, true));
    const zd = new DataView(await file.slice(z, z + 56).arrayBuffer());
    count = Number(zd.getBigUint64(32, true)); cdSize = Number(zd.getBigUint64(40, true)); cdOff = Number(zd.getBigUint64(48, true));
  }
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const entries = []; let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true), crc = cd.getUint32(p + 16, true);
    let comp = cd.getUint32(p + 20, true), size = cd.getUint32(p + 24, true);
    const nl = cd.getUint16(p + 28, true), xl = cd.getUint16(p + 30, true), cl = cd.getUint16(p + 32, true);
    let lho = cd.getUint32(p + 42, true);
    const nameBytes = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nl);
    const name = new TextDecoder((flags & 0x800) ? 'utf-8' : 'utf-8').decode(nameBytes).replace(/\\/g, '/');
    let x = p + 46 + nl; const xe = x + xl;
    while (x + 4 <= xe) { // zip64 extra field
      const id = cd.getUint16(x, true), len = cd.getUint16(x + 2, true); let q = x + 4;
      if (id === 1) {
        if (size === 0xFFFFFFFF) { size = Number(cd.getBigUint64(q, true)); q += 8; }
        if (comp === 0xFFFFFFFF) { comp = Number(cd.getBigUint64(q, true)); q += 8; }
        if (lho === 0xFFFFFFFF) { lho = Number(cd.getBigUint64(q, true)); q += 8; }
      }
      x += 4 + len;
    }
    p = xe + cl;
    if (!name.endsWith('/')) entries.push({ name, method, crc, comp, size, lho });
  }
  return entries;
}
async function entryBlob(file, e) {
  const lh = new DataView(await file.slice(e.lho, e.lho + 30).arrayBuffer());
  if (lh.getUint32(0, true) !== 0x04034b50) throw new Error('Bad zip entry ' + e.name);
  const start = e.lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  return file.slice(start, start + e.comp);
}

function resolvePath(name, catalog) {
  const paths = (catalog?.docs || []).map(d => d.path);
  if (paths.includes(name)) return name;
  const suffix = paths.find(p => name.endsWith('/' + p)); if (suffix) return suffix;
  const b = baseName(name); const byName = paths.filter(p => baseName(p) === b);
  if (byName.length === 1) return byName[0];
  return null;
}

let worker;
function writeViaWorker(job, onProgress) {
  worker ||= new Worker('import-worker.js');
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const h = ev => {
      const m = ev.data; if (m.id !== id) return;
      if (m.type === 'progress') onProgress?.(m.written);
      else { worker.removeEventListener('message', h); m.type === 'done' ? resolve(m) : reject(new Error(m.error)); }
    };
    worker.addEventListener('message', h);
    worker.postMessage({ id, ...job });
  });
}

async function importFiles(files) {
  if (!files.length) return;
  const log = $('#importLog');
  const jobs = []; let zipCatalog = null; const skipped = [];
  try {
    progress(true, 'Reading…', 0, '');
    for (const f of files) {
      if (/\.zip$/i.test(f.name) || f.type.includes('zip')) {
        const entries = await readZip(f);
        const cat = entries.find(e => baseName(e.name) === 'catalog.json');
        if (cat) {
          const blob = await entryBlob(f, cat);
          const stream = cat.method === 8 ? blob.stream().pipeThrough(new DecompressionStream('deflate-raw')) : blob.stream();
          zipCatalog = newer(zipCatalog, JSON.parse(await new Response(stream).text()));
        }
        for (const e of entries) {
          if (!/\.(pdf|docx)$/i.test(e.name)) continue;
          jobs.push({ src: f, entry: e, name: e.name, size: e.size });
        }
      } else if (/\.(pdf|docx)$/i.test(f.name)) {
        jobs.push({ src: f, name: f.name, size: f.size });
      } else skipped.push(f.name);
    }
    const refCatalog = newer(state.catalog, zipCatalog);
    const total = jobs.reduce((a, j) => a + j.size, 0) || 1;
    let done = 0; const written = [];
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      const path = resolvePath(j.name, refCatalog) || ('Imported/' + baseName(j.name));
      progress(true, `Importing ${i + 1} of ${jobs.length}`, done / total, baseName(path));
      const blob = j.entry ? await entryBlob(j.src, j.entry) : j.src;
      await writeViaWorker({ path, blob, method: j.entry ? j.entry.method : 0, crc: j.entry ? j.entry.crc : null, size: j.size },
        w => progress(true, null, (done + w) / total, `${baseName(path)} – ${fmtSize(w)} of ${fmtSize(j.size)}`));
      done += j.size;
      const d = refCatalog?.docs.find(x => x.path === path);
      state.meta[path] = { sha256: d && d.size === j.size ? d.sha256 : null, size: j.size, importedAt: new Date().toISOString() };
      writeJSON(LS.meta, state.meta);
      written.push(path);
    }
    if (zipCatalog) { const cur = readJSON(LS.catalog, null); writeJSON(LS.catalog, newer(cur, zipCatalog)); }
    progress(false);
    await scanInstalled(); pickCatalog();
    try { await navigator.storage.persist?.(); } catch { }
    refreshAll(); renderUpdates();
    const k = counts();
    log.hidden = false; log.className = 'result ok';
    log.innerHTML = `Imported <b>${written.length}</b> document${written.length === 1 ? '' : 's'} (${fmtSize(done)}).` +
      (skipped.length ? ` Skipped: ${esc(skipped.join(', '))}.` : '') +
      ` This iPad now has ${k.ok + k.outdated} of ${k.total} library documents` + (k.outdated ? `; ${k.outdated} still need a newer copy.` : '.');
    $('#banner').hidden = true;
  } catch (e) {
    progress(false);
    log.hidden = false; log.className = 'result bad';
    log.innerHTML = 'Import stopped: ' + esc(e.message) + '. Documents imported before the error were kept.';
    await scanInstalled(); refreshAll();
  }
}

/* ---------- viewer ---------- */
let viewerReady = null, shareFile = null;
const frame = () => $('#vFrame');
function ensureViewer() {
  if (!viewerReady) {
    viewerReady = new Promise((resolve, reject) => {
      const f = frame();
      f.addEventListener('load', async () => {
        try {
          const w = f.contentWindow;
          await w.PDFViewerApplication.initializedPromise;
          // Annotation/print/download/open tools don't fit an offline reader (edits can't be saved back).
          // Inline !important beats the viewer's layered stylesheet.
          for (const id of ['printButton', 'downloadButton', 'secondaryOpenFile', 'secondaryPrint', 'secondaryDownload', 'openFile',
            'editorModeButtons', 'editorModeSeparator', 'editorCommentButton', 'presentationMode', 'secondaryPresentationMode']) {
            w.document.getElementById(id)?.style.setProperty('display', 'none', 'important');
          }
          resolve(w);
        } catch (e) { reject(e); }
      }, { once: true });
      f.src = 'vendor/pdfjs/web/viewer.html?file=#pagemode=none';
    });
    viewerReady.catch(() => { viewerReady = null; });
  }
  return viewerReady;
}
function vMessage(html) { const m = $('#vMsg'); m.hidden = !html; m.innerHTML = html ? `<div>${html}</div>` : ''; }

async function openDoc(path) {
  const d = state.byPath.get(path) || { path, title: baseName(path), ext: extOf(path) };
  $('#vTitle').textContent = d.title;
  $('#viewer').hidden = false; document.body.style.overflow = 'hidden';
  shareFile = null; $('#vShare').hidden = true;
  const file = await getDocFile(path);
  if (!file) {
    const src = d.source ? `<p><a class="btn" href="${esc(d.source)}" target="_blank" rel="noopener">${d.online?.status === 'manual' ? 'Find it on casa.gov.au' : 'Open the online copy'} ↗</a></p>` : '';
    vMessage(`<h3>Not on this iPad yet</h3><p>Import <b>MTC-Library-Full.zip</b> (or the latest update) on the <a href="#/updates" id="vGoUpd">Updates</a> page.</p>${src}`);
    $('#vGoUpd')?.addEventListener('click', closeViewer);
    return;
  }
  shareFile = new File([file], baseName(path), { type: MIME[d.ext] || 'application/octet-stream' });
  $('#vShare').hidden = false;
  if ((d.ext || extOf(path)) !== 'pdf') {
    vMessage(`<h3>${esc(d.title)}</h3><p>This is a Word document (${fmtSize(file.size)}). Tap <b>Open in…</b> to view it in Word, Pages or Files.</p>`);
    return;
  }
  vMessage('<p class="muted">Opening…</p>');
  try {
    const w = await ensureViewer();
    const app = w.PDFViewerApplication;
    const transport = new w.pdfjsLib.PDFDataRangeTransport(file.size, null);
    transport.requestDataRange = (begin, end) => {
      file.slice(begin, end).arrayBuffer().then(buf => transport.onDataRange(begin, new Uint8Array(buf)));
    };
    vMessage('');
    await app.open({ range: transport, rangeChunkSize: 262144, disableAutoFetch: true, disableStream: true });
    w.document.title = d.title;
  } catch (e) {
    vMessage(`<h3>Couldn’t open this PDF</h3><p class="muted">${esc(e.message || e)}</p><p>Try <b>Open in…</b> to use another app.</p>`);
  }
}
async function closeViewer() {
  $('#viewer').hidden = true; document.body.style.overflow = '';
  vMessage('');
  try { const w = await viewerReady; await w?.PDFViewerApplication.close(); } catch { }
}
async function shareDoc() {
  if (!shareFile) return;
  const data = { files: [shareFile], title: shareFile.name };
  if (navigator.canShare?.(data)) {
    try { await navigator.share(data); } catch (e) { if (e.name !== 'AbortError') alert('Sharing failed: ' + e.message); }
  } else {
    const url = URL.createObjectURL(shareFile); const a = document.createElement('a');
    a.href = url; a.download = shareFile.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

/* ---------- service worker ---------- */
async function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    const watch = sw => sw?.addEventListener('statechange', () => {
      if (sw.state === 'installed' && navigator.serviceWorker.controller) {
        state.swWaiting = sw;
        showBanner('A new version of the app is ready. <button class="btn" id="swReload">Reload</button>');
        $('#swReload').onclick = applySWUpdate;
      }
    });
    if (reg.waiting && navigator.serviceWorker.controller) { state.swWaiting = reg.waiting; showBanner('A new version of the app is ready. <button class="btn" id="swReload">Reload</button>'); $('#swReload').onclick = applySWUpdate; }
    reg.addEventListener('updatefound', () => watch(reg.installing));
    if (navigator.onLine) reg.update().catch(() => { });
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading) { reloading = true; location.reload(); } });
  } catch (e) { console.warn('SW registration failed', e); }
}
function applySWUpdate() { if (state.swWaiting) state.swWaiting.postMessage('skipWaiting'); else location.reload(); }

/* ---------- events ---------- */
function bind() {
  window.addEventListener('hashchange', route);
  $('#menuBtn').onclick = () => document.body.classList.contains('menu-open') ? closeMenu() : openMenu();
  $('#scrim').onclick = closeMenu;
  document.addEventListener('click', e => {
    const a = e.target.closest('a, button.doc'); if (!a) return;
    if (a.matches('button.doc')) { openDoc(a.dataset.doc); return; }
    if (a.dataset.doc) { e.preventDefault(); openDoc(a.dataset.doc); return; }
    if (a.dataset.folder) { e.preventDefault(); location.hash = '#/library?folder=' + encodeURIComponent(a.dataset.folder); return; }
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#') && !href.startsWith('#/') && href.length > 1) {
      e.preventDefault();
      const id = decodeURIComponent(href.slice(1));
      if (id.startsWith('grp-')) { jumpTo(id); return; }
      if ($('#q').value) { $('#q').value = ''; applyCourseFilter(); }   // a filtered-out topic can't be scrolled to
      if (state.view !== 'course') { location.hash = '#/course'; setTimeout(() => jumpTo(id), 50); } else jumpTo(id);
    }
  });
  let t; $('#q').addEventListener('input', () => {
    clearTimeout(t); t = setTimeout(() => {
      if (state.view === 'library') renderLibrary();
      else { if (state.view !== 'course') location.hash = '#/course'; applyCourseFilter(); window.scrollTo(0, 0); }
    }, 120);
  });
  $$('.seg button').forEach(b => b.onclick = () => { state.libFilter = b.dataset.filter; renderLibrary(); });
  $('#importBtn').onclick = () => $('#importInput').click();
  $('#importInput').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; importFiles(fs); };
  $('#checkBtn').onclick = () => checkForUpdates();
  $('#autoCheck').onchange = e => writeJSON(LS.auto, e.target.checked);
  $('#persistBtn').onclick = async () => { const ok = await navigator.storage.persist?.(); alert(ok ? 'Documents will be kept permanently.' : 'iPadOS did not grant permanent storage. Installing the app on the Home Screen usually fixes this.'); renderUpdates(); };
  $('#reloadBtn').onclick = applySWUpdate;
  $('#clearBtn').onclick = async () => {
    if (!confirm('Remove every imported document from this iPad? You will need to import them again.')) return;
    const d = await docsDir(); for await (const [name] of d.entries()) await d.removeEntry(name);
    state.meta = {}; writeJSON(LS.meta, {}); await scanInstalled(); refreshAll();
  };
  $('#vClose').onclick = closeViewer;
  $('#vShare').onclick = shareDoc;
  const net = () => document.body.classList.toggle('offline', !navigator.onLine);
  window.addEventListener('online', () => { net(); maybeAutoCheck(); }); window.addEventListener('offline', net); net();
}

async function init() {
  bind();
  registerSW();
  try { state.bundled = await (await fetch('catalog.json')).json(); } catch { }
  pickCatalog();
  await scanInstalled();
  await loadCourse().catch(e => { $('#course').innerHTML = '<p>Could not load course content: ' + esc(e.message) + '</p>'; });
  route();
  refreshAll();
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const k = counts();
  if (!standalone && /iPad|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document && !localStorage.getItem(LS.tip)) {
    showBanner('Install first: tap <b>Share → Add to Home Screen</b>, then open the app from the Home Screen and import your documents there (Safari and the installed app keep separate storage). <button class="btn" id="tipOk">OK</button>');
    $('#tipOk').onclick = () => { localStorage.setItem(LS.tip, '1'); $('#banner').hidden = true; };
  } else if (k.total && k.missing === k.total) {
    showBanner('No documents on this iPad yet. <a href="#/updates">Import MTC-Library-Full.zip</a> from the Files app.');
  }
  maybeAutoCheck();
}
init();
