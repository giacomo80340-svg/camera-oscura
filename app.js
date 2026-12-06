// Camera Oscura — sviluppo RAW nel browser.
//
// Pipeline del colore: LibRaw (WASM) decodifica in RGB lineare 16 bit (primari sRGB, bilanciamento della
// fotocamera) → guadagni (bilanciamento del bianco, esposizione, zone locali) → saturazione/vividezza
// in lineare → curva tonale (gamma sRGB, contrasto, alte luci, ombre, bianchi, neri, profilo) → 8 bit.
//
// Geometria: originale → [prospettiva: omografia verso un rettangolo] = immagine "base"
// → rotazioni di 90°, specchio, raddrizzamento = "fotogramma" → ritaglio.
import LibRaw from './vendor/libraw/index.js';

const $ = (s) => document.querySelector(s);
const RAW_EXT = new Set('cr2 cr3 crw nef nrw arw srf sr2 raf orf rw2 pef dng srw x3f 3fr fff iiq mos mrw erf kdc dcr rwl raw'.split(' '));
// Anteprima alla risoluzione dello schermo (in pixel fisici), tra 2048 e 3200 px sul lato lungo.
const PREVIEW_EDGE = Math.round(Math.min(3200, Math.max(2048, Math.max(screen.width, screen.height) * (window.devicePixelRatio || 1))));
const LUT_SCALE = 8192;          // indice tabella = valore lineare × 8192 (copre 0…8, cioè +3 stop oltre il bianco)
const LUT_SIZE = 65536;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---------- Definizione dei cursori ----------
const sign = (v, d = 0) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(d);
const ADJ = [
  { key: 'temp', label: 'Temperatura', group: 'wb', min: -100, max: 100, step: 1, cls: 'track-temp' },
  { key: 'tint', label: 'Tinta', group: 'wb', min: -100, max: 100, step: 1, cls: 'track-tint' },
  { key: 'exposure', label: 'Esposizione', group: 'light', min: -4, max: 4, step: 0.01, fmt: (v) => sign(v, 2) },
  { key: 'contrast', label: 'Contrasto', group: 'light', min: -100, max: 100, step: 1 },
  { key: 'highlights', label: 'Alte luci', group: 'light', min: -100, max: 100, step: 1 },
  { key: 'shadows', label: 'Ombre', group: 'light', min: -100, max: 100, step: 1 },
  { key: 'whites', label: 'Bianchi', group: 'light', min: -100, max: 100, step: 1 },
  { key: 'blacks', label: 'Neri', group: 'light', min: -100, max: 100, step: 1 },
  { key: 'vibrance', label: 'Vividezza', group: 'color', min: -100, max: 100, step: 1 },
  { key: 'saturation', label: 'Saturazione', group: 'color', min: -100, max: 100, step: 1, cls: 'track-sat' },
];
// look: 1 = profilo "Fotocamera" (curva di contrasto di base, come il JPEG della fotocamera), 0 = "Neutro" (RAW lineare puro)
const DEFAULT_ADJ = { ...Object.fromEntries(ADJ.map((d) => [d.key, 0])), look: 1 };
const FULL_CROP = { x: 0, y: 0, w: 1, h: 1 };
const defaultGeo = () => ({ rot90: 0, flip: false, angle: 0, crop: { ...FULL_CROP }, aspect: null, persp: null });
const clone = (o) => JSON.parse(JSON.stringify(o));

// ---------- Stato ----------
// state.local: zone locali, in coordinate normalizzate dell'immagine base (0…1).
//   { type: 'lin', x0, y0 (effetto pieno), x1, y1 (effetto nullo), ev }
//   { type: 'rad', cx, cy, rx, ry, feather (0…1), invert, ev }
// state.geo.persp: null | { pts: [[x,y]×4] (angoli in alto a sx, alto a dx, basso a dx, basso a sx, normalizzati sull'originale), size: [larg, alt] | null }
let state = { adj: { ...DEFAULT_ADJ }, geo: defaultGeo(), local: [] };
let committed = clone(state);
let past = [], future = [];
let photo = null;             // { name, key, full:{w,h,data}, prev, draft, meta }
let prevPhotoAdj = null;      // regolazioni della foto aperta prima
let mode = 'adjust';          // scheda attiva: 'adjust' | 'zones' | 'crop'
let cropMode = false;         // riquadro di ritaglio visibile
let perspEdit = null;         // { pts } mentre si posizionano i 4 angoli
let showBefore = false, picking = false; // picking: false | 'white' | 'gray'
let graySel = null;           // riquadro di selezione del cartoncino grigio
let selMask = -1, showMask = false;
let needProcess = true, rafId = 0;
let viewMap = null;           // mappatura fotogramma (pixel dell'immagine base) → canvas
let zoom = null;              // null = foto intera; { level: 1|2, cx, cy }
let zoomTile = null;          // porzione visibile elaborata a piena risoluzione
let tileTimer = 0, pan = null;
let drag = null;              // trascinamento in corso (ritaglio, angoli prospettiva, zone)
let srcBase = null, warpBase = null;

const view = $('#view');
const vctx = view.getContext('2d');
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
// Anteprima leggera (metà risoluzione) usata solo mentre si trascina qualcosa, per restare fluidi.
const procD = document.createElement('canvas');
const pctxD = procD.getContext('2d', { willReadFrequently: true });
let previewRGBA = null, draftRGBA = null, shown = proc, interacting = false;

// ---------- Interfaccia: cursori ----------
const sliderEls = {};
function makeSlider(def, container, onInput, onCommit) {
  const wrap = document.createElement('div');
  wrap.className = 'slider';
  wrap.innerHTML = `<div class="slabel" title="Doppio clic per azzerare"><span>${def.label}</span><output>0</output></div>
    <input type="range" min="${def.min}" max="${def.max}" step="${def.step}" value="0" class="${def.cls || ''}" aria-label="${def.label}">`;
  const input = wrap.querySelector('input'), out = wrap.querySelector('output');
  input.addEventListener('input', () => onInput(+input.value));
  input.addEventListener('change', onCommit);
  wrap.querySelector('.slabel').addEventListener('dblclick', () => { onInput(def.reset ?? 0); onCommit(); });
  container.appendChild(wrap);
  const fmt = def.fmt || ((v) => sign(v));
  return { wrap, input, set(v) { input.value = v; out.textContent = fmt(v); wrap.classList.toggle('changed', v !== (def.reset ?? 0)); } };
}
for (const def of ADJ) {
  sliderEls[def.key] = makeSlider(def, $('#grp-' + def.group),
    (v) => { state.adj[def.key] = v; sliderEls[def.key].set(v); invalidate(true); },
    commit);
}
const angleSlider = makeSlider({ label: 'Angolo', min: -45, max: 45, step: 0.1, fmt: (v) => sign(v, 1) + '°' }, $('#grp-geo'),
  (v) => { state.geo.angle = v; angleSlider.set(v); invalidate(false); }, commit);
const maskEv = makeSlider({ label: 'Luce', min: -2, max: 2, step: 0.05, fmt: (v) => sign(v, 2) + ' EV' }, $('#grp-mask'),
  (v) => { const m = state.local[selMask]; if (m) { m.ev = v; maskEv.set(v); invalidate(true); refreshMaskList(); } }, commit);
const maskFeather = makeSlider({ label: 'Morbidezza del bordo', min: 0, max: 100, step: 1, reset: 50, fmt: (v) => Math.round(v) + '%' }, $('#grp-mask'),
  (v) => { const m = state.local[selMask]; if (m) { m.feather = v / 100; maskFeather.set(v); invalidate(true); } }, commit);

function syncUI() {
  for (const def of ADJ) sliderEls[def.key].set(state.adj[def.key]);
  angleSlider.set(state.geo.angle);
  const a = state.geo.aspect;
  document.querySelectorAll('[data-aspect]').forEach((b) => {
    const v = b.dataset.aspect;
    b.classList.toggle('active', a === null ? v === 'free' : v !== 'free' && v !== 'orig' && (Math.abs(+v - a) < 1e-3 || Math.abs(1 / +v - a) < 1e-3));
  });
  $('#btnUndo').disabled = !photo || !past.length;
  $('#btnRedo').disabled = !photo || !future.length;
  $('#btnFlip').setAttribute('aria-pressed', state.geo.flip);
  const anyAdj = ADJ.some((d) => state.adj[d.key] !== 0) || state.adj.look === 0;
  document.querySelectorAll('[data-look]').forEach((b) => b.classList.toggle('active', +b.dataset.look === (state.adj.look === 0 ? 0 : 1)));
  $('#btnResetAdj').disabled = !photo || !anyAdj;
  // prospettiva
  $('#perspIdle').hidden = !!perspEdit; $('#perspEditBox').hidden = !perspEdit;
  $('#btnPersp').textContent = state.geo.persp ? 'Modifica i 4 angoli' : 'Correggi prospettiva (4 angoli)';
  $('#btnPerspRemove').hidden = !state.geo.persp;
  // zone
  if (selMask >= state.local.length) selMask = state.local.length - 1;
  refreshMaskList();
  const m = state.local[selMask];
  $('#maskEdit').hidden = !m;
  if (m) {
    maskEv.set(m.ev);
    maskFeather.wrap.hidden = m.type !== 'rad'; $('#mInvertWrap').hidden = m.type !== 'rad';
    if (m.type === 'rad') { maskFeather.set(Math.round(m.feather * 100)); $('#mInvert').checked = !!m.invert; }
  }
  $('#mShow').checked = showMask;
  $('#maskHint').textContent = !state.local.length ? '' : m && m.type === 'lin'
    ? 'Sulla foto: il punto pieno è dove l\'effetto è massimo, quello vuoto dove finisce. Trascina la linea centrale per spostare tutta la sfumatura.'
    : m ? 'Sulla foto: trascina il centro per spostare la zona, i due punti sul bordo per allargarla o stringerla.'
      : 'Scegli una zona dall\'elenco per modificarla.';
}
function refreshMaskList() {
  const el = $('#maskList');
  el.innerHTML = '';
  state.local.forEach((m, i) => {
    const b = document.createElement('button');
    b.textContent = `${i + 1} · ${m.type === 'lin' ? 'Sfumatura' : 'Cerchio'} ${sign(m.ev, 2)}`;
    b.classList.toggle('active', i === selMask);
    b.onclick = () => { selMask = i; syncUI(); invalidate(true); };
    el.appendChild(b);
  });
}

