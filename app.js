// Camera Oscura — sviluppo RAW nel browser.
// Pipeline: LibRaw (WASM) decodifica in RGB lineare 16 bit (sRGB primari, bilanciamento della fotocamera)
// → guadagni (bilanciamento bianco + esposizione) → saturazione/vividezza in lineare
// → curva tonale (gamma sRGB + contrasto, alte luci, ombre, bianchi, neri) tramite tabella → 8 bit.
import LibRaw from './vendor/libraw/index.js';

const $ = (s) => document.querySelector(s);
const RAW_EXT = new Set('cr2 cr3 crw nef nrw arw srf sr2 raf orf rw2 pef dng srw x3f 3fr fff iiq mos mrw erf kdc dcr rwl raw'.split(' '));
// Anteprima alla risoluzione dello schermo (in pixel fisici), tra 2048 e 3200 px sul lato lungo.
const PREVIEW_EDGE = Math.round(Math.min(3200, Math.max(2048, Math.max(screen.width, screen.height) * (window.devicePixelRatio || 1))));
const LUT_SCALE = 8192;          // indice tabella = valore lineare × 8192 (copre 0…8, cioè +3 stop oltre il bianco)
const LUT_SIZE = 65536;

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
const defaultGeo = () => ({ rot90: 0, flip: false, angle: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, aspect: null });
const clone = (o) => JSON.parse(JSON.stringify(o));

// ---------- Stato ----------
let state = { adj: { ...DEFAULT_ADJ }, geo: defaultGeo() };
let committed = clone(state);
let past = [], future = [];
let photo = null;             // { name, key, full:{w,h,data}, prev:{w,h,data}, meta }
let prevPhotoAdj = null;      // regolazioni della foto aperta prima
let showBefore = false, cropMode = false, picking = false; // picking: false | 'white' | 'gray'
let graySel = null;            // riquadro di selezione del cartoncino grigio
let needProcess = true, rafId = 0;
let viewMap = null;           // mappatura fotogramma (pixel del file originale) → canvas
let zoom = null;              // null = foto intera; { level: 1|2, cx, cy } = 100%/200% centrato su (cx, cy)
let zoomTile = null;          // porzione visibile elaborata a piena risoluzione
let tileTimer = 0, pan = null;
let drag = null;
let previewRGBA = null;