// ---------- Cronologia ----------
function commit() {
  if (JSON.stringify(state) === JSON.stringify(committed)) return;
  past.push(committed);
  if (past.length > 200) past.shift();
  future = [];
  committed = clone(state);
  saveEdits();
  syncUI();
}
function undo() {
  if (!past.length) return;
  future.push(clone(state));
  state = past.pop(); committed = clone(state);
  afterStateJump();
}
function redo() {
  if (!future.length) return;
  past.push(clone(state));
  state = future.pop(); committed = clone(state);
  afterStateJump();
}
function afterStateJump() {
  if (perspEdit) perspEdit = null;
  saveEdits(); syncUI(); invalidate(true);
}
function saveEdits() {
  if (!photo) return;
  try { localStorage.setItem('co:' + photo.key, JSON.stringify(state)); } catch {}
}
function loadEdits(key) {
  try {
    const s = JSON.parse(localStorage.getItem('co:' + key));
    if (s && s.adj && s.geo) { s.local = s.local || []; s.geo.persp = s.geo.persp || null; return s; }
  } catch {}
  return null;
}

// ---------- Messaggi ----------
function busy(text) { $('#busy').hidden = !text; if (text) $('#busyText').textContent = text; }
let toastT = 0;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms);
}
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// ---------- Apertura file ----------
async function openFile(file) {
  if (!file) return;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  busy('Apro “' + file.name + '”…');
  await nextFrame();
  try {
    let decoded;
    if (RAW_EXT.has(ext) || !file.type.startsWith('image/')) decoded = await decodeRaw(file);
    else decoded = await decodeStandard(file);
    busy('Preparo l’anteprima…');
    await nextFrame();
    if (photo) prevPhotoAdj = clone(state.adj);
    photo = { name: file.name, key: file.name + ':' + file.size, full: decoded, meta: decoded.meta || {} };
    photo.prev = makePreview(decoded, PREVIEW_EDGE);
    photo.draft = makePreview({ ...photo.prev, scale: 1 }, Math.max(photo.prev.w, photo.prev.h) / 2);
    srcBase = { w: decoded.w, h: decoded.h, H: null, prev: photo.prev, draft: photo.draft, key: '' };
    warpBase = null;
    const saved = loadEdits(photo.key);
    state = saved || { adj: { ...DEFAULT_ADJ }, geo: defaultGeo(), local: [] };
    committed = clone(state); past = []; future = [];
    showBefore = false; zoom = null; zoomTile = null; perspEdit = null; selMask = state.local.length - 1; showMask = false;
    setMode('adjust'); setPicking(false); setZoom(null);
    $('#empty').hidden = true;
    for (const id of ['#btnBefore', '#btnExport', '#btnAuto', '#btnPicker', '#btnGray', '#btnZoom', '#btnAddLin', '#btnAddRad']) $(id).disabled = false;
    $('#btnPrev').hidden = !prevPhotoAdj;
    showInfo();
    syncUI();
    invalidate(true);
    if (saved) toast('Ho ripreso le modifiche che avevi già fatto su questa foto.');
  } catch (err) {
    console.error(err);
    toast('Non riesco ad aprire questo file: ' + (err && err.message ? err.message : err), 6000);
  } finally {
    busy(null);
  }
}

async function decodeRaw(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  if (!window.crossOriginIsolated) {
    throw new Error('il browser non ha attivato il motore RAW. Ricarica la pagina e riprova.');
  }
  const raw = new LibRaw();
  try {
    await raw.open(buf, {
      outputBps: 16, outputColor: 1, useCameraWb: true, useCameraMatrix: 1,
      noAutoBright: true, gamm: [1, 1], userQual: 3, highlight: 0,
    });
    let meta = {};
    try { meta = (await raw.metadata(false)) || {}; } catch {}
    const im = await raw.imageData();
    if (!im || !im.data) throw new Error('decodifica non riuscita (formato non supportato?)');
    let data = im.data;
    const n = im.width * im.height * 3;
    if (!(data instanceof Uint16Array)) {
      if (im.bits === 16) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer || data);
        data = bytes.byteOffset % 2 === 0 ? new Uint16Array(bytes.buffer, bytes.byteOffset, n) : new Uint16Array(bytes.slice(0, n * 2).buffer);
      } else {
        const u = new Uint16Array(n);
        for (let i = 0; i < n; i++) u[i] = data[i] * 257;
        data = u;
      }
    }
    if (im.colors !== 3) throw new Error('immagine con ' + im.colors + ' canali non supportata');
    return { w: im.width, h: im.height, data, meta };
  } finally {
    raw.dispose();
  }
}

async function decodeStandard(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  const src = x.getImageData(0, 0, c.width, c.height).data;
  c.width = c.height = 0;
  const lin = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    lin[i] = Math.round(65535 * (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  }
  const n = bmp.width * bmp.height;
  const data = new Uint16Array(n * 3);
  for (let i = 0, j = 0, k = 0; i < n; i++, j += 3, k += 4) {
    data[j] = lin[src[k]]; data[j + 1] = lin[src[k + 1]]; data[j + 2] = lin[src[k + 2]];
  }
  return { w: bmp.width, h: bmp.height, data, meta: {} };
}

// Riduzione per media di blocchi (dati Uint16 con scale 65535, oppure Float32 con scale 1).
function makePreview(full, maxEdge) {
  const { w, h, data } = full;
  const s = Math.max(1, Math.max(w, h) / maxEdge);
  const pw = Math.max(1, Math.round(w / s)), ph = Math.max(1, Math.round(h / s));
  const out = new Float32Array(pw * ph * 3);
  const inv = 1 / (full.scale || 65535);
  const xs = new Int32Array(pw + 1);
  for (let x = 0; x <= pw; x++) xs[x] = Math.min(w, Math.floor(x * w / pw));
  for (let y = 0; y < ph; y++) {
    const y0 = Math.floor(y * h / ph), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / ph));
    for (let x = 0; x < pw; x++) {
      const x0 = xs[x], x1 = Math.max(x0 + 1, xs[x + 1]);
      let r = 0, g = 0, b = 0;
      for (let yy = y0; yy < y1; yy++) {
        let j = (yy * w + x0) * 3;
        for (let xx = x0; xx < x1; xx++, j += 3) { r += data[j]; g += data[j + 1]; b += data[j + 2]; }
      }
      const k = inv / ((y1 - y0) * (x1 - x0)), o = (y * pw + x) * 3;
      out[o] = r * k; out[o + 1] = g * k; out[o + 2] = b * k;
    }
  }
  return { w: pw, h: ph, data: out };
}

function showInfo() {
  const m = photo.meta || {};
  const parts = [photo.name];
  const cam = [m.camera_make || m.make, m.camera_model || m.model].filter(Boolean).join(' ').trim();
  if (cam) parts.push(cam);
  if (m.iso_speed) parts.push('ISO ' + Math.round(m.iso_speed));
  if (m.shutter) parts.push(m.shutter >= 1 ? m.shutter.toFixed(1).replace(/\.0$/, '') + '″' : '1/' + Math.round(1 / m.shutter));
  if (m.aperture) parts.push('f/' + (+m.aperture).toFixed(1).replace(/\.0$/, ''));
  if (m.focal_len) parts.push(Math.round(m.focal_len) + ' mm');
  parts.push(photo.full.w + '×' + photo.full.h);
  $('#info').textContent = parts.join(' · ');
  $('#info').title = $('#info').textContent;
}

// ---------- Campionamento ----------
// Interpolazione bilineare in un'immagine RGB { w, h, data } con coordinate in pixel (centri a i + 0,5).
// Somma il risultato (× peso) in out[o…o+2].
function bilinearAdd(img, x, y, wgt, out, o) {
  const w = img.w, h = img.h, d = img.data;
  x -= 0.5; y -= 0.5;
  if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
  if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
  const x0 = x | 0, y0 = y | 0;
  const x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
  const fx = x - x0, fy = y - y0;
  const a = (1 - fx) * (1 - fy) * wgt, b = fx * (1 - fy) * wgt, c = (1 - fx) * fy * wgt, e = fx * fy * wgt;
  const i00 = (y0 * w + x0) * 3, i10 = (y0 * w + x1) * 3, i01 = (y1 * w + x0) * 3, i11 = (y1 * w + x1) * 3;
  out[o] += a * d[i00] + b * d[i10] + c * d[i01] + e * d[i11];
  out[o + 1] += a * d[i00 + 1] + b * d[i10 + 1] + c * d[i01 + 1] + e * d[i11 + 1];
  out[o + 2] += a * d[i00 + 2] + b * d[i10 + 2] + c * d[i01 + 2] + e * d[i11 + 2];
}

// ---------- Prospettiva ----------
// Omografia dal quadrato unitario al quadrilatero q (ordine: alto sx, alto dx, basso dx, basso sx).
function squareToQuad(q) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let g = 0, h = 0;
  if (Math.abs(dx3) > 1e-9 || Math.abs(dy3) > 1e-9) {
    const den = dx1 * dy2 - dx2 * dy1;
    g = (dx3 * dy2 - dx2 * dy3) / den;
    h = (dx1 * dy3 - dx3 * dy1) / den;
  }
  return {
    a: x1 - x0 + g * x1, b: x3 - x0 + h * x3, c: x0,
    d: y1 - y0 + g * y1, e: y3 - y0 + h * y3, f: y0, g, h,
  };
}
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
function warpSize(P) {
  const fw = photo.full.w, fh = photo.full.h;
  const q = P.pts.map(([x, y]) => [x * fw, y * fh]);
  let W = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), H = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  if (P.size && P.size[0] > 0 && P.size[1] > 0) {
    let A = P.size[0] / P.size[1];
    if ((W >= H) !== (A >= 1)) A = 1 / A;   // la misura più lunga va sul lato più lungo
    const area = W * H; W = Math.sqrt(area * A); H = W / A;
  }
  return { q, W: Math.max(16, Math.round(W)), H: Math.max(16, Math.round(H)) };
}
function buildWarpBase(P) {
  const { q, W, H } = warpSize(P);
  const Hm = squareToQuad(q);
  const prevSrc = photo.prev, sp = prevSrc.w / photo.full.w;
  const s = Math.min(1, PREVIEW_EDGE / Math.max(W, H));
  const pw = Math.max(1, Math.round(W * s)), ph = Math.max(1, Math.round(H * s));
  const data = new Float32Array(pw * ph * 3);
  for (let y = 0; y < ph; y++) {
    const v = (y + 0.5) / ph;
    for (let x = 0; x < pw; x++) {
      const u = (x + 0.5) / pw;
      const z = Hm.g * u + Hm.h * v + 1;
      const sx = (Hm.a * u + Hm.b * v + Hm.c) / z, sy = (Hm.d * u + Hm.e * v + Hm.f) / z;
      bilinearAdd(prevSrc, sx * sp, sy * sp, 1, data, (y * pw + x) * 3);
    }
  }
  const prev = { w: pw, h: ph, data };
  const draft = makePreview({ ...prev, scale: 1 }, Math.max(pw, ph) / 2);
  return { w: W, h: H, H: Hm, prev, draft, key: JSON.stringify(P) };
}
// Immagine base attualmente mostrata.
function activeBase() {
  const P = state.geo.persp;
  if (perspEdit || !P) return srcBase;
  if (!warpBase || warpBase.key !== JSON.stringify(P)) warpBase = buildWarpBase(P);
  return warpBase;
}
// Geometria con cui si disegna: durante la scelta degli angoli si mostra l'originale intero, senza raddrizzare.
const viewGeo = () => (perspEdit ? { ...state.geo, angle: 0, crop: { ...FULL_CROP } } : state.geo);
// Coordinate pixel dell'immagine base → pixel dell'originale.
function baseToSource(b, bx, by) {
  if (!b.H) return [bx, by];
  const u = bx / b.w, v = by / b.h, M = b.H;
  const z = M.g * u + M.h * v + 1;
  return [(M.a * u + M.b * v + M.c) / z, (M.d * u + M.e * v + M.f) / z];
}

// ---------- Elaborazione colore ----------
const K_TEMP = 1.2 / 100, K_TINT = 0.8 / 100;
function gainsFor(adj) {
  const r = 2 ** (K_TEMP * adj.temp), b = 2 ** (-K_TEMP * adj.temp), g = 2 ** (-K_TINT * adj.tint);
  const e = 2 ** adj.exposure / (0.2126 * r + 0.7152 * g + 0.0722 * b);
  return [r * e, g * e, b * e];
}

function monotoneSpline(xs, ys) {
  const n = xs.length, d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  return (x) => {
    let i = 0;
    while (i < n - 2 && x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
  };
}

const lutCache = new Map();
// Curva di base del profilo "Fotocamera" (spazio sRGB). Ricavata confrontando la decodifica RAW
// con i JPEG generati dalla Sony α7 II sugli stessi scatti: neri più profondi e luci più brillanti.
const LOOK_X = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
const LOOK_Y = [0, 0.04, 0.09, 0.165, 0.255, 0.39, 0.565, 0.745, 0.87, 0.955, 1];
let lookCurve = null;
function toneLUT(adj) {
  const look = adj.look !== 0;
  const key = [adj.contrast, adj.highlights, adj.shadows, adj.whites, adj.blacks, look].join(',');
  let lut = lutCache.get(key);
  if (lut) return lut;
  const c = adj.contrast / 100, hl = adj.highlights / 100, sh = adj.shadows / 100, w = adj.whites / 100, bl = adj.blacks / 100;
  const bp = -bl * 0.08, wp = 1 - w * 0.2;
  const xs = [0, 0.25, 0.5, 0.75, 1, 1.6];
  const ys = [0, 0.25 + sh * 0.13 - c * 0.1, 0.5 + sh * 0.04 + hl * 0.04, 0.75 + hl * 0.1 + c * 0.1, 1 + Math.min(0, hl) * 0.12, 1];
  for (let i = 1; i < ys.length; i++) ys[i] = Math.min(1, Math.max(ys[i], ys[i - 1] + (i < 5 ? 0.002 : 0)));
  const f = monotoneSpline(xs, ys);
  lut = new Uint8Array(LUT_SIZE);
  for (let i = 0; i < LUT_SIZE; i++) {
    const v = i / LUT_SCALE;
    let p = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    p = (p - bp) / (wp - bp);
    let y = p <= 0 ? 0 : p >= 1.6 ? 1 : f(p);
    if (look) { lookCurve = lookCurve || monotoneSpline(LOOK_X, LOOK_Y); y = y <= 0 ? 0 : y >= 1 ? 1 : lookCurve(y); }
    lut[i] = y <= 0 ? 0 : y >= 1 ? 255 : Math.round(y * 255);
  }
  if (lutCache.size > 40) lutCache.clear();
  lutCache.set(key, lut);
  return lut;
}

// ---------- Zone locali ----------
// Precalcola le zone per un'immagine base di dimensioni W × H.
function compileMasks(local, W, H) {
  return local.filter((m) => m.ev !== 0 || local.indexOf(m) === selMask).map((m) => {
    if (m.type === 'lin') {
      const ax = (m.x1 - m.x0) * W, ay = (m.y1 - m.y0) * H, L2 = Math.max(1e-9, ax * ax + ay * ay);
      return { lin: true, ev: m.ev, x0: m.x0, y0: m.y0, kx: ax * W / L2, ky: ay * H / L2, src: m };
    }
    return { lin: false, ev: m.ev, cx: m.cx, cy: m.cy, irx: 1 / Math.max(1e-6, m.rx), iry: 1 / Math.max(1e-6, m.ry),
      inner: 1 - clamp(m.feather, 0, 1), invert: !!m.invert, src: m };
  });
}
// Peso (0…1) della zona nel punto (u, v) normalizzato.
function maskWeight(c, u, v) {
  let w;
  if (c.lin) {
    const t = (u - c.x0) * c.kx + (v - c.y0) * c.ky;
    w = t <= 0 ? 1 : t >= 1 ? 0 : 1 - t * t * (3 - 2 * t);
  } else {
    const dx = (u - c.cx) * c.irx, dy = (v - c.cy) * c.iry;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d <= c.inner) w = 1;
    else if (d >= 1) w = 0;
    else { const t = (d - c.inner) / (1 - c.inner); w = 1 - t * t * (3 - 2 * t); }
    if (c.invert) w = 1 - w;
  }
  return w;
}

// Elabora n pixel di `src` (RGB lineare, da offset) in `out` (RGBA 8 bit).
// loc (facoltativo): { masks, u, v, overlay } con u/v = coordinate normalizzate di ciascun pixel (Float32Array).
function processPixels(src, offset, n, norm, adj, out, loc) {
  const lut = toneLUT(adj);
  const [gr, gg, gb] = gainsFor(adj).map((x) => x * norm * LUT_SCALE);
  const sat = adj.saturation / 100, vib = adj.vibrance / 100 * 0.8;
  const doSat = sat !== 0 || vib !== 0;
  const MAX = LUT_SIZE - 1;
  const masks = loc && loc.masks.length ? loc.masks : null, ov = loc && loc.overlay;
  for (let i = 0, j = offset, k = 0; i < n; i++, j += 3, k += 4) {
    let r = src[j] * gr, g = src[j + 1] * gg, b = src[j + 2] * gb;
    if (masks) {
      const u = loc.u[i], v = loc.v[i];
      let e = 0;
      for (let q = 0; q < masks.length; q++) e += masks[q].ev * maskWeight(masks[q], u, v);
      if (e !== 0) { const f = Math.pow(2, e); r *= f; g *= f; b *= f; }
    }
    if (doSat) {
      const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const s = mx > 0 ? (mx - mn) / mx : 0;
      const f = 1 + sat + vib * (1 - s) * (1 - s);
      r = L + (r - L) * f; g = L + (g - L) * f; b = L + (b - L) * f;
      if (r < 0) r = 0; if (g < 0) g = 0; if (b < 0) b = 0;
    }
    let R = lut[r < MAX ? r | 0 : MAX], G = lut[g < MAX ? g | 0 : MAX], B = lut[b < MAX ? b | 0 : MAX];
    if (ov) {
      const w = maskWeight(ov, loc.u[i], loc.v[i]) * 0.55;
      R = R + (235 - R) * w; G = G * (1 - w); B = B * (1 - w);
    }
    out[k] = R; out[k + 1] = G; out[k + 2] = B; out[k + 3] = 255;
  }
}
// Elabora un'intera immagine (anteprima) riga per riga, con le zone locali.
function processImage(img, adj, local, out) {
  const { w, h, data } = img;
  const masks = local.length ? compileMasks(local, w, h) : [];
  const overlay = showMask && !showBefore && mode === 'zones' && state.local[selMask] ? compileMasks([state.local[selMask]], w, h)[0] : null;
  if (!masks.length && !overlay) { processPixels(data, 0, w * h, 1, adj, out); return; }
  const u = new Float32Array(w), v = new Float32Array(w);
  for (let x = 0; x < w; x++) u[x] = (x + 0.5) / w;
  const loc = { masks, u, v, overlay };
  for (let y = 0; y < h; y++) {
    v.fill((y + 0.5) / h);
    processPixels(data, y * w * 3, w, 1, adj, out.subarray(y * w * 4, (y + 1) * w * 4), loc);
  }
}
const currentAdj = () => (showBefore ? DEFAULT_ADJ : state.adj);
const currentLocal = () => (showBefore ? [] : state.local);

// ---------- Geometria ----------
const frameDims = (iw, ih, geo) => (geo.rot90 % 2 ? [ih, iw] : [iw, ih]);
function coverScale(W, H, deg) {
  const a = Math.abs(deg * Math.PI / 180), c = Math.cos(a), s = Math.sin(a);
  return Math.max((W * c + H * s) / W, (W * s + H * c) / H);
}
// Matrice: coordinate immagine base (origine al centro) → coordinate fotogramma.
function frameMatrix(iw, ih, geo) {
  const [W, H] = frameDims(iw, ih, geo);
  const s = coverScale(W, H, geo.angle);
  let m = new DOMMatrix().translate(W / 2, H / 2).rotate(geo.angle).scale(s, s);
  if (geo.flip) m = m.scale(-1, 1);
  return m.rotate(geo.rot90 * 90);
}
function drawFrame(ctx, srcCanvas, iw, ih, geo) {
  const m = frameMatrix(iw, ih, geo);
  ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, -iw / 2, -ih / 2, iw, ih);
}
// Canvas ↔ immagine base (pixel)
function canvasToBase(p) {
  const { k, ox, oy, iw, ih } = viewMap;
  const q = frameMatrix(iw, ih, viewGeo()).inverse().transformPoint(new DOMPoint((p.x - ox) / k, (p.y - oy) / k));
  return { x: q.x + iw / 2, y: q.y + ih / 2 };
}
function baseToCanvas(x, y) {
  const { k, ox, oy, iw, ih } = viewMap;
  const q = frameMatrix(iw, ih, viewGeo()).transformPoint(new DOMPoint(x - iw / 2, y - ih / 2));
  return { x: ox + q.x * k, y: oy + q.y * k };
}

// ---------- Disegno ----------
function invalidate(colors) {
  if (colors) needProcess = true;
  if (!rafId) rafId = requestAnimationFrame(render);
}
function ensureCanvases(b) {
  if (proc.width !== b.prev.w || proc.height !== b.prev.h || !previewRGBA) {
    proc.width = b.prev.w; proc.height = b.prev.h;
    previewRGBA = pctx.createImageData(proc.width, proc.height);
    needProcess = true;
  }
  if (procD.width !== b.draft.w || procD.height !== b.draft.h || !draftRGBA) {
    procD.width = b.draft.w; procD.height = b.draft.h;
    draftRGBA = pctxD.createImageData(procD.width, procD.height);
    needProcess = true;
  }
}
let lastBase = null;
function render() {
  rafId = 0;
  if (photo) {
    const b = activeBase();
    if (b !== lastBase) { lastBase = b; needProcess = true; zoomTile = null; }
    ensureCanvases(b);
    if (needProcess) {
      const adj = currentAdj(), local = currentLocal();
      if (interacting) {
        processImage(b.draft, adj, local, draftRGBA.data);
        pctxD.putImageData(draftRGBA, 0, 0);
        drawHistogram(draftRGBA.data);
        shown = procD;
      } else {
        processImage(b.prev, adj, local, previewRGBA.data);
        pctx.putImageData(previewRGBA, 0, 0);
        drawHistogram(previewRGBA.data);
        shown = proc;
      }
      needProcess = false;
    }
  }
  draw();
}