const view = $('#view');
const vctx = view.getContext('2d');
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
// Anteprima leggera (metà risoluzione) usata solo mentre si trascina un cursore, per restare fluidi.
const procD = document.createElement('canvas');
const pctxD = procD.getContext('2d', { willReadFrequently: true });
let draftRGBA = null, shown = proc, interacting = false;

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
  wrap.querySelector('.slabel').addEventListener('dblclick', () => { onInput(0); onCommit(); });
  container.appendChild(wrap);
  const fmt = def.fmt || ((v) => sign(v));
  return { wrap, input, set(v) { input.value = v; out.textContent = fmt(v); wrap.classList.toggle('changed', v !== 0); } };
}
for (const def of ADJ) {
  sliderEls[def.key] = makeSlider(def, $('#grp-' + def.group),
    (v) => { state.adj[def.key] = v; sliderEls[def.key].set(v); invalidate(true); },
    commit);
}
const angleSlider = makeSlider({ label: 'Angolo', min: -45, max: 45, step: 0.1, fmt: (v) => sign(v, 1) + '°' }, $('#grp-geo'),
  (v) => { state.geo.angle = v; angleSlider.set(v); invalidate(false); }, commit);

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
  saveEdits(); syncUI(); invalidate(true);
}
function redo() {
  if (!future.length) return;
  past.push(clone(state));
  state = future.pop(); committed = clone(state);
  saveEdits(); syncUI(); invalidate(true);
}
function saveEdits() {
  if (!photo) return;
  try { localStorage.setItem('co:' + photo.key, JSON.stringify(state)); } catch {}
}
function loadEdits(key) {
  try { const s = JSON.parse(localStorage.getItem('co:' + key)); if (s && s.adj && s.geo) return s; } catch {}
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
    photo = {
      name: file.name,
      key: file.name + ':' + file.size,
      full: decoded,
      prev: makePreview(decoded, PREVIEW_EDGE),
      meta: decoded.meta || {},
    };
    proc.width = photo.prev.w; proc.height = photo.prev.h;
    previewRGBA = pctx.createImageData(proc.width, proc.height);
    photo.draft = makePreview({ w: photo.prev.w, h: photo.prev.h, data: photo.prev.data, scale: 1 }, Math.max(photo.prev.w, photo.prev.h) / 2);
    procD.width = photo.draft.w; procD.height = photo.draft.h;
    draftRGBA = pctxD.createImageData(procD.width, procD.height);
    const saved = loadEdits(photo.key);
    state = saved || { adj: { ...DEFAULT_ADJ }, geo: defaultGeo() };
    committed = clone(state); past = []; future = [];
    showBefore = false; zoom = null; zoomTile = null; setCropMode(false); setPicking(false); setZoom(null);
    $('#empty').hidden = true;
    for (const id of ['#btnBefore', '#btnExport', '#btnAuto', '#btnPicker', '#btnGray', '#btnZoom']) $(id).disabled = false;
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

// Elabora n pixel di `src` (RGB, a partire da offset) in `out` (RGBA 8 bit).
function processPixels(src, offset, n, norm, adj, out) {
  const lut = toneLUT(adj);
  const [gr, gg, gb] = gainsFor(adj).map((x) => x * norm * LUT_SCALE);
  const sat = adj.saturation / 100, vib = adj.vibrance / 100 * 0.8;
  const doSat = sat !== 0 || vib !== 0;
  const MAX = LUT_SIZE - 1;
  for (let i = 0, j = offset, k = 0; i < n; i++, j += 3, k += 4) {
    let r = src[j] * gr, g = src[j + 1] * gg, b = src[j + 2] * gb;
    if (doSat) {
      const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const s = mx > 0 ? (mx - mn) / mx : 0;
      const f = 1 + sat + vib * (1 - s) * (1 - s);
      r = L + (r - L) * f; g = L + (g - L) * f; b = L + (b - L) * f;
      if (r < 0) r = 0; if (g < 0) g = 0; if (b < 0) b = 0;
    }
    out[k] = lut[r < MAX ? r | 0 : MAX];
    out[k + 1] = lut[g < MAX ? g | 0 : MAX];
    out[k + 2] = lut[b < MAX ? b | 0 : MAX];
    out[k + 3] = 255;
  }
}

// ---------- Geometria ----------
const frameDims = (iw, ih, geo) => (geo.rot90 % 2 ? [ih, iw] : [iw, ih]);
function coverScale(W, H, deg) {
  const a = Math.abs(deg * Math.PI / 180), c = Math.cos(a), s = Math.sin(a);
  return Math.max((W * c + H * s) / W, (W * s + H * c) / H);
}
// Matrice: coordinate immagine (origine al centro) → coordinate fotogramma.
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

// ---------- Disegno ----------
function invalidate(colors) {
  if (colors) needProcess = true;
  if (!rafId) rafId = requestAnimationFrame(render);
}
function render() {
  rafId = 0;
  if (photo && needProcess) {
    const adj = showBefore ? DEFAULT_ADJ : state.adj;
    if (interacting) {
      const p = photo.draft;
      processPixels(p.data, 0, p.w * p.h, 1, adj, draftRGBA.data);
      pctxD.putImageData(draftRGBA, 0, 0);
      drawHistogram(draftRGBA.data);
      shown = procD;
    } else {
      const p = photo.prev;
      processPixels(p.data, 0, p.w * p.h, 1, adj, previewRGBA.data);
      pctx.putImageData(previewRGBA, 0, 0);
      drawHistogram(previewRGBA.data);
      shown = proc;
    }
    needProcess = false;
  }
  draw();
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  const rect = view.getBoundingClientRect();
  const cw = Math.round(rect.width * dpr), ch = Math.round(rect.height * dpr);
  if (view.width !== cw || view.height !== ch) { view.width = cw; view.height = ch; }
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.clearRect(0, 0, cw, ch);
  if (!photo) return;
  // Tutte le coordinate del fotogramma sono in pixel del file originale.
  const iw = photo.full.w, ih = photo.full.h;
  const [W, H] = frameDims(iw, ih, state.geo);
  const region = cropMode ? { x: 0, y: 0, w: 1, h: 1 } : state.geo.crop;
  const rw = region.w * W, rh = region.h * H;
  let k, ox, oy;
  if (zoom && !cropMode) {
    k = zoom.level;
    // non uscire dal ritaglio
    const hx = cw / (2 * k), hy = ch / (2 * k);
    const x0 = region.x * W, y0 = region.y * H;
    zoom.cx = rw <= 2 * hx ? x0 + rw / 2 : clamp(zoom.cx, x0 + hx, x0 + rw - hx);
    zoom.cy = rh <= 2 * hy ? y0 + rh / 2 : clamp(zoom.cy, y0 + hy, y0 + rh - hy);
    ox = cw / 2 - zoom.cx * k; oy = ch / 2 - zoom.cy * k;
  } else {
    const pad = (cropMode ? 36 : 18) * dpr;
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
  drawFrame(vctx, shown, iw, ih, state.geo);  // anteprima stirata alle dimensioni originali
  vctx.restore();
  if (zoom && !cropMode) {
    const vis = visibleImageRect();
    const fresh = zoomTile && zoomTile.key === tileKey();
    if (fresh) {
      const m = frameMatrix(iw, ih, state.geo);
      vctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      vctx.imageSmoothingEnabled = k < 1;
      vctx.drawImage(zoomTile.canvas, zoomTile.x - iw / 2, zoomTile.y - ih / 2);
    }
    if (!fresh || !covers(zoomTile, vis)) scheduleTile();
  }
  vctx.restore();
  if (cropMode) drawCropOverlay();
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

// ---------- Zoom al 100%: la parte visibile viene elaborata dal file originale ----------
const tileKey = () => JSON.stringify(showBefore ? DEFAULT_ADJ : state.adj);
const covers = (t, r) => t && r && t.x <= r.x && t.y <= r.y && t.x + t.w >= r.x + r.w && t.y + t.h >= r.y + r.h;
function visibleImageRect() {
  const { k, ox, oy, iw, ih, cw, ch } = viewMap;
  const m = frameMatrix(iw, ih, state.geo).inverse();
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
function renderTile() {
  if (!photo || !zoom || cropMode || !viewMap) return;
  const r = visibleImageRect();
  if (r.w < 1 || r.h < 1) return;
  // un po' di margine intorno, così spostandosi di poco resta nitido
  const mx = Math.round(r.w * 0.25), my = Math.round(r.h * 0.25);
  const x = Math.max(0, r.x - mx), y = Math.max(0, r.y - my);
  const w = Math.min(photo.full.w, r.x + r.w + mx) - x, h = Math.min(photo.full.h, r.y + r.h + my) - y;
  const adj = showBefore ? DEFAULT_ADJ : state.adj;
  const c = zoomTile && zoomTile.canvas.width === w && zoomTile.canvas.height === h ? zoomTile.canvas : document.createElement('canvas');
  c.width = w; c.height = h;
  const cx = c.getContext('2d');
  const id = cx.createImageData(w, h), fw = photo.full.w;
  for (let row = 0; row < h; row++) {
    processPixels(photo.full.data, ((y + row) * fw + x) * 3, w, 1 / 65535, adj, id.data.subarray(row * w * 4, (row + 1) * w * 4));
  }
  cx.putImageData(id, 0, 0);
  zoomTile = { canvas: c, x, y, w, h, key: tileKey() };
  draw();
}
function setZoom(level, at) {
  if (!photo || (level && !viewMap)) return;
  if (level && cropMode) setCropMode(false);
  if (!level) { zoom = null; zoomTile = null; }
  else {
    const { k, ox, oy, cw, ch } = viewMap;
    const p = at || { x: cw / 2, y: ch / 2 };
    const fx = (p.x - ox) / k, fy = (p.y - oy) / k;   // punto del fotogramma sotto il cursore
    zoom = { level, cx: fx + (cw / 2 - p.x) / level, cy: fy + (ch / 2 - p.y) / level };
  }
  $('#btnZoom').textContent = zoom ? 'Zoom ' + zoom.level * 100 + '%' : 'Zoom: adatta';
  $('#btnZoom').setAttribute('aria-pressed', !!zoom);
  $('#stage').classList.toggle('zoomed', !!zoom);
  invalidate(false);
}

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
  // griglia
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
  // maniglie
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

// ---------- Istogramma ----------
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

// ---------- Ritaglio: interazione ----------
function setCropMode(on) {
  cropMode = on;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', (t.dataset.tab === 'crop') === on));
  $('#tab-adjust').hidden = on; $('#tab-crop').hidden = !on;
  if (on) { setPicking(false); if (zoom) { zoom = null; zoomTile = null; setZoom(null); } }
  invalidate(false);
}
function eventPoint(e) {
  const r = view.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr };
}
function hitTest(p, coarse) {
  if (!viewMap) return null;
  const r = cropRectPx(), tol = (coarse ? 30 : 18) * viewMap.dpr;
  const nearL = Math.abs(p.x - r.x) < tol, nearR = Math.abs(p.x - (r.x + r.w)) < tol;
  const nearT = Math.abs(p.y - r.y) < tol, nearB = Math.abs(p.y - (r.y + r.h)) < tol;
  const inX = p.x > r.x - tol && p.x < r.x + r.w + tol, inY = p.y > r.y - tol && p.y < r.y + r.h + tol;
  if (!inX || !inY) return null;
  let v = nearT ? 'n' : nearB ? 's' : '', h = nearL ? 'w' : nearR ? 'e' : '';
  if (v || h) return v + h;
  if (p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h) return 'move';
  return null;
}
const CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', move: 'move' };
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function applyDrag(p) {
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
    const a = A * H / W; // rapporto larghezza/altezza in coordinate normalizzate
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

function fitAspect(A) {
  state.geo.aspect = A;
  if (!A) return;
  const [W, H] = frameDims(proc.width, proc.height, state.geo);
  const a = A * H / W;
  let w = 1, h = 1 / a;
  if (h > 1) { h = 1; w = a; }
  state.geo.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

view.addEventListener('pointerdown', (e) => {
  if (!photo) return;
  const p = eventPoint(e);
  if (picking === 'white') { pickWhite(p); return; }
  if (picking === 'gray') {
    graySel = { a: p, b: p };
    view.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  if (zoom && !cropMode) {
    pan = { start: p, cx: zoom.cx, cy: zoom.cy };
    view.setPointerCapture(e.pointerId);
    $('#stage').classList.add('panning');
    e.preventDefault();
    return;
  }
  if (!cropMode) return;
  const hit = hitTest(p, e.pointerType !== 'mouse');
  if (!hit) return;
  drag = { hit, start: p, crop: { ...state.geo.crop } };
  view.setPointerCapture(e.pointerId);
  e.preventDefault();
});
view.addEventListener('pointermove', (e) => {
  if (!photo) return;
  const p = eventPoint(e);
  if (graySel) { graySel.b = p; invalidate(false); return; }
  if (pan) {
    zoom.cx = pan.cx - (p.x - pan.start.x) / zoom.level;
    zoom.cy = pan.cy - (p.y - pan.start.y) / zoom.level;
    invalidate(false);
    return;
  }
  if (!cropMode) return;
  if (drag) { applyDrag(p); invalidate(false); return; }
  const hit = hitTest(p, e.pointerType !== 'mouse');
  view.style.cursor = hit ? CURSORS[hit] : 'default';
});
const endDrag = () => {
  if (graySel) { const s = graySel; graySel = null; calibrateGray(s.a, s.b); invalidate(false); return; }
  if (pan) { pan = null; $('#stage').classList.remove('panning'); scheduleTile(); return; }
  if (drag) { drag = null; commit(); invalidate(false); }
};
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', () => { graySel = null; drag = null; pan = null; invalidate(false); });
view.addEventListener('dblclick', (e) => {
  if (!photo || cropMode || picking) return;
  setZoom(zoom ? null : 1, eventPoint(e));
});

// ---------- Contagocce: bianco neutro e cartoncino grigio 18% ----------
const PICK_HINTS = {
  white: 'Clicca su un punto <b>bianco o grigio</b> della foto · <kbd>Esc</kbd> per annullare',
  gray: 'Trascina un riquadro <b>dentro il cartoncino grigio 18%</b> (o clicca al centro) · <kbd>Esc</kbd> per annullare',
};
function setPicking(mode) {
  picking = mode || false;
  graySel = null;
  $('#stage').classList.toggle('picking', !!picking);
  $('#pickHint').hidden = !picking;
  if (picking) $('#pickHint').innerHTML = PICK_HINTS[picking];
  $('#btnPicker').setAttribute('aria-pressed', picking === 'white');
  $('#btnGray').setAttribute('aria-pressed', picking === 'gray');
  if (!picking) view.style.cursor = '';
  invalidate(false);
}
// Canvas → coordinate dell'anteprima (pixel dell'immagine, origine in alto a sinistra)
function canvasToImage(p) {
  const { k, ox, oy, iw, ih } = viewMap;
  const m = frameMatrix(iw, ih, state.geo).inverse();
  const ip = m.transformPoint(new DOMPoint((p.x - ox) / k, (p.y - oy) / k));
  const sx = photo.prev.w / iw, sy = photo.prev.h / ih;
  return { x: (ip.x + iw / 2) * sx, y: (ip.y + ih / 2) * sy };
}
// Media lineare (prima delle regolazioni) dei pixel dell'anteprima nell'area indicata sul canvas.
function sampleArea(a, b, radius) {
  const pw = photo.prev.w, ph = photo.prev.h, d = photo.prev.data;
  const pts = [];
  if (Math.abs(a.x - b.x) < 8 && Math.abs(a.y - b.y) < 8) {
    const c = canvasToImage(a), cx = Math.round(c.x), cy = Math.round(c.y);
    for (let y = cy - radius; y <= cy + radius; y++) for (let x = cx - radius; x <= cx + radius; x++) pts.push([x, y]);
  } else {
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    const N = 48;
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const c = canvasToImage({ x: x0 + (x1 - x0) * i / N, y: y0 + (y1 - y0) * j / N });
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
// Colore che il campione avrà nel JPEG con le regolazioni indicate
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
  // cerca l'esposizione che porta la luminosità del cartoncino a 118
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
  if (ev < keyEv - 0.7) { ev = keyEv - 0.7; recover = true; } // controluce: tieni la scena leggibile e recupera le luci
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
async function exportJPEG(maxEdge, quality) {
  const { w, h, data } = photo.full;
  const geo = state.geo, adj = state.adj;
  busy('Elaboro la foto a piena risoluzione… 0%');
  await nextFrame();
  let full, out;
  try {
    full = document.createElement('canvas');
    full.width = w; full.height = h;
    const fctx = full.getContext('2d');
    const rows = Math.max(1, Math.floor(1_500_000 / w));
    for (let y = 0; y < h; y += rows) {
      const rh = Math.min(rows, h - y);
      const id = fctx.createImageData(w, rh);
      processPixels(data, y * w * 3, rh * w, 1 / 65535, adj, id.data);
      fctx.putImageData(id, 0, y);
      $('#busyText').textContent = 'Elaboro la foto a piena risoluzione… ' + Math.round((y + rh) / h * 100) + '%';
      await new Promise((r) => setTimeout(r, 0));
    }
    const [W, H] = frameDims(w, h, geo), c = geo.crop;
    const cw = c.w * W, ch = c.h * H;
    const sc = maxEdge && Math.max(cw, ch) > maxEdge ? maxEdge / Math.max(cw, ch) : 1;
    out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(cw * sc)); out.height = Math.max(1, Math.round(ch * sc));
    const octx = out.getContext('2d');
    octx.fillStyle = '#fff'; octx.fillRect(0, 0, out.width, out.height);
    octx.scale(out.width / cw, out.height / ch);
    octx.translate(-c.x * W, -c.y * H);
    $('#busyText').textContent = 'Salvo il JPEG…';
    await nextFrame();
    drawFrame(octx, full, w, h, geo);
    const blob = await new Promise((r) => out.toBlob(r, 'image/jpeg', quality));
    if (!blob) throw new Error('il browser non è riuscito a creare il file (foto troppo grande?)');
    const base = photo.name.replace(/\.[^.]+$/, '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = base + '_modificata.jpg';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    toast('Salvata “' + a.download + '” (' + out.width + '×' + out.height + ', ' + (blob.size / 1048576).toFixed(1) + ' MB) nella cartella Download.', 6000);
  } catch (err) {
    console.error(err);
    toast('Salvataggio non riuscito: ' + (err.message || err), 7000);
  } finally {
    if (full) full.width = full.height = 0;
    if (out) out.width = out.height = 0;
    busy(null);
  }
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
$('#btnZoom').onclick = () => setZoom(!zoom ? 1 : zoom.level === 1 ? 2 : null);
$('#btnPicker').onclick = () => { if (cropMode) setCropMode(false); setPicking(picking === 'white' ? false : 'white'); };
$('#btnGray').onclick = () => { if (cropMode) setCropMode(false); setPicking(picking === 'gray' ? false : 'gray'); };
$('#btnResetAdj').onclick = () => { state.adj = { ...DEFAULT_ADJ }; commit(); syncUI(); invalidate(true); };
$('#btnPrev').onclick = () => {
  if (!prevPhotoAdj) return;
  state.adj = clone(prevPhotoAdj); commit(); syncUI(); invalidate(true);
  toast('Applicate le regolazioni di colore e luce della foto precedente.');
};
document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => setCropMode(t.dataset.tab === 'crop')));
document.querySelectorAll('[data-aspect]').forEach((b) => (b.onclick = () => {
  if (!photo) return;
  const v = b.dataset.aspect;
  let A = null;
  if (v === 'orig') { const [W, H] = frameDims(photo.full.w, photo.full.h, state.geo); A = W / H; }
  else if (v !== 'free') {
    A = +v;
    const [W, H] = frameDims(proc.width, proc.height, state.geo);
    if (H > W) A = 1 / A; // foto verticale: proporzione verticale
  }
  fitAspect(A); commit(); syncUI(); invalidate(false);
}));
$('#btnSwapAspect').onclick = () => {
  if (!photo) return;
  const c = state.geo.crop, [W, H] = frameDims(proc.width, proc.height, state.geo);
  fitAspect(state.geo.aspect ? 1 / state.geo.aspect : (c.h * H) / (c.w * W));
  commit(); syncUI(); invalidate(false);
};
function rotate(d) {
  if (!photo) return;
  state.geo.rot90 = (state.geo.rot90 + d + 4) % 4;
  state.geo.crop = { x: 0, y: 0, w: 1, h: 1 };
  if (state.geo.aspect) fitAspect(1 / state.geo.aspect);
  commit(); syncUI(); invalidate(false);
}
$('#btnRotL').onclick = () => rotate(-1);
$('#btnRotR').onclick = () => rotate(1);
$('#btnFlip').onclick = () => { if (!photo) return; state.geo.flip = !state.geo.flip; commit(); syncUI(); invalidate(false); };
$('#btnCropReset').onclick = () => { if (!photo) return; state.geo = defaultGeo(); commit(); syncUI(); invalidate(false); };
$('#btnCropDone').onclick = () => setCropMode(false);
angleSlider.input.addEventListener('pointerdown', () => { angleSlider.dragging = true; invalidate(false); });
window.addEventListener('pointerup', () => { if (angleSlider.dragging) { angleSlider.dragging = false; invalidate(false); } });

// Salvataggio
const dlg = $('#dlgExport');
$('#btnExport').onclick = () => {
  if (!photo) return;
  const [W, H] = frameDims(photo.full.w, photo.full.h, state.geo), c = state.geo.crop;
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
  else if (e.key === 'Escape') { if (picking) setPicking(false); else if (cropMode) setCropMode(false); }
  else if (e.key === 'Enter' && cropMode && !e.target.matches('button')) setCropMode(false);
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
window.addEventListener('pointerup', () => { if (interacting) { interacting = false; invalidate(true); } });
window.addEventListener('pointercancel', () => { if (interacting) { interacting = false; invalidate(true); } });
syncUI();