const hctx = $('#histo').getContext('2d');
function drawHistogram(px) {
  const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const n = px.length;
  const step = Math.max(1, Math.floor(n / 4 / 600000)) * 4;
  for (let i = 0; i < n; i += step) { bins[0][px[i]]++; bins[1][px[i + 1]]++; bins[2][px[i + 2]]++; }
  const total = n / step;
  const lo = (bins[0][0] + bins[1][0] + bins[2][0]) / (3 * total), hi = (bins[0][255] + bins[1][255] + bins[2][255]) / (3 * total);
  $('#clipLo').classList.toggle('on', lo > 0.004);
  $('#clipHi').classList.toggle('on', hi > 0.002);
  const c = $('#histo'), W = c.width, H = c.height;
  hctx.clearRect(0, 0, W, H);
  let max = 1;
  for (const b of bins) for (let i = 1; i < 255; i++) max = Math.max(max, b[i]);
  const cols = ['rgba(255,80,70,0.75)', 'rgba(90,210,100,0.75)', 'rgba(80,140,255,0.75)'];
  hctx.globalCompositeOperation = 'lighter';
  bins.forEach((b, ci) => {
    hctx.fillStyle = cols[ci];
    hctx.beginPath(); hctx.moveTo(0, H);
    for (let i = 0; i < 256; i++) hctx.lineTo(i / 255 * W, H - Math.min(1, Math.sqrt(b[i] / max)) * (H - 6));
    hctx.lineTo(W, H); hctx.closePath(); hctx.fill();
  });
  hctx.globalCompositeOperation = 'source-over';
}


function draw() {
  const dpr = window.devicePixelRatio || 1;
  const rect = view.getBoundingClientRect();
  const cw = Math.round(rect.width * dpr), ch = Math.round(rect.height * dpr);
  if (view.width !== cw || view.height !== ch) { view.width = cw; view.height = ch; }
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.clearRect(0, 0, cw, ch);
  if (!photo) return;
  const b = activeBase(), geo = viewGeo();
  // Tutte le coordinate del fotogramma sono in pixel dell'immagine base a piena risoluzione.
  const iw = b.w, ih = b.h;
  const [W, H] = frameDims(iw, ih, geo);
  const full = cropMode || perspEdit;
  const region = full ? FULL_CROP : geo.crop;
  const rw = region.w * W, rh = region.h * H;
  let k, ox, oy;
  if (zoom && !full) {
    k = zoom.level;
    const hx = cw / (2 * k), hy = ch / (2 * k);
    const x0 = region.x * W, y0 = region.y * H;
    zoom.cx = rw <= 2 * hx ? x0 + rw / 2 : clamp(zoom.cx, x0 + hx, x0 + rw - hx);
    zoom.cy = rh <= 2 * hy ? y0 + rh / 2 : clamp(zoom.cy, y0 + hy, y0 + rh - hy);
    ox = cw / 2 - zoom.cx * k; oy = ch / 2 - zoom.cy * k;
  } else {
    const pad = (full ? 36 : 18) * dpr;
    k = Math.max(1e-4, Math.min((cw - 2 * pad) / rw, (ch - 2 * pad) / rh));
    ox = (cw - rw * k) / 2 - region.x * W * k; oy = (ch - rh * k) / 2 - region.y * H * k;
  }
  viewMap = { k, ox, oy, W, H, dpr, iw, ih, cw, ch };

  vctx.save();
  vctx.translate(ox, oy); vctx.scale(k, k);
  vctx.beginPath();
  vctx.rect(region.x * W, region.y * H, rw, rh);
  vctx.clip();
  vctx.save();
  drawFrame(vctx, shown, iw, ih, geo);  // anteprima stirata alle dimensioni piene
  vctx.restore();
  if (zoom && !full) {
    const vis = visibleBaseRect();
    const fresh = zoomTile && zoomTile.key === tileKey();
    if (fresh) {
      const m = frameMatrix(iw, ih, geo);
      vctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      vctx.imageSmoothingEnabled = k < 1;
      vctx.drawImage(zoomTile.canvas, zoomTile.x - iw / 2, zoomTile.y - ih / 2);
    }
    if (!fresh || !covers(zoomTile, vis)) scheduleTile();
  }
  vctx.restore();
  if (perspEdit) drawPerspOverlay();
  else if (cropMode) drawCropOverlay();
  else if (mode === 'zones') drawMaskHandles();
  if (graySel) {
    const x = Math.min(graySel.a.x, graySel.b.x), y = Math.min(graySel.a.y, graySel.b.y);
    const w = Math.abs(graySel.a.x - graySel.b.x), h = Math.abs(graySel.a.y - graySel.b.y);
    vctx.save();
    vctx.lineWidth = 2 * dpr;
    vctx.strokeStyle = '#000'; vctx.strokeRect(x, y, w, h);
    vctx.setLineDash([6 * dpr, 4 * dpr]); vctx.strokeStyle = '#e8c27a'; vctx.strokeRect(x, y, w, h);
    vctx.restore();
  }
}

function handle(ctx, x, y, r, filled, dpr) {
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = filled ? '#fff' : 'rgba(0,0,0,0.35)';
  ctx.fill();
  ctx.lineWidth = 2 * dpr; ctx.strokeStyle = filled ? '#111' : '#fff'; ctx.stroke();
}

// ---------- Zoom al 100%: la parte visibile viene elaborata dal file originale ----------
const tileKey = () => JSON.stringify([currentAdj(), currentLocal(), state.geo.persp, showMask && mode === 'zones' ? selMask : -1]);
const covers = (t, r) => t && r && t.x <= r.x && t.y <= r.y && t.x + t.w >= r.x + r.w && t.y + t.h >= r.y + r.h;
function visibleBaseRect() {
  const { k, ox, oy, iw, ih, cw, ch } = viewMap;
  const m = frameMatrix(iw, ih, viewGeo()).inverse();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [px, py] of [[0, 0], [cw, 0], [0, ch], [cw, ch]]) {
    const q = m.transformPoint(new DOMPoint((px - ox) / k, (py - oy) / k));
    x0 = Math.min(x0, q.x + iw / 2); x1 = Math.max(x1, q.x + iw / 2);
    y0 = Math.min(y0, q.y + ih / 2); y1 = Math.max(y1, q.y + ih / 2);
  }
  x0 = clamp(Math.floor(x0) - 2, 0, iw); y0 = clamp(Math.floor(y0) - 2, 0, ih);
  x1 = clamp(Math.ceil(x1) + 2, 0, iw); y1 = clamp(Math.ceil(y1) + 2, 0, ih);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function scheduleTile() {
  clearTimeout(tileTimer);
  tileTimer = setTimeout(renderTile, pan ? 250 : 60);
}
// Riga di pixel lineari dell'immagine base a piena risoluzione (con prospettiva, se c'è).
function baseRow(b, x0, y, n, out) {
  const full = photo.full;
  if (!b.H) {
    const d = full.data, inv = 1 / 65535;
    for (let i = 0, j = (y * full.w + x0) * 3; i < n * 3; i++) out[i] = d[j + i] * inv;
    return;
  }
  out.fill(0, 0, n * 3);
  const img = { w: full.w, h: full.h, data: full.data };
  for (let i = 0; i < n; i++) {
    const [sx, sy] = baseToSource(b, x0 + i + 0.5, y + 0.5);
    bilinearAdd(img, sx, sy, 1 / 65535, out, i * 3);
  }
}
function renderTile() {
  if (!photo || !zoom || cropMode || perspEdit || !viewMap) return;
  const b = activeBase();
  const r = visibleBaseRect();
  if (r.w < 1 || r.h < 1) return;
  const mx = Math.round(r.w * 0.25), my = Math.round(r.h * 0.25);
  const x = Math.max(0, r.x - mx), y = Math.max(0, r.y - my);
  const w = Math.min(b.w, r.x + r.w + mx) - x, h = Math.min(b.h, r.y + r.h + my) - y;
  const adj = currentAdj(), local = currentLocal();
  const c = zoomTile && zoomTile.canvas.width === w && zoomTile.canvas.height === h ? zoomTile.canvas : document.createElement('canvas');
  c.width = w; c.height = h;
  const cx = c.getContext('2d');
  const id = cx.createImageData(w, h);
  const row = new Float32Array(w * 3), u = new Float32Array(w), v = new Float32Array(w);
  for (let i = 0; i < w; i++) u[i] = (x + i + 0.5) / b.w;
  const masks = compileMasks(local, b.w, b.h);
  const overlay = showMask && mode === 'zones' && state.local[selMask] ? compileMasks([state.local[selMask]], b.w, b.h)[0] : null;
  const loc = masks.length || overlay ? { masks, u, v, overlay } : null;
  for (let j = 0; j < h; j++) {
    baseRow(b, x, y + j, w, row);
    if (loc) v.fill((y + j + 0.5) / b.h);
    processPixels(row, 0, w, 1, adj, id.data.subarray(j * w * 4, (j + 1) * w * 4), loc);
  }
  cx.putImageData(id, 0, 0);
  zoomTile = { canvas: c, x, y, w, h, key: tileKey() };
  draw();
}
function setZoom(level, at) {
  if (!photo || (level && !viewMap)) return;
  if (level && (cropMode || perspEdit)) return;
  if (!level) { zoom = null; zoomTile = null; }
  else {
    const { k, ox, oy, cw, ch } = viewMap;
    const p = at || { x: cw / 2, y: ch / 2 };
    const fx = (p.x - ox) / k, fy = (p.y - oy) / k;
    zoom = { level, cx: fx + (cw / 2 - p.x) / level, cy: fy + (ch / 2 - p.y) / level };
  }
  $('#btnZoom').textContent = zoom ? 'Zoom ' + zoom.level * 100 + '%' : 'Zoom: adatta';
  $('#btnZoom').setAttribute('aria-pressed', !!zoom);
  $('#stage').classList.toggle('zoomed', !!zoom);
  invalidate(false);
}

// ---------- Ritaglio ----------
function cropRectPx() {
  const { k, ox, oy, W, H } = viewMap, c = state.geo.crop;
  return { x: ox + c.x * W * k, y: oy + c.y * H * k, w: c.w * W * k, h: c.h * H * k };
}
function drawCropOverlay() {
  const { k, ox, oy, W, H, dpr } = viewMap;
  const r = cropRectPx();
  const ctx = vctx;
  ctx.save();
  ctx.fillStyle = 'rgba(20,20,20,0.62)';
  ctx.beginPath();
  ctx.rect(ox, oy, W * k, H * k);
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.fill('evenodd');
  const n = angleSlider.dragging ? 9 : 3;
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 1 * dpr;
  ctx.beginPath();
  for (let i = 1; i < n; i++) {
    const x = Math.round(r.x + r.w * i / n) + 0.5, y = Math.round(r.y + r.h * i / n) + 0.5;
    ctx.moveTo(x, r.y); ctx.lineTo(x, r.y + r.h);
    ctx.moveTo(r.x, y); ctx.lineTo(r.x + r.w, y);
  }
  ctx.stroke();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.5 * dpr;
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  const L = Math.min(26 * dpr, r.w / 3, r.h / 3), T = 4 * dpr;
  ctx.fillStyle = '#fff';
  const corners = [[r.x, r.y, 1, 1], [r.x + r.w, r.y, -1, 1], [r.x, r.y + r.h, 1, -1], [r.x + r.w, r.y + r.h, -1, -1]];
  for (const [x, y, sx, sy] of corners) {
    ctx.fillRect(sx > 0 ? x - T : x - L, sy > 0 ? y - T : y, L + T, T);
    ctx.fillRect(sx > 0 ? x - T : x, sy > 0 ? y - T : y - L, T, L + T);
  }
  const mid = [[r.x + r.w / 2, r.y, 'h'], [r.x + r.w / 2, r.y + r.h, 'h'], [r.x, r.y + r.h / 2, 'v'], [r.x + r.w, r.y + r.h / 2, 'v']];
  for (const [x, y, o] of mid) {
    if (o === 'h') ctx.fillRect(x - L / 2, y - T / 2, L, T);
    else ctx.fillRect(x - T / 2, y - L / 2, T, L);
  }
  ctx.restore();
}
function cropHitTest(p, coarse) {
  const r = cropRectPx(), tol = (coarse ? 30 : 18) * viewMap.dpr;
  const nearL = Math.abs(p.x - r.x) < tol, nearR = Math.abs(p.x - (r.x + r.w)) < tol;
  const nearT = Math.abs(p.y - r.y) < tol, nearB = Math.abs(p.y - (r.y + r.h)) < tol;
  const inX = p.x > r.x - tol && p.x < r.x + r.w + tol, inY = p.y > r.y - tol && p.y < r.y + r.h + tol;
  if (!inX || !inY) return null;
  const v = nearT ? 'n' : nearB ? 's' : '', h = nearL ? 'w' : nearR ? 'e' : '';
  if (v || h) return v + h;
  if (p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h) return 'move';
  return null;
}
const CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', move: 'move' };

function applyCropDrag(p) {
  const { k, W, H } = viewMap;
  const dx = (p.x - drag.start.x) / (W * k), dy = (p.y - drag.start.y) / (H * k);
  const c0 = drag.crop, hit = drag.hit, MIN = 0.03;
  if (hit === 'move') {
    state.geo.crop = { ...c0, x: clamp(c0.x + dx, 0, 1 - c0.w), y: clamp(c0.y + dy, 0, 1 - c0.h) };
    return;
  }
  let l = c0.x, t = c0.y, r = c0.x + c0.w, b = c0.y + c0.h;
  if (hit.includes('w')) l = clamp(l + dx, 0, r - MIN);
  if (hit.includes('e')) r = clamp(r + dx, l + MIN, 1);
  if (hit.includes('n')) t = clamp(t + dy, 0, b - MIN);
  if (hit.includes('s')) b = clamp(b + dy, t + MIN, 1);
  const A = state.geo.aspect;
  if (A) {
    const a = A * H / W;
    if (hit.length === 2) {
      const ax = hit.includes('w') ? c0.x + c0.w : c0.x, ay = hit.includes('n') ? c0.y + c0.h : c0.y;
      let w = r - l, h = b - t;
      if (w / h > a) w = h * a; else h = w / a;
      const maxW = hit.includes('w') ? ax : 1 - ax, maxH = hit.includes('n') ? ay : 1 - ay;
      if (w > maxW) { w = maxW; h = w / a; }
      if (h > maxH) { h = maxH; w = h * a; }
      l = hit.includes('w') ? ax - w : ax; r = l + w;
      t = hit.includes('n') ? ay - h : ay; b = t + h;
    } else if (hit === 'e' || hit === 'w') {
      let w = r - l, h = w / a;
      const cy = c0.y + c0.h / 2, maxH = 2 * Math.min(cy, 1 - cy);
      if (h > maxH) { h = maxH; w = h * a; if (hit === 'w') l = r - w; else r = l + w; }
      t = cy - h / 2; b = cy + h / 2;
    } else {
      let h = b - t, w = h * a;
      const cx = c0.x + c0.w / 2, maxW = 2 * Math.min(cx, 1 - cx);
      if (w > maxW) { w = maxW; h = w / a; if (hit === 'n') t = b - h; else b = t + h; }
      l = cx - w / 2; r = cx + w / 2;
    }
  }
  state.geo.crop = { x: l, y: t, w: r - l, h: b - t };
}
function baseFrameDims() { const b = activeBase(); return frameDims(b.w, b.h, state.geo); }
function fitAspect(A) {
  state.geo.aspect = A;
  if (!A) return;
  const [W, H] = baseFrameDims();
  const a = A * H / W;
  let w = 1, h = 1 / a;
  if (h > 1) { h = 1; w = a; }
  state.geo.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

// ---------- Prospettiva: interfaccia ----------
function dimsFromName(name) {
  const m = name.match(/(\d+(?:[.,]\d+)?)\s*[x×]\s*(\d+(?:[.,]\d+)?)/i);
  return m ? [m[1].replace(',', '.'), m[2].replace(',', '.')] : ['', ''];
}
function startPersp() {
  if (!photo) return;
  setPicking(false); setZoom(null);
  const P = state.geo.persp;
  const d = 0.08;
  perspEdit = { pts: P ? clone(P.pts) : [[d, d], [1 - d, d], [1 - d, 1 - d], [d, 1 - d]] };
  const [L, A] = P && P.size ? P.size.map(String) : dimsFromName(photo.name);
  $('#pL').value = L; $('#pA').value = A;
  syncUI(); invalidate(true);
}
function endPersp(apply) {
  if (!perspEdit) return;
  if (apply) {
    const L = parseFloat($('#pL').value.replace(',', '.')), A = parseFloat($('#pA').value.replace(',', '.'));
    state.geo.persp = { pts: perspEdit.pts, size: L > 0 && A > 0 ? [L, A] : null };
    state.geo.crop = { ...FULL_CROP }; state.geo.angle = 0; state.geo.aspect = null;
  }
  perspEdit = null;
  if (apply) { commit(); toast('Prospettiva corretta. Ora puoi rifinire il ritaglio.'); }
  syncUI(); invalidate(true);
}
function perspPointsCanvas() {
  const fw = photo.full.w, fh = photo.full.h;
  return perspEdit.pts.map(([x, y]) => baseToCanvas(x * fw, y * fh));
}
function drawPerspOverlay() {
  const { k, ox, oy, W, H, dpr } = viewMap;
  const P = perspPointsCanvas();
  const ctx = vctx;
  ctx.save();
  ctx.fillStyle = 'rgba(20,20,20,0.5)';
  ctx.beginPath();
  ctx.rect(ox, oy, W * k, H * k);
  ctx.moveTo(P[0].x, P[0].y); for (let i = 1; i < 4; i++) ctx.lineTo(P[i].x, P[i].y); ctx.closePath();
  ctx.fill('evenodd');
  // griglia prospettica 4×4 dentro il quadrilatero
  const Hm = squareToQuad(P.map((p) => [p.x, p.y]));
  const at = (u, v) => { const z = Hm.g * u + Hm.h * v + 1; return [(Hm.a * u + Hm.b * v + Hm.c) / z, (Hm.d * u + Hm.e * v + Hm.f) / z]; };
  ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1 * dpr;
  ctx.beginPath();
  for (let i = 1; i < 4; i++) {
    const t = i / 4;
    let a = at(t, 0), b = at(t, 1); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    a = at(0, t); b = at(1, t); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
  }
  ctx.stroke();
  ctx.strokeStyle = '#e8c27a'; ctx.lineWidth = 2 * dpr;
  ctx.beginPath(); ctx.moveTo(P[0].x, P[0].y); for (let i = 1; i < 4; i++) ctx.lineTo(P[i].x, P[i].y); ctx.closePath(); ctx.stroke();
  P.forEach((p) => handle(ctx, p.x, p.y, 9 * dpr, true, dpr));
  // lente d'ingrandimento sull'angolo trascinato
  if (drag && drag.kind === 'persp') {
    const p = P[drag.i], R = 70 * dpr, M = 4;
    let lx = p.x + (p.x < viewMap.cw / 2 ? 1 : -1) * (R + 30 * dpr), ly = p.y + (p.y < viewMap.ch / 2 ? 1 : -1) * (R + 30 * dpr);
    lx = clamp(lx, R + 4, viewMap.cw - R - 4); ly = clamp(ly, R + 4, viewMap.ch - R - 4);
    ctx.save();
    ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.clip();
    ctx.fillStyle = '#000'; ctx.fillRect(lx - R, ly - R, 2 * R, 2 * R);
    ctx.translate(lx, ly); ctx.scale(M, M); ctx.translate(-p.x, -p.y);
    ctx.translate(ox, oy); ctx.scale(k, k);
    drawFrame(ctx, shown, viewMap.iw, viewMap.ih, viewGeo());
    ctx.restore();
    ctx.strokeStyle = '#e8c27a'; ctx.lineWidth = 3 * dpr;
    ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = '#ff3b30'; ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath(); ctx.moveTo(lx - 14 * dpr, ly); ctx.lineTo(lx + 14 * dpr, ly); ctx.moveTo(lx, ly - 14 * dpr); ctx.lineTo(lx, ly + 14 * dpr); ctx.stroke();
  }
  ctx.restore();
}

// ---------- Zone: interfaccia ----------
function addMask(type) {
  if (!photo) return;
  const b = activeBase();
  // posizioni iniziali pensate sull'inquadratura visibile (ritaglio compreso)
  const { W, H } = viewMap, c = state.geo.crop;
  const m = frameMatrix(b.w, b.h, state.geo).inverse();
  const toBase = (fx, fy) => { const q = m.transformPoint(new DOMPoint(fx * W, fy * H)); return [(q.x + b.w / 2) / b.w, (q.y + b.h / 2) / b.h]; };
  let mk;
  if (type === 'lin') {
    const [x0, y0] = toBase(c.x + c.w / 2, c.y);
    const [x1, y1] = toBase(c.x + c.w / 2, c.y + c.h * 0.5);
    mk = { type: 'lin', x0, y0, x1, y1, ev: 0.7 };
  } else {
    const [cx, cy] = toBase(c.x + c.w / 2, c.y + c.h / 2);
    const r = Math.min(c.w * W, c.h * H) * 0.3; // in pixel
    mk = { type: 'rad', cx, cy, rx: r / b.w, ry: r / b.h, feather: 0.5, invert: false, ev: 0.7 };
  }
  state.local.push(mk);
  selMask = state.local.length - 1;
  commit(); syncUI(); invalidate(true);
}
function maskCanvasPts(m) {
  const b = activeBase();
  if (m.type === 'lin') return { p0: baseToCanvas(m.x0 * b.w, m.y0 * b.h), p1: baseToCanvas(m.x1 * b.w, m.y1 * b.h) };
  return {
    c: baseToCanvas(m.cx * b.w, m.cy * b.h),
    ex: baseToCanvas((m.cx + m.rx) * b.w, m.cy * b.h),
    ey: baseToCanvas(m.cx * b.w, (m.cy + m.ry) * b.h),
  };
}
function drawMaskHandles() {
  const m = state.local[selMask];
  if (!m) return;
  const { dpr, cw, ch } = viewMap;
  const ctx = vctx;
  ctx.save();
  if (m.type === 'lin') {
    const { p0, p1 } = maskCanvasPts(m);
    const dx = p1.x - p0.x, dy = p1.y - p0.y, len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len * 4000, ny = dx / len * 4000;
    ctx.lineWidth = 1.5 * dpr;
    ctx.strokeStyle = '#fff';
    ctx.beginPath(); ctx.moveTo(p0.x - nx, p0.y - ny); ctx.lineTo(p0.x + nx, p0.y + ny); ctx.stroke();
    ctx.setLineDash([8 * dpr, 6 * dpr]);
    ctx.beginPath(); ctx.moveTo(p1.x - nx, p1.y - ny); ctx.lineTo(p1.x + nx, p1.y + ny); ctx.stroke();
    const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.beginPath(); ctx.moveTo(mx - nx, my - ny); ctx.lineTo(mx + nx, my + ny); ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = '#e8c27a'; ctx.lineWidth = 2 * dpr;
    ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
    handle(ctx, p0.x, p0.y, 10 * dpr, true, dpr);
    handle(ctx, p1.x, p1.y, 10 * dpr, false, dpr);
  } else {
    const b = activeBase();
    // l'ellisse è definita sull'immagine base: la disegno con la stessa trasformazione dell'immagine
    const path = (scale) => {
      ctx.save();
      const { k, ox, oy, iw, ih } = viewMap;
      const M = frameMatrix(iw, ih, viewGeo());
      ctx.translate(ox, oy); ctx.scale(k, k); ctx.transform(M.a, M.b, M.c, M.d, M.e, M.f);
      ctx.beginPath();
      ctx.ellipse(m.cx * b.w - iw / 2, m.cy * b.h - ih / 2, Math.max(1, m.rx * b.w * scale), Math.max(1, m.ry * b.h * scale), 0, 0, Math.PI * 2);
      ctx.restore();
    };
    ctx.lineWidth = 2 * dpr; ctx.strokeStyle = '#fff';
    path(1); ctx.stroke();
    ctx.setLineDash([8 * dpr, 6 * dpr]); ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    path(1 - m.feather); ctx.stroke();
    ctx.setLineDash([]);
    const { c, ex, ey } = maskCanvasPts(m);
    handle(ctx, c.x, c.y, 10 * dpr, true, dpr);
    handle(ctx, ex.x, ex.y, 8 * dpr, false, dpr);
    handle(ctx, ey.x, ey.y, 8 * dpr, false, dpr);
  }
  ctx.restore();
}
function maskHitTest(p, coarse) {
  const m = state.local[selMask];
  if (!m) return null;
  const tol = (coarse ? 30 : 16) * viewMap.dpr;
  const near = (q) => Math.hypot(p.x - q.x, p.y - q.y) < tol;
  if (m.type === 'lin') {
    const { p0, p1 } = maskCanvasPts(m);
    if (near(p0)) return 'p0';
    if (near(p1)) return 'p1';
    // vicino alla linea centrale (perpendicolare al segmento) → sposta tutto
    const dx = p1.x - p0.x, dy = p1.y - p0.y, len = Math.hypot(dx, dy) || 1;
    const t = ((p.x - p0.x) * dx + (p.y - p0.y) * dy) / (len * len);
    if (Math.abs(t - 0.5) * len < tol) return 'move';
    return null;
  }
  const { c, ex, ey } = maskCanvasPts(m);
  if (near(ex)) return 'rx';
  if (near(ey)) return 'ry';
  if (near(c)) return 'move';
  const q = canvasToBase(p), b = activeBase();
  const dx = (q.x / b.w - m.cx) / m.rx, dy = (q.y / b.h - m.cy) / m.ry;
  if (dx * dx + dy * dy < 1) return 'move';
  return null;
}
function applyMaskDrag(p) {
  const m = state.local[selMask], b = activeBase(), s = drag.start0;
  const q = canvasToBase(p), q0 = canvasToBase(drag.start);
  const du = (q.x - q0.x) / b.w, dv = (q.y - q0.y) / b.h;
  if (m.type === 'lin') {
    if (drag.hit === 'p0') { m.x0 = s.x0 + du; m.y0 = s.y0 + dv; }
    else if (drag.hit === 'p1') { m.x1 = s.x1 + du; m.y1 = s.y1 + dv; }
    else { m.x0 = s.x0 + du; m.y0 = s.y0 + dv; m.x1 = s.x1 + du; m.y1 = s.y1 + dv; }
  } else if (drag.hit === 'move') { m.cx = s.cx + du; m.cy = s.cy + dv; }
  else if (drag.hit === 'rx') { m.rx = Math.max(0.01, Math.abs(q.x / b.w - m.cx)); }
  else if (drag.hit === 'ry') { m.ry = Math.max(0.01, Math.abs(q.y / b.h - m.cy)); }
}

// ---------- Schede ----------
function setMode(m) {
  if (perspEdit && m !== 'crop') endPersp(false);
  mode = m;
  cropMode = m === 'crop';
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === m));
  $('#tab-adjust').hidden = m !== 'adjust'; $('#tab-zones').hidden = m !== 'zones'; $('#tab-crop').hidden = m !== 'crop';
  if (m !== 'adjust') setPicking(false);
  if (m === 'crop' && zoom) setZoom(null);
  $('#stage').classList.toggle('handles', m !== 'adjust');
  syncUI();
  invalidate(true); // l'evidenziazione della zona dipende dalla scheda
}

// ---------- Puntatore sulla foto ----------
function eventPoint(e) {
  const r = view.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr };
}
function beginDrag(e, d) {
  drag = d;
  view.setPointerCapture(e.pointerId);
  e.preventDefault();
}
view.addEventListener('pointerdown', (e) => {
  if (!photo || !viewMap) return;
  const p = eventPoint(e), coarse = e.pointerType !== 'mouse';
  if (picking === 'white') { pickWhite(p); return; }
  if (picking === 'gray') { graySel = { a: p, b: p }; view.setPointerCapture(e.pointerId); e.preventDefault(); return; }
  if (perspEdit) {
    const P = perspPointsCanvas(), tol = (coarse ? 34 : 22) * viewMap.dpr;
    let best = -1, bd = Infinity;
    P.forEach((q, i) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bd) { bd = d; best = i; } });
    if (bd < tol) { interacting = false; beginDrag(e, { kind: 'persp', i: best }); invalidate(false); }
    return;
  }
  if (mode === 'zones') {
    const hit = maskHitTest(p, coarse);
    if (hit) { interacting = true; beginDrag(e, { kind: 'mask', hit, start: p, start0: clone(state.local[selMask]) }); return; }
  }
  if (cropMode) {
    const hit = cropHitTest(p, coarse);
    if (hit) beginDrag(e, { kind: 'crop', hit, start: p, crop: { ...state.geo.crop } });
    return;
  }
  if (zoom) {
    pan = { start: p, cx: zoom.cx, cy: zoom.cy };
    view.setPointerCapture(e.pointerId);
    $('#stage').classList.add('panning');
    e.preventDefault();
  }
});
view.addEventListener('pointermove', (e) => {
  if (!photo || !viewMap) return;
  const p = eventPoint(e), coarse = e.pointerType !== 'mouse';
  if (graySel) { graySel.b = p; invalidate(false); return; }
  if (pan) {
    zoom.cx = pan.cx - (p.x - pan.start.x) / zoom.level;
    zoom.cy = pan.cy - (p.y - pan.start.y) / zoom.level;
    invalidate(false);
    return;
  }
  if (drag) {
    if (drag.kind === 'crop') { applyCropDrag(p); invalidate(false); }
    else if (drag.kind === 'persp') {
      const q = canvasToBase(p);
      perspEdit.pts[drag.i] = [clamp(q.x / photo.full.w, 0, 1), clamp(q.y / photo.full.h, 0, 1)];
      invalidate(false);
    } else if (drag.kind === 'mask') { applyMaskDrag(p); invalidate(true); }
    return;
  }
  // cursore
  let cur = '';
  if (perspEdit) cur = perspPointsCanvas().some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 22 * viewMap.dpr) ? 'grab' : 'default';
  else if (mode === 'zones' && maskHitTest(p, coarse)) cur = 'grab';
  else if (cropMode) { const h = cropHitTest(p, coarse); cur = h ? CURSORS[h] : 'default'; }
  view.style.cursor = cur;
});
const endDrag = () => {
  if (graySel) { const s = graySel; graySel = null; calibrateGray(s.a, s.b); invalidate(false); return; }
  if (pan) { pan = null; $('#stage').classList.remove('panning'); scheduleTile(); return; }
  if (drag) {
    const k = drag.kind; drag = null;
    if (k === 'mask') { interacting = false; commit(); syncUI(); invalidate(true); }
    else if (k === 'crop') { commit(); invalidate(false); }
    else invalidate(false);
  }
};
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', () => { graySel = null; drag = null; pan = null; interacting = false; invalidate(true); });
view.addEventListener('dblclick', (e) => {
  if (!photo || cropMode || perspEdit || picking) return;
  if (mode === 'zones' && maskHitTest(eventPoint(e), false)) return;
  setZoom(zoom ? null : 1, eventPoint(e));
});

// ---------- Contagocce: bianco neutro e cartoncino grigio 18% ----------
const PICK_HINTS = {
  white: 'Clicca su un punto <b>bianco o grigio</b> della foto · <kbd>Esc</kbd> per annullare',
  gray: 'Trascina un riquadro <b>dentro il cartoncino grigio 18%</b> (o clicca al centro) · <kbd>Esc</kbd> per annullare',
};
function setPicking(m) {
  picking = m || false;
  graySel = null;
  $('#stage').classList.toggle('picking', !!picking);
  $('#pickHint').hidden = !picking;
  if (picking) $('#pickHint').innerHTML = PICK_HINTS[picking];
  $('#btnPicker').setAttribute('aria-pressed', picking === 'white');
  $('#btnGray').setAttribute('aria-pressed', picking === 'gray');
  if (!picking) view.style.cursor = '';
  invalidate(false);
}
// Canvas → coordinate dell'anteprima dell'originale
function canvasToPreview(p) {
  const q = canvasToBase(p);
  const [sx, sy] = baseToSource(activeBase(), q.x, q.y);
  const s = photo.prev.w / photo.full.w;
  return { x: sx * s, y: sy * s };
}
// Media lineare (prima delle regolazioni) dei pixel dell'anteprima nell'area indicata sul canvas.
function sampleArea(a, b, radius) {
  const pw = photo.prev.w, ph = photo.prev.h, d = photo.prev.data;
  const pts = [];
  if (Math.abs(a.x - b.x) < 8 && Math.abs(a.y - b.y) < 8) {
    const c = canvasToPreview(a), cx = Math.round(c.x), cy = Math.round(c.y);
    for (let y = cy - radius; y <= cy + radius; y++) for (let x = cx - radius; x <= cx + radius; x++) pts.push([x, y]);
  } else {
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    const N = 48;
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const c = canvasToPreview({ x: x0 + (x1 - x0) * i / N, y: y0 + (y1 - y0) * j / N });
      pts.push([Math.round(c.x), Math.round(c.y)]);
    }
  }
  let r = 0, g = 0, bl = 0, n = 0, clipped = 0, sumL = 0, sumL2 = 0;
  for (const [x, y] of pts) {
    if (x < 0 || y < 0 || x >= pw || y >= ph) continue;
    const o = (y * pw + x) * 3;
    r += d[o]; g += d[o + 1]; bl += d[o + 2]; n++;
    const L = 0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2];
    sumL += L; sumL2 += L * L;
    if (d[o] > 0.97 || d[o + 1] > 0.97 || d[o + 2] > 0.97) clipped++;
  }
  if (!n) return null;
  const mean = sumL / n, sd = Math.sqrt(Math.max(0, sumL2 / n - mean * mean));
  return { r: r / n, g: g / n, b: bl / n, n, clipped: clipped / n, cv: mean > 0 ? sd / mean : 1 };
}
function neutralWB(s) {
  const temp = Math.log2(s.b / s.r) / (2 * K_TEMP);
  const tint = -Math.log2(Math.sqrt(s.r * s.b) / s.g) / K_TINT;
  state.adj.temp = Math.round(clamp(temp, -100, 100));
  state.adj.tint = Math.round(clamp(tint, -100, 100));
  return Math.abs(temp) > 100 || Math.abs(tint) > 100;
}
function renderSample(s, adj) {
  const out = new Uint8ClampedArray(4);
  processPixels(new Float32Array([s.r, s.g, s.b]), 0, 1, 1, adj, out);
  return [out[0], out[1], out[2]];
}
function pickWhite(p) {
  const s = sampleArea(p, p, 3);
  if (!s) return;
  if (s.r < 1e-4 || s.g < 1e-4 || s.b < 1e-4) { toast('Punto troppo scuro: scegli una zona grigia o bianca più luminosa.'); return; }
  const strong = neutralWB(s);
  setPicking(false);
  commit(); syncUI(); invalidate(true);
  if (s.clipped > 0) toast('Attenzione: il punto scelto è quasi bruciato, il risultato può essere impreciso.', 5000);
  else if (strong) toast('Correzione molto forte: forse il punto scelto non era neutro.', 5000);
  else toast('Colori corretti. Puoi rifinire con Temperatura e Tinta.');
}
// Un cartoncino grigio al 18% di riflettanza deve risultare neutro e, in sRGB, valere 118 su 255.
const GRAY18_TARGET = 118;
function calibrateGray(a, b) {
  const s = sampleArea(a, b, 7);
  if (!s) return;
  if (s.r < 1e-4 || s.g < 1e-4 || s.b < 1e-4) { toast('Zona troppo scura: seleziona il cartoncino grigio.', 5000); return; }
  if (s.clipped > 0.02) { toast('Il cartoncino risulta bruciato in questa foto: non si può calibrare. Serve uno scatto meno esposto.', 7000); return; }
  const strong = neutralWB(s);
  const luma = (ev) => { const [r, g, bb] = renderSample(s, { ...state.adj, exposure: ev }); return 0.2126 * r + 0.7152 * g + 0.0722 * bb; };
  let lo = -6, hi = 6;
  for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (luma(mid) < GRAY18_TARGET) lo = mid; else hi = mid; }
  const ev = (lo + hi) / 2;
  state.adj.exposure = Math.round(clamp(ev, -4, 4) * 100) / 100;
  setPicking(false);
  commit(); syncUI(); invalidate(true);
  const [r, g, bb] = renderSample(s, state.adj);
  const msg = `Calibrato sul grigio 18%: il cartoncino ora vale R${r} G${g} B${bb} (obiettivo ${GRAY18_TARGET}). Esposizione ${sign(state.adj.exposure, 2)}.`;
  if (Math.abs(ev) > 4) toast('Foto troppo sotto o sovraesposta per calibrare del tutto. ' + msg, 8000);
  else if (s.cv > 0.12) toast('Attenzione: la zona scelta non è uniforme, forse non è solo il cartoncino. ' + msg, 8000);
  else if (strong) toast('Correzione colore molto forte: controlla che sia davvero un cartoncino grigio neutro. ' + msg, 8000);
  else toast(msg, 7000);
}

// ---------- Automatico ----------
function autoAdjust() {
  const { data, w, h } = photo.prev;
  const [gr, gg, gb] = gainsFor({ ...state.adj, exposure: 0 });
  const n = w * h, step = Math.max(1, Math.floor(n / 300000));
  let sumLog = 0, cnt = 0;
  const lums = [];
  for (let i = 0; i < n; i += step) {
    const o = i * 3;
    const L = 0.2126 * data[o] * gr + 0.7152 * data[o + 1] * gg + 0.0722 * data[o + 2] * gb;
    sumLog += Math.log(L + 1e-4); cnt++; lums.push(L);
  }
  lums.sort((a, b) => a - b);
  const key = Math.exp(sumLog / cnt);
  // Esposizione: porta le luci più alte (99,5° percentile) vicino al bianco senza bruciarle,
  // così le foto chiare (opere su carta, muri bianchi) non vengono scurite.
  const keyEv = Math.log2(0.16 / key);
  const hiEv = Math.log2(0.8 / Math.max(1e-4, lums[Math.floor(lums.length * 0.995)]));
  let ev = clamp(Math.min(hiEv, keyEv + 1.5), -3, 3.5);
  let recover = false;
  if (ev < keyEv - 0.7) { ev = keyEv - 0.7; recover = true; }
  const p01 = lums[Math.floor(lums.length * 0.01)] * 2 ** ev;
  state.adj.exposure = Math.round(ev * 20) / 20;
  state.adj.highlights = recover ? -50 : 0;
  state.adj.shadows = p01 < 0.004 ? 25 : 10;
  state.adj.blacks = -5;
  state.adj.contrast = 5;
  state.adj.vibrance = 10;
  commit(); syncUI(); invalidate(true);
  toast('Regolazione automatica applicata: puoi rifinire a mano.');
}

// ---------- Esportazione ----------
// Ogni pixel del JPEG viene calcolato direttamente dall'originale: ritaglio → fotogramma → immagine base
// → (prospettiva) → originale, con media di più campioni quando la foto viene rimpicciolita.
// Si usa un solo canvas (o nessuno), per stare nei limiti di memoria di Safari e dei tablet.
async function exportJPEG(maxEdge, quality) {
  if (perspEdit) endPersp(false);
  const b = activeBase(), geo = state.geo, adj = state.adj;
  const [W, H] = frameDims(b.w, b.h, geo), c = geo.crop;
  const cw = c.w * W, ch = c.h * H;
  const sc = maxEdge && Math.max(cw, ch) > maxEdge ? maxEdge / Math.max(cw, ch) : 1;
  const ow = Math.max(1, Math.round(cw * sc)), oh = Math.max(1, Math.round(ch * sc));
  const scx = ow / cw, scy = oh / ch;
  const ss = sc < 0.75 ? Math.min(4, Math.ceil(1 / sc)) : 1; // campioni per lato
  const inv = frameMatrix(b.w, b.h, geo).inverse();
  const full = photo.full;
  const masks = compileMasks(state.local, b.w, b.h);
  busy('Elaboro la foto… 0%');
  await nextFrame();
  try {
    const rgba = new Uint8ClampedArray(ow * oh * 4);
    const row = new Float32Array(ow * 3), u = new Float32Array(ow), v = new Float32Array(ow);
    const loc = masks.length ? { masks, u, v, overlay: null } : null;
    const wgt = 1 / (65535 * ss * ss);
    const noWarp = !b.H, src = { w: full.w, h: full.h, data: full.data };
    let lastYield = performance.now();
    for (let j = 0; j < oh; j++) {
      row.fill(0);
      for (let sy = 0; sy < ss; sy++) {
        const fy = c.y * H + (j + (sy + 0.5) / ss) / scy;
        for (let sx = 0; sx < ss; sx++) {
          const dxs = (sx + 0.5) / ss;
          for (let i = 0; i < ow; i++) {
            const fx = c.x * W + (i + dxs) / scx;
            let bx = inv.a * fx + inv.c * fy + inv.e + b.w / 2;
            let by = inv.b * fx + inv.d * fy + inv.f + b.h / 2;
            if (noWarp) bilinearAdd(src, bx, by, wgt, row, i * 3);
            else { const [px, py] = baseToSource(b, bx, by); bilinearAdd(src, px, py, wgt, row, i * 3); }
          }
        }
      }
      if (loc) {
        const fy = c.y * H + (j + 0.5) / scy;
        for (let i = 0; i < ow; i++) {
          const fx = c.x * W + (i + 0.5) / scx;
          u[i] = (inv.a * fx + inv.c * fy + inv.e) / b.w + 0.5;
          v[i] = (inv.b * fx + inv.d * fy + inv.f) / b.h + 0.5;
        }
      }
      processPixels(row, 0, ow, 1, adj, rgba.subarray(j * ow * 4, (j + 1) * ow * 4), loc);
      if (performance.now() - lastYield > 120) {
        $('#busyText').textContent = 'Elaboro la foto… ' + Math.round((j + 1) / oh * 100) + '%';
        await new Promise((r) => setTimeout(r, 0));
        lastYield = performance.now();
      }
    }
    $('#busyText').textContent = 'Creo il file JPEG…';
    await nextFrame();
    const blob = await encodeJPEG(rgba, ow, oh, quality);
    const name = photo.name.replace(/\.[^.]+$/, '') + '_modificata.jpg';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 120_000);
    toast('Salvata “' + name + '” (' + ow + '×' + oh + ', ' + (blob.size / 1048576).toFixed(1) + ' MB) nella cartella Download.', 7000);
  } catch (err) {
    console.error(err);
    toast('Salvataggio non riuscito: ' + (err.message || err) + '. Prova con una dimensione più piccola.', 9000);
  } finally {
    busy(null);
  }
}
// Decodifica il JPEG prodotto e confronta una miniatura 32×32 con i pixel attesi.
async function jpegLooksRight(blob, rgba, w, h) {
  const N = 32, exp = new Float32Array(N * N * 3);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x0 = Math.floor(i * w / N), x1 = Math.max(x0 + 1, Math.floor((i + 1) * w / N));
    const y0 = Math.floor(j * h / N), y1 = Math.max(y0 + 1, Math.floor((j + 1) * h / N));
    const sx = Math.max(1, (x1 - x0) >> 3), sy = Math.max(1, (y1 - y0) >> 3);
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = y0; y < y1; y += sy) for (let x = x0; x < x1; x += sx) {
      const o = (y * w + x) * 4; r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; n++;
    }
    const o = (j * N + i) * 3; exp[o] = r / n; exp[o + 1] = g / n; exp[o + 2] = b / n;
  }
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch { return false; }
  const c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.drawImage(bmp, 0, 0, N, N);
  bmp.close && bmp.close();
  const got = x.getImageData(0, 0, N, N).data;
  let diff = 0, sumExp = 0, sumGot = 0;
  for (let p = 0, o = 0; p < N * N * 4; p += 4, o += 3) {
    for (let k = 0; k < 3; k++) { diff += Math.abs(got[p + k] - exp[o + k]); sumExp += exp[o + k]; sumGot += got[p + k]; }
  }
  const n = N * N * 3, meanDiff = diff / n;
  const ok = meanDiff < 20 && Math.abs(sumGot - sumExp) / n < 12;
  console.info('Verifica JPEG: differenza media', meanDiff.toFixed(1), '· luminosità attesa', (sumExp / n).toFixed(1), 'ottenuta', (sumGot / n).toFixed(1), ok ? '→ ok' : '→ uso il codificatore interno');
  return ok;
}
// Codifica JPEG: prima con il browser; se il canvas non regge (immagine troppo grande per Safari/iPad)
// o il risultato non torna, con un codificatore JavaScript indipendente.
async function encodeJPEG(rgba, w, h, quality) {
  let c;
  try {
    c = document.createElement('canvas');
    c.width = w; c.height = h;
    if (c.width !== w || c.height !== h) throw new Error('canvas troppo grande');
    const x = c.getContext('2d');
    x.putImageData(new ImageData(rgba, w, h), 0, 0);
    // verifica: il canvas contiene davvero i pixel? (Safari a volte lo lascia vuoto senza errori)
    for (const [px, py] of [[0, 0], [w - 1, h - 1], [w >> 1, h >> 1], [w >> 2, (h * 3) >> 2], [(w * 3) >> 2, h >> 2]]) {
      const d = x.getImageData(px, py, 1, 1).data, o = (py * w + px) * 4;
      if (Math.abs(d[0] - rgba[o]) > 2 || Math.abs(d[1] - rgba[o + 1]) > 2 || Math.abs(d[2] - rgba[o + 2]) > 2) throw new Error('verifica canvas fallita');
    }
    if (localStorage.getItem('co:jpegInterno')) throw new Error('codificatore interno richiesto');
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', quality));
    c.width = c.height = 0;
    if (!blob || blob.size < 500) throw new Error('toBlob vuoto');
    // Seconda verifica sul file finito: su alcuni sistemi (es. Firefox su Linux con accelerazione grafica)
    // il canvas oltre una certa dimensione produce un JPEG nero pur restituendo i pixel giusti.
    if (await jpegLooksRight(blob, rgba, w, h)) return blob;
    throw new Error('il JPEG del browser non corrisponde all\u2019immagine');
  } catch (err) {
    console.warn('Codifica JPEG del browser non riuscita, uso quella interna:', err);
  } finally {
    if (c) c.width = c.height = 0;
  }
  $('#busyText').textContent = 'Creo il file JPEG (metodo alternativo, qualche secondo in più)…';
  await nextFrame();
  const { default: encode } = await import('./vendor/jpeg-encoder.js');
  const res = encode({ data: rgba, width: w, height: h }, Math.round(quality * 100));
  return new Blob([res.data], { type: 'image/jpeg' });
}

// ---------- Collegamenti dell'interfaccia ----------
$('#btnOpen').onclick = () => $('#file').click();
$('#file').onchange = (e) => { openFile(e.target.files[0]); e.target.value = ''; };
$('#btnUndo').onclick = undo;
$('#btnRedo').onclick = redo;
function setBefore(on) {
  if (!photo) return;
  showBefore = on;
  $('#btnBefore').setAttribute('aria-pressed', on);
  $('#beforeBadge').hidden = !on;
  invalidate(true);
}
$('#btnBefore').onclick = () => setBefore(!showBefore);
$('#btnAuto').onclick = autoAdjust;
document.querySelectorAll('[data-look]').forEach((b) => (b.onclick = () => {
  if (!photo) return;
  state.adj.look = +b.dataset.look; commit(); syncUI(); invalidate(true);
}));
$('#btnZoom').onclick = () => { if (cropMode) setMode('adjust'); setZoom(!zoom ? 1 : zoom.level === 1 ? 2 : null); };
$('#btnPicker').onclick = () => { if (mode !== 'adjust') setMode('adjust'); setPicking(picking === 'white' ? false : 'white'); };
$('#btnGray').onclick = () => { if (mode !== 'adjust') setMode('adjust'); setPicking(picking === 'gray' ? false : 'gray'); };
$('#btnResetAdj').onclick = () => { state.adj = { ...DEFAULT_ADJ }; commit(); syncUI(); invalidate(true); };
$('#btnPrev').onclick = () => {
  if (!prevPhotoAdj) return;
  state.adj = clone(prevPhotoAdj); commit(); syncUI(); invalidate(true);
  toast('Applicate le regolazioni di colore e luce della foto precedente.');
};
document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => setMode(t.dataset.tab)));
// zone
$('#btnAddLin').onclick = () => addMask('lin');
$('#btnAddRad').onclick = () => addMask('rad');
$('#btnDelMask').onclick = () => {
  if (selMask < 0) return;
  state.local.splice(selMask, 1);
  selMask = state.local.length - 1;
  commit(); syncUI(); invalidate(true);
};
$('#mInvert').onchange = () => { const m = state.local[selMask]; if (m) { m.invert = $('#mInvert').checked; commit(); invalidate(true); } };
$('#mShow').onchange = () => { showMask = $('#mShow').checked; invalidate(true); };
// prospettiva
$('#btnPersp').onclick = startPersp;
$('#btnPerspApply').onclick = () => endPersp(true);
$('#btnPerspCancel').onclick = () => endPersp(false);
$('#btnPerspRemove').onclick = () => {
  state.geo.persp = null; state.geo.crop = { ...FULL_CROP }; state.geo.aspect = null;
  commit(); syncUI(); invalidate(true);
};
// ritaglio
document.querySelectorAll('[data-aspect]').forEach((b) => (b.onclick = () => {
  if (!photo || perspEdit) return;
  const v = b.dataset.aspect;
  const [W, H] = baseFrameDims();
  let A = null;
  if (v === 'orig') A = W / H;
  else if (v !== 'free') { A = +v; if (H > W) A = 1 / A; }
  fitAspect(A); commit(); syncUI(); invalidate(false);
}));
$('#btnSwapAspect').onclick = () => {
  if (!photo || perspEdit) return;
  const c = state.geo.crop, [W, H] = baseFrameDims();
  fitAspect(state.geo.aspect ? 1 / state.geo.aspect : (c.h * H) / (c.w * W));
  commit(); syncUI(); invalidate(false);
};
function rotate(d) {
  if (!photo) return;
  state.geo.rot90 = (state.geo.rot90 + d + 4) % 4;
  state.geo.crop = { ...FULL_CROP };
  if (state.geo.aspect) fitAspect(1 / state.geo.aspect);
  commit(); syncUI(); invalidate(false);
}
$('#btnRotL').onclick = () => rotate(-1);
$('#btnRotR').onclick = () => rotate(1);
$('#btnFlip').onclick = () => { if (!photo) return; state.geo.flip = !state.geo.flip; commit(); syncUI(); invalidate(false); };
$('#btnCropReset').onclick = () => {
  if (!photo || perspEdit) return;
  state.geo = { ...defaultGeo(), persp: state.geo.persp };
  commit(); syncUI(); invalidate(false);
};
$('#btnCropDone').onclick = () => { if (perspEdit) endPersp(true); setMode('adjust'); };
angleSlider.input.addEventListener('pointerdown', () => { angleSlider.dragging = true; invalidate(false); });
window.addEventListener('pointerup', () => { if (angleSlider.dragging) { angleSlider.dragging = false; invalidate(false); } });

// Salvataggio
const dlg = $('#dlgExport');
$('#btnExport').onclick = () => {
  if (!photo) return;
  if (perspEdit) endPersp(true);
  const [W, H] = baseFrameDims(), c = state.geo.crop;
  const cw = Math.round(c.w * W), ch = Math.round(c.h * H);
  $('#exSizeOrig').textContent = `Originale · ${cw} × ${ch} px (massima qualità)`;
  $('#exInfo').textContent = 'La foto originale non viene modificata: viene creato un nuovo file JPEG nella cartella Download.';
  dlg.showModal();
};
$('#exQ').oninput = () => ($('#exQOut').textContent = $('#exQ').value);
dlg.addEventListener('close', () => {
  if (dlg.returnValue === 'ok') exportJPEG(+$('#exSize').value, +$('#exQ').value / 100);
});

// Tastiera
window.addEventListener('keydown', (e) => {
  if (e.target.matches('input[type=text], select') || dlg.open) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); $('#file').click(); }
  else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); $('#btnExport').click(); }
  else if (e.key === '\\') setBefore(!showBefore);
  else if (e.key.toLowerCase() === 'z' && !mod) setZoom(zoom ? null : 1);
  else if (e.key === 'Escape') { if (picking) setPicking(false); else if (perspEdit) endPersp(false); else if (mode !== 'adjust') setMode('adjust'); }
  else if (e.key === 'Enter' && perspEdit && !e.target.matches('button')) endPersp(true);
  else if (e.key === 'Enter' && cropMode && !e.target.matches('button')) setMode('adjust');
  else if ((e.key === 'Delete' || e.key === 'Backspace') && mode === 'zones' && selMask >= 0 && !e.target.matches('input')) $('#btnDelMask').click();
});

// Trascina e rilascia
const stage = $('#stage');
['dragenter', 'dragover'].forEach((t) => window.addEventListener(t, (e) => { e.preventDefault(); stage.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((t) => window.addEventListener(t, (e) => {
  e.preventDefault();
  if (t === 'dragleave' && e.relatedTarget) return;
  stage.classList.remove('dragover');
  if (t === 'drop' && e.dataTransfer.files.length) openFile(e.dataTransfer.files[0]);
}));

new ResizeObserver(() => invalidate(false)).observe(stage);
$('#panel').addEventListener('pointerdown', (e) => { if (e.target.matches('input[type=range]')) interacting = true; });
window.addEventListener('pointerup', () => { if (interacting && !drag) { interacting = false; invalidate(true); } });
window.addEventListener('pointercancel', () => { if (interacting) { interacting = false; invalidate(true); } });
syncUI();
