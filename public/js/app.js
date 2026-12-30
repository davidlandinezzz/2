import {
  $, $$, h, storage, sessionFlag, todayISO, uid, parseCost, validPieza, validSurface, formatNumber, formatMoney,
  formatBytes, formatDuration, debounce, hashText, api, ApiError, copyText, toast, openDialog, closeDialog, isIOS, isStandalone,
} from './util.js';
import { renderDots } from './dotmatrix.js';
import { CaptureSession, MicError, extForMime } from './capture.js';
import {
  MAX_IMAGES, IMAGE_TYPES, typeLabel, imageCaption, ImageError, putImage, getImage, collectGarbage, clearAllImages,
  requestPersistence, processFile, aiVersion, imageUrl, releaseImageUrls,
} from './images.js';

/* ════════════════════════ Constantes y estado ════════════════════════ */

/** Debe coincidir con package.json (lo verifica una prueba). */
const APP_VERSION = '1.3.2';

const FASES = ['Realizado hoy', 'Urgente', 'Fase 1 · Control', 'Fase 2 · Restaurador', 'Fase 3 · Mantenimiento'];
const SHEET_HEADERS = ['Fecha', 'Paciente', 'Edad', 'S', 'O', 'A', 'P', 'Plan CDT', 'Total', 'Próxima cita', 'Advertencias', 'Imágenes', 'Hallazgos IA (imágenes)'];
const KEYS = { draft: 'dross.draft.v1', history: 'dross.history.v1', prefs: 'dross.prefs.v1', catalog: 'dross.catalog.v1' };
const MAX_UPLOAD = 200 * 1024 * 1024;
const AUDIO_EXT = ['m4a', 'mp3', 'wav', 'ogg', 'aac', 'webm'];
const SHEETS_RETRY_DELAYS = [15000, 60000, 180000, 600000];
const SHEETS_MAX_ATTEMPTS = 6;
const LEVEL_DOTS = 28;

const state = {
  note: null,
  savedSnapshot: '',
  config: null,
  catalog: [],
  catalogMap: new Map(),
  catalogDescs: new Set(),
  prefs: { autoSynth: true, diarize: true, aiImages: true, currency: 'USD', csvSep: ',', reportLang: 'es', sheetsLang: 'es' },
  capture: null,
  recording: false,
  busyRec: false,
  audio: null, // { url, blob, name }
  upload: null, // { xhr, file, name }
  lastUpload: null,
  synthBusy: false,
  live: null,
  wakeLock: null,
  installPrompt: null,
  sheetsTimer: null,
  view: 'capture',
  imageBusy: false,
  previewNote: null,
  previewMode: 'es',
  translating: null, // Promise de la traducción en curso
};

/* ════════════════════════ Utilidades de nota ════════════════════════ */

function emptyNote() {
  return {
    id: uid(),
    paciente: '',
    fecha: todayISO(),
    edad: '',
    S: '',
    O: '',
    A: '',
    P: '',
    proxima_cita: '',
    plan: [],
    advertencias: [],
    hallazgos_imagen: [],
    imagenes: [],
    transcripcion: '',
    consentimiento: { otorgado: false, fecha: '' },
    sheets: { estado: 'no_enviado', fecha: '', error: '', intentos: 0 },
    creado: new Date().toISOString(),
    actualizado: '',
  };
}

function normalizeLoaded(n) {
  const base = emptyNote();
  const note = { ...base, ...(n && typeof n === 'object' ? n : {}) };
  note.plan = Array.isArray(note.plan) ? note.plan.map(planItem) : [];
  note.advertencias = Array.isArray(note.advertencias) ? note.advertencias.map(String) : [];
  note.hallazgos_imagen = Array.isArray(note.hallazgos_imagen) ? note.hallazgos_imagen.map(String) : [];
  note.imagenes = Array.isArray(note.imagenes) ? note.imagenes.filter((m) => m && m.id).map(imageMeta) : [];
  note.en = note.en && typeof note.en === 'object' && note.en.nota && note.en.hash ? note.en : null;
  note.consentimiento = { ...base.consentimiento, ...(note.consentimiento || {}) };
  note.sheets = { ...base.sheets, ...(note.sheets || {}) };
  if (note.sheets.estado === 'enviando') note.sheets.estado = 'pendiente';
  return note;
}

function planItem(it = {}) {
  return {
    cdt: String(it.cdt || '').toUpperCase(),
    descripcion: String(it.descripcion || ''),
    pieza: String(it.pieza || ''),
    superficie: String(it.superficie || '').toUpperCase(),
    fase: FASES.includes(it.fase) ? it.fase : '',
    costo: typeof it.costo === 'number' ? it.costo : parseCost(it.costo),
  };
}

function imageMeta(m = {}) {
  return {
    id: String(m.id),
    tipo: IMAGE_TYPES.some(([k]) => k === m.tipo) ? m.tipo : 'otra',
    pieza: String(m.pieza || '').toUpperCase(),
    nombre: String(m.nombre || ''),
    ancho: Number(m.ancho) || 0,
    alto: Number(m.alto) || 0,
    bytes: Number(m.bytes) || 0,
    creado: String(m.creado || ''),
    drive: m.drive && m.drive.url ? { url: String(m.drive.url) } : null,
  };
}

/** Contenido clínico (lo que se guarda y se compara para detectar cambios). */
function coreOf(note) {
  return {
    paciente: note.paciente,
    fecha: note.fecha,
    edad: note.edad,
    S: note.S,
    O: note.O,
    A: note.A,
    P: note.P,
    proxima_cita: note.proxima_cita,
    plan: note.plan.map(planItem),
    advertencias: note.advertencias.filter((a) => a.trim()),
    hallazgos_imagen: note.hallazgos_imagen.filter((a) => a.trim()),
    imagenes: note.imagenes.map((m) => ({ id: m.id, tipo: m.tipo, pieza: m.pieza })),
  };
}

const snapshot = (note) => JSON.stringify({ ...coreOf(note), t: note.transcripcion });
const isDirty = () => snapshot(state.note) !== state.savedSnapshot;

function hasClinicalContent(note) {
  return Boolean(
    note.paciente || note.edad || note.S || note.O || note.A || note.P || note.proxima_cita ||
      note.plan.length || note.advertencias.length || note.imagenes.length || note.hallazgos_imagen.length
  );
}

function planTotal(plan) {
  let t = 0;
  for (const it of plan) if (typeof it.costo === 'number') t += it.costo;
  return Math.round(t * 100) / 100;
}

function planCount(plan) {
  return plan.filter((it) => it.cdt || it.descripcion).length;
}

/* ════════════════════════ Persistencia local ════════════════════════ */

const saveDraft = debounce(() => {
  const r = storage.set(KEYS.draft, state.note);
  if (!r.ok && r.quota) warnQuota();
}, 500);

let quotaWarned = false;
function warnQuota() {
  if (quotaWarned) return;
  quotaWarned = true;
  toast('El almacenamiento del dispositivo está lleno. Exporta el historial a CSV y elimina notas antiguas.', { type: 'error', timeout: 10000 });
  setTimeout(() => {
    quotaWarned = false;
  }, 60000);
}

function getHistory() {
  const list = storage.get(KEYS.history, []);
  return Array.isArray(list) ? list.map(normalizeLoaded) : [];
}

function setHistory(list) {
  const r = storage.set(KEYS.history, list);
  if (!r.ok) {
    if (r.quota) warnQuota();
    else toast('No se pudo guardar en el almacenamiento local.', { type: 'error' });
  }
  return r;
}

function upsertHistory(note) {
  const list = getHistory();
  const copy = JSON.parse(JSON.stringify(note));
  const idx = list.findIndex((n) => n.id === note.id);
  if (idx >= 0) list[idx] = copy;
  else list.unshift(copy);
  return setHistory(list);
}

function loadPrefs() {
  const p = storage.get(KEYS.prefs, {});
  if (p && typeof p === 'object') Object.assign(state.prefs, p);
}

function savePrefs() {
  storage.set(KEYS.prefs, state.prefs);
}

/* ════════════════════════ Vistas / pestañas ════════════════════════ */

function switchView(view, { focus = false } = {}) {
  state.view = view;
  for (const tab of $$('.tab')) {
    const on = tab.dataset.view === view;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
  }
  for (const v of $$('.view')) v.hidden = v.id !== `view-${view}`;
  $('#actionBar').hidden = !(view === 'note' || view === 'plan');
  document.body.classList.toggle('has-actionbar', view === 'note' || view === 'plan');
  if (view === 'history') renderHistory();
  try {
    window.sessionStorage.setItem('dross.view', view);
  } catch {
    /* ignore */
  }
}

function bindTabs() {
  const tabs = $$('.tab');
  for (const tab of tabs) {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
    tab.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(tab);
      let next = null;
      if (e.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
      else if (e.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
      else if (e.key === 'Home') next = tabs[0];
      else if (e.key === 'End') next = tabs[tabs.length - 1];
      if (next) {
        e.preventDefault();
        switchView(next.dataset.view, { focus: true });
      }
    });
  }
}

/* ════════════════════════ Métricas (matriz de puntos) ════════════════════════ */

function renderTimer(ms) {
  const t = formatDuration(ms);
  renderDots($('#timerDots'), t);
  $('#timerText').textContent = `Duración ${t}`;
}

function buildLevelMeter() {
  const meter = $('#levelMeter');
  meter.replaceChildren(...Array.from({ length: LEVEL_DOTS }, () => h('span', { class: 'lv' })));
}

function renderLevel(level) {
  const dots = $('#levelMeter').children;
  const lit = Math.round(level * LEVEL_DOTS);
  for (let i = 0; i < dots.length; i++) dots[i].classList.toggle('on', i < lit);
}

function updateMetrics() {
  const plan = state.note.plan;
  const count = planCount(plan);
  const total = planTotal(plan);
  renderDots($('#countDots'), String(count));
  $('#countText').textContent = `${count} procedimiento${count === 1 ? '' : 's'} CDT`;
  renderDots($('#totalDots'), formatNumber(total).replace(/\s/g, ' '));
  $('#totalText').textContent = `Total estimado ${formatMoney(total, state.prefs.currency)}`;
  $('#totalCurrency').textContent = state.prefs.currency;
  $('#planTotal').textContent = formatMoney(total, state.prefs.currency);
  const pb = $('#planBadge');
  pb.hidden = count === 0;
  pb.textContent = String(count);
  const n = state.note.advertencias.filter((a) => a.trim()).length;
  const wb = $('#warnBadge');
  wb.hidden = n === 0;
  wb.textContent = String(n);
  wb.setAttribute('aria-label', `${n} advertencias`);
  renderPhaseSummary();
  updateNoteStatus();
}

function updateNoteStatus() {
  const chip = $('#noteStatus');
  const s = state.note.sheets.estado;
  let text = 'Sin guardar';
  let tone = 'idle';
  if (state.savedSnapshot && !isDirty()) {
    text = 'Guardada';
    tone = 'ok';
  } else if (state.savedSnapshot) {
    text = 'Cambios sin guardar';
    tone = 'warn';
  }
  if (s === 'enviado' && !isDirty()) text += ' · en Sheets';
  else if (s === 'pendiente') {
    text += ' · Sheets pendiente';
    tone = 'warn';
  }
  chip.textContent = text;
  chip.dataset.tone = tone;
}

/* ════════════════════════ Formulario de la nota ════════════════════════ */

function touch() {
  state.note.actualizado = new Date().toISOString();
  saveDraft();
  updateMetrics();
}

function renderNoteFields() {
  for (const el of $$('[data-field]')) el.value = state.note[el.dataset.field] || '';
  $('#transcript').value = state.note.transcripcion || '';
  $('#consent').checked = Boolean(state.note.consentimiento.otorgado);
  renderWarnings();
  renderAiFindings();
  renderImages();
  updateConsentUI();
}

function bindNote() {
  for (const el of $$('[data-field]')) {
    el.addEventListener('input', () => {
      state.note[el.dataset.field] = el.value;
      touch();
    });
  }
  $('#addAiFinding').addEventListener('click', () => {
    state.note.hallazgos_imagen.push('');
    renderAiFindings();
    const inputs = $$('#aiImgList textarea');
    if (inputs.length) inputs[inputs.length - 1].focus();
    touch();
  });
  $('#addWarn').addEventListener('click', () => {
    state.note.advertencias.push('');
    renderWarnings();
    const inputs = $$('#warnList textarea');
    if (inputs.length) inputs[inputs.length - 1].focus();
    touch();
  });
}

function renderWarnings() {
  const list = $('#warnList');
  const items = state.note.advertencias;
  list.replaceChildren(
    ...items.map((text, i) => {
      const input = h('textarea', { rows: '2', 'aria-label': `Advertencia ${i + 1}`, class: 'warn-input' });
      input.value = text;
      input.addEventListener('input', () => {
        state.note.advertencias[i] = input.value;
        touch();
      });
      return h(
        'li',
        { class: 'warn-item' },
        h('span', { class: 'warn-dot', 'aria-hidden': 'true' }),
        input,
        h('button', {
          type: 'button',
          class: 'icon-btn icon-btn-sm',
          'aria-label': `Quitar advertencia ${i + 1}`,
          text: '×',
          onclick: () => {
            state.note.advertencias.splice(i, 1);
            renderWarnings();
            touch();
          },
        })
      );
    })
  );
  $('#warnEmpty').hidden = items.length > 0;
  $('#warnCard').classList.toggle('has-warnings', items.some((a) => a.trim()));
}

function renderAiFindings() {
  const n = state.note;
  const list = $('#aiImgList');
  list.replaceChildren(
    ...n.hallazgos_imagen.map((text, i) => {
      const input = h('textarea', { rows: '2', 'aria-label': `Hallazgo sugerido ${i + 1}`, class: 'warn-input' });
      input.value = text;
      input.addEventListener('input', () => {
        n.hallazgos_imagen[i] = input.value;
        touch();
      });
      return h(
        'li',
        { class: 'warn-item' },
        h('span', { class: 'warn-dot', 'aria-hidden': 'true' }),
        input,
        h('button', {
          type: 'button',
          class: 'icon-btn icon-btn-sm',
          'aria-label': `Quitar hallazgo ${i + 1}`,
          text: '×',
          onclick: () => {
            n.hallazgos_imagen.splice(i, 1);
            renderAiFindings();
            touch();
          },
        })
      );
    })
  );
  $('#aiImgEmpty').hidden = n.hallazgos_imagen.length > 0;
  $('#aiImgCard').hidden = !(n.imagenes.length || n.hallazgos_imagen.length);
  renderThumbStrip();
}

/* ════════════════════════ Imágenes clínicas ════════════════════════ */

let shownImageIds = [];

function thumbButton(img, i, { compact = false } = {}) {
  const pic = h('img', { alt: imageCaption(img, i), loading: 'lazy', decoding: 'async' });
  imageUrl(img.id).then((url) => {
    if (url) pic.src = url;
    else pic.alt = `${imageCaption(img, i)} (no disponible en este dispositivo)`;
  });
  return h(
    'button',
    { type: 'button', class: 'img-thumb', 'aria-label': `Ver ${imageCaption(img, i)}`, onclick: () => openImage(img, i) },
    pic,
    compact ? null : h('span', { class: 'img-num', text: String(i + 1) })
  );
}

function renderThumbStrip() {
  $('#aiImgThumbs').replaceChildren(...state.note.imagenes.map((img, i) => h('li', {}, thumbButton(img, i, { compact: true }))));
}

function renderImages() {
  const n = state.note;
  const keep = new Set(n.imagenes.map((m) => m.id));
  releaseImageUrls(shownImageIds.filter((id) => !keep.has(id)));
  shownImageIds = [...keep];
  const grid = $('#imageGrid');
  grid.replaceChildren(
    ...n.imagenes.map((img, i) => {
      const tipo = h(
        'select',
        { 'aria-label': `Tipo de la imagen ${i + 1}` },
        IMAGE_TYPES.map(([k, label]) => h('option', { value: k, text: label }))
      );
      tipo.value = img.tipo;
      tipo.addEventListener('change', () => {
        img.tipo = tipo.value;
        touch();
        renderThumbStrip();
      });
      const pieza = h('input', {
        type: 'text',
        value: img.pieza,
        placeholder: 'Pieza',
        'aria-label': `Pieza de la imagen ${i + 1} (Universal)`,
        title: 'Sistema Universal: 1–32 o A–T. Déjalo vacío si incluye varias piezas.',
        autocapitalize: 'characters',
        autocomplete: 'off',
        spellcheck: 'false',
        maxlength: '12',
      });
      pieza.setAttribute('aria-invalid', String(!validPieza(img.pieza)));
      pieza.addEventListener('input', () => {
        const v = pieza.value.toUpperCase();
        if (pieza.value !== v) pieza.value = v;
        img.pieza = v.trim();
        pieza.setAttribute('aria-invalid', String(!validPieza(img.pieza)));
        touch();
      });
      const meta = [h('span', { text: img.ancho ? `${img.ancho}×${img.alto}` : '' }), h('span', { text: img.bytes ? formatBytes(img.bytes) : '' })];
      if (img.drive && img.drive.url) meta.push(h('span', { class: 'ok', text: 'En Drive' }));
      return h(
        'li',
        { class: 'img-tile' },
        h(
          'div',
          { class: 'img-thumb-wrap' },
          thumbButton(img, i),
          h('button', {
            type: 'button',
            class: 'icon-btn icon-btn-sm img-remove',
            'aria-label': `Quitar la imagen ${i + 1}`,
            text: '×',
            onclick: () => removeImage(img.id),
          })
        ),
        h('div', { class: 'img-fields' }, tipo, pieza),
        h('p', { class: 'img-meta' }, meta)
      );
    })
  );
  $('#imagesEmpty').hidden = n.imagenes.length > 0;
  const full = n.imagenes.length >= MAX_IMAGES;
  const disabled = !n.consentimiento.otorgado || full || state.imageBusy;
  for (const id of ['photoInput', 'imageInput']) $(`#${id}`).disabled = disabled;
  for (const id of ['photoLabel', 'imageLabel']) $(`#${id}`).classList.toggle('is-disabled', disabled);
  $('#aiImgCard').hidden = !(n.imagenes.length || n.hallazgos_imagen.length);
  renderThumbStrip();
}

function setImagesMsg(text, tone = 'error') {
  const el = $('#imagesMsg');
  el.hidden = !text;
  el.textContent = text || '';
  el.dataset.tone = tone;
}

function guessType(name) {
  const s = String(name || '').toLowerCase();
  if (/pano|opg|orto/.test(s)) return 'panoramica';
  if (/aleta|bite|bw/.test(s)) return 'aleta';
  if (/peri|pa\b/.test(s)) return 'periapical';
  if (/cbct|tomo|cone/.test(s)) return 'cbct';
  if (/scan|escan|trios|itero|medit|stl/.test(s)) return 'escaner';
  return 'periapical';
}

async function addImageFiles(fileList, { fromCamera = false } = {}) {
  const n = state.note;
  const files = [...(fileList || [])];
  if (!files.length) return;
  if (!n.consentimiento.otorgado) {
    setImagesMsg('Confirma el consentimiento informado antes de adjuntar imágenes.', 'warn');
    return;
  }
  const room = MAX_IMAGES - n.imagenes.length;
  if (room <= 0) {
    setImagesMsg(`Máximo ${MAX_IMAGES} imágenes por nota.`, 'warn');
    return;
  }
  setImagesMsg('');
  state.imageBusy = true;
  renderImages();
  const errors = [];
  let added = 0;
  requestPersistence();
  for (const file of files.slice(0, room)) {
    try {
      const out = await processFile(file);
      const id = uid();
      await putImage({ id, noteId: n.id, blob: out.blob, thumb: out.thumb, mime: 'image/jpeg', creado: new Date().toISOString() });
      if (state.note !== n) break; // se cambió de nota mientras se procesaba
      n.imagenes.push(
        imageMeta({
          id,
          tipo: fromCamera ? 'periapical' : guessType(file.name),
          nombre: file.name || (fromCamera ? 'foto.jpg' : 'imagen.jpg'),
          ancho: out.width,
          alto: out.height,
          bytes: out.blob.size,
          creado: new Date().toISOString(),
        })
      );
      added++;
      touch();
      renderImages();
    } catch (err) {
      errors.push(err instanceof ImageError ? err.message : `No se pudo procesar "${file.name || 'la imagen'}".`);
      if (err && err.code === 'quota') break;
    }
  }
  state.imageBusy = false;
  renderImages();
  if (files.length > room) errors.push(`Solo se agregaron ${room === 1 ? '1 imagen' : `${room} imágenes`}: el máximo es ${MAX_IMAGES} por nota.`);
  if (errors.length) setImagesMsg(errors.join(' '), added ? 'warn' : 'error');
  if (added) toast(`${added === 1 ? '1 imagen adjunta' : `${added} imágenes adjuntas`}. Indica el tipo y la pieza.`, { type: 'ok' });
}

async function removeImage(id) {
  const n = state.note;
  const i = n.imagenes.findIndex((m) => m.id === id);
  if (i < 0) return;
  const ok = await confirmDialog('Quitar imagen', `¿Quitar la imagen ${i + 1} (${typeLabel(n.imagenes[i].tipo)}) de esta nota?`, 'Quitar', 'Cancelar', true);
  if (!ok) return;
  n.imagenes.splice(i, 1);
  touch();
  renderImages();
  gcImages();
}

async function openImage(img, i) {
  const dlg = $('#dlgImage');
  const pic = $('#imageFull');
  $('#imageTitle').textContent = imageCaption(img, i);
  pic.removeAttribute('src');
  pic.alt = imageCaption(img, i);
  $('#imageInfo').textContent = [img.ancho ? `${img.ancho}×${img.alto} px` : '', img.bytes ? formatBytes(img.bytes) : '', img.drive && img.drive.url ? 'Copia en Google Drive' : 'Solo en este dispositivo'].filter(Boolean).join(' · ');
  openDialog(dlg);
  const url = await imageUrl(img.id, { full: true });
  if (url) pic.src = url;
  else $('#imageInfo').textContent = 'La imagen no está en este dispositivo.';
}

function referencedImageIds() {
  const ids = new Set(state.note.imagenes.map((m) => m.id));
  for (const n of getHistory()) for (const m of n.imagenes || []) ids.add(m.id);
  return ids;
}

function gcImages() {
  collectGarbage(referencedImageIds()).catch(() => {});
}

function bindImages() {
  $('#photoInput').addEventListener('change', (e) => {
    addImageFiles(e.target.files, { fromCamera: true });
    e.target.value = '';
  });
  $('#imageInput').addEventListener('change', (e) => {
    addImageFiles(e.target.files);
    e.target.value = '';
  });
  const card = $('.images-card');
  card.addEventListener('dragover', (e) => {
    e.preventDefault();
    card.classList.add('is-drag');
  });
  card.addEventListener('dragleave', () => card.classList.remove('is-drag'));
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    card.classList.remove('is-drag');
    addImageFiles([...(e.dataTransfer.files || [])].filter((f) => /^image\//.test(f.type) || !f.type));
  });
  const pref = $('#prefAiImages');
  pref.checked = state.prefs.aiImages !== false;
  pref.addEventListener('change', () => {
    state.prefs.aiImages = pref.checked;
    savePrefs();
  });
}

/* ════════════════════════ Plan CDT ════════════════════════ */

function bindPlan() {
  $('#addRow').addEventListener('click', () => {
    state.note.plan.push(planItem({ fase: '' }));
    renderPlan();
    touch();
    const rows = $$('.plan-row');
    if (rows.length) $('input', rows[rows.length - 1]).focus();
  });
}

function renderPlan() {
  const container = $('#planRows');
  container.replaceChildren(...state.note.plan.map((it, i) => planRow(it, i)));
  $('#planEmpty').hidden = state.note.plan.length > 0;
}

function planRow(item, i) {
  const n = i + 1;
  const id = (k) => `p${i}-${k}`;
  const field = (k, label, input, cls) =>
    h('div', { class: `pf pf-${cls || k}` }, h('label', { for: id(k), text: label }), input);

  const cdt = h('input', {
    id: id('cdt'), type: 'text', list: 'cdtList', value: item.cdt, maxlength: '5', autocomplete: 'off',
    autocapitalize: 'characters', spellcheck: 'false'
  });
  const cdtHint = h('span', { class: 'pf-hint', id: id('cdt-hint') });
  cdt.setAttribute('aria-describedby', id('cdt-hint'));
  const desc = h('input', { id: id('desc'), type: 'text', value: item.descripcion, autocomplete: 'off' });
  const pieza = h('input', { id: id('pieza'), type: 'text', value: item.pieza, autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', title: 'Sistema Universal: 1–32 permanentes, A–T temporales' });
  const sup = h('input', { id: id('sup'), type: 'text', value: item.superficie, autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false' });
  const fase = h(
    'select',
    { id: id('fase') },
    h('option', { value: '', text: '— Sin asignar —' }),
    FASES.map((f) => h('option', { value: f, text: f }))
  );
  fase.value = item.fase;
  const costo = h('input', {
    id: id('costo'), type: 'text', inputmode: 'decimal', autocomplete: 'off',
    value: item.costo === '' ? '' : String(item.costo),
  });

  const validateCdt = () => {
    const v = item.cdt;
    let msg = '';
    let invalid = false;
    if (v && !/^D\d{4}$/.test(v)) {
      invalid = v.length >= 5;
      msg = invalid ? 'Formato: D + 4 dígitos' : '';
    } else if (v && !state.catalogMap.has(v)) {
      msg = 'Fuera del catálogo base';
    }
    cdtHint.textContent = msg;
    cdt.setAttribute('aria-invalid', String(invalid));
  };

  cdt.addEventListener('input', () => {
    const v = cdt.value.toUpperCase().replace(/\s+/g, '');
    if (cdt.value !== v) cdt.value = v;
    const prev = item.cdt;
    item.cdt = v;
    const known = state.catalogMap.get(v);
    const prevDesc = state.catalogMap.get(prev);
    if (known && (!item.descripcion.trim() || item.descripcion === prevDesc || state.catalogDescs.has(item.descripcion))) {
      item.descripcion = known;
      desc.value = known;
    }
    validateCdt();
    touch();
  });
  desc.addEventListener('input', () => {
    item.descripcion = desc.value;
    touch();
  });
  pieza.addEventListener('input', () => {
    const v = pieza.value.toUpperCase();
    if (pieza.value !== v) pieza.value = v;
    item.pieza = v.trim();
    pieza.setAttribute('aria-invalid', String(!validPieza(item.pieza)));
    touch();
  });
  sup.addEventListener('input', () => {
    const v = sup.value.toUpperCase();
    if (sup.value !== v) sup.value = v;
    item.superficie = v.replace(/\s+/g, '');
    sup.setAttribute('aria-invalid', String(!validSurface(item.superficie)));
    touch();
  });
  fase.addEventListener('change', () => {
    item.fase = fase.value;
    touch();
  });
  costo.addEventListener('input', () => {
    const raw = costo.value.trim();
    const parsed = parseCost(raw);
    item.costo = parsed;
    costo.setAttribute('aria-invalid', String(raw !== '' && parsed === ''));
    touch();
  });
  costo.addEventListener('blur', () => {
    if (typeof item.costo === 'number') costo.value = item.costo.toFixed(2);
  });

  validateCdt();
  pieza.setAttribute('aria-invalid', String(!validPieza(item.pieza)));
  sup.setAttribute('aria-invalid', String(!validSurface(item.superficie)));

  const remove = h(
    'button',
    {
      type: 'button',
      class: 'icon-btn icon-btn-sm plan-remove',
      'aria-label': `Quitar procedimiento ${n}`,
      onclick: async () => {
        const label = item.cdt || item.descripcion || `fila ${n}`;
        if ((item.cdt || item.descripcion) && !(await confirmDialog('Quitar procedimiento', `¿Quitar "${label}" del plan?`, 'Quitar'))) return;
        state.note.plan.splice(i, 1);
        renderPlan();
        touch();
      },
    },
    svgIcon('M6 6l12 12M18 6L6 18')
  );

  return h(
    'div',
    { class: 'plan-row', role: 'group', 'aria-label': `Procedimiento ${n}` },
    h('span', { class: 'plan-index', 'aria-hidden': 'true', text: String(n).padStart(2, '0') }),
    h('div', { class: `pf pf-cdt` }, h('label', { for: id('cdt'), text: 'CDT' }), cdt, cdtHint),
    field('pieza', 'Pieza (Univ.)', pieza),
    field('sup', 'Superficie', sup),
    field('desc', 'Descripción', desc),
    field('fase', 'Fase', fase),
    field('costo', `Costo (${state.prefs.currency})`, costo),
    remove
  );
}

function svgIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ico');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', d);
  svg.append(p);
  return svg;
}

function groupByPhase(plan) {
  const groups = [...FASES, ''].map((f) => ({ fase: f, items: plan.filter((it) => (it.cdt || it.descripcion) && it.fase === f) }));
  return groups.filter((g) => g.items.length);
}

function renderPhaseSummary() {
  const box = $('#phaseSummary');
  const groups = groupByPhase(state.note.plan);
  box.replaceChildren(
    ...groups.map((g) =>
      h(
        'div',
        { class: 'phase-chip', dataset: { phase: phaseKey(g.fase) } },
        h('span', { class: 'phase-name', text: g.fase || 'Sin fase' }),
        h('span', { class: 'phase-val', text: `${g.items.length} · ${formatMoney(planTotal(g.items), state.prefs.currency)}` })
      )
    )
  );
}

function phaseKey(f) {
  return ['hoy', 'urgente', 'f1', 'f2', 'f3'][FASES.indexOf(f)] || 'none';
}

function loadCatalogIntoUI(catalog) {
  state.catalog = catalog;
  state.catalogMap = new Map(catalog.map((c) => [c.code, c.desc]));
  state.catalogDescs = new Set(catalog.map((c) => c.desc));
  $('#cdtList').replaceChildren(...catalog.map((c) => h('option', { value: c.code, label: `${c.code} · ${c.desc}` })));
}

async function loadCatalog() {
  const cached = storage.get(KEYS.catalog, null);
  if (Array.isArray(cached) && cached.length) loadCatalogIntoUI(cached);
  try {
    const { catalog } = await api('/api/catalog', { retries: 2 });
    if (Array.isArray(catalog)) {
      loadCatalogIntoUI(catalog);
      storage.set(KEYS.catalog, catalog);
      renderPlan();
    }
  } catch {
    /* se usa la copia en caché */
  }
}

/* ════════════════════════ Vista previa ════════════════════════ */

/* ════════════════════════ Reporte bilingüe ════════════════════════ */

const PHASE_EN = {
  'Realizado hoy': 'Completed today',
  Urgente: 'Urgent',
  'Fase 1 · Control': 'Phase 1 · Disease control',
  'Fase 2 · Restaurador': 'Phase 2 · Restorative',
  'Fase 3 · Mantenimiento': 'Phase 3 · Maintenance',
};

const REPORT_TEXT = {
  es: {
    doc: 'Nota clínica SOAP',
    patient: 'Paciente', date: 'Fecha', age: 'Edad', next: 'Próxima cita',
    warn: 'Advertencias para revisión',
    warnHint: 'Revísalas antes de tomar decisiones clínicas o de facturación.',
    noWarn: 'Sin advertencias.',
    S: 'Subjetivo', O: 'Objetivo', A: 'Análisis', P: 'Plan',
    plan: 'Plan de tratamiento por fase', noPhase: 'Sin fase asignada', noProc: 'Sin procedimientos.',
    cols: ['CDT', 'Descripción', 'Pieza', 'Sup.', 'Costo'], subtotal: 'Subtotal', total: 'Total general estimado',
    procs: 'Procedimientos',
    images: 'Imágenes adjuntas', ai: 'Hallazgos sugeridos por IA en imágenes (no diagnósticos)',
    disclaimer: 'Los códigos CDT son sugerencias; confírmalos con el manual vigente de la ADA antes de facturar. Nota generada con asistencia de IA: requiere revisión y firma del odontólogo.',
    generated: 'Generado',
  },
  en: {
    doc: 'SOAP clinical note',
    patient: 'Patient', date: 'Date', age: 'Age', next: 'Next visit',
    warn: 'Warnings for review',
    warnHint: 'Review them before making clinical or billing decisions.',
    noWarn: 'No warnings.',
    S: 'Subjective', O: 'Objective', A: 'Assessment', P: 'Plan',
    plan: 'Treatment plan by phase', noPhase: 'No phase assigned', noProc: 'No procedures.',
    cols: ['CDT', 'Description', 'Tooth', 'Surf.', 'Fee'], subtotal: 'Subtotal', total: 'Estimated grand total',
    procs: 'Procedures',
    images: 'Attached images', ai: 'AI-suggested image findings (non-diagnostic)',
    disclaimer: 'CDT codes are suggestions; verify them against the current ADA CDT manual before submitting claims. AI-assisted note: requires review and signature by the treating dentist.',
    generated: 'Generated',
    translated: 'English version translated with AI from the Spanish original. Verify it before clinical or billing use.',
  },
};

const TRANSLATE_TIMEOUT_MS = 95000;

const phaseLabel = (f, lang) => (lang === 'en' ? PHASE_EN[f] || f : f);

/** Huella del contenido traducible: si cambia, la traducción al inglés quedó desactualizada. */
function englishHash(note) {
  const c = coreOf(note);
  delete c.imagenes;
  return hashText(JSON.stringify(c));
}

const englishFresh = (note) => Boolean(note.en && note.en.nota && note.en.hash === englishHash(note));

/** Nota en el idioma pedido (en inglés solo si la traducción está al día). */
function noteInLang(note, lang) {
  if (lang !== 'en') return note;
  if (!englishFresh(note)) return null;
  return { ...note.en.nota, imagenes: note.imagenes };
}

function buildPreview(source, lang = 'es') {
  const t = REPORT_TEXT[lang];
  const note = noteInLang(source, lang);
  if (!note) return [];
  const cur = state.prefs.currency;
  const money = (n) => formatMoney(n, cur, lang);
  const row = (label, value) => h('div', { class: 'pv-meta-item' }, h('span', { class: 'pv-k', text: label }), h('span', { class: 'pv-v', text: value || '—' }));
  const section = (letter, title, text) =>
    h('section', { class: 'pv-soap' }, h('h3', {}, h('span', { class: 'soap-letter', text: letter }), title), h('p', { class: 'pv-text', text: text || '—' }));

  const groups = groupByPhase(note.plan);
  const tables = groups.map((g) =>
    h(
      'section',
      { class: 'pv-phase', dataset: { phase: phaseKey(g.fase) } },
      h('h4', { text: g.fase ? phaseLabel(g.fase, lang) : t.noPhase }),
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'pv-table' },
          h('caption', { class: 'sr-only', text: `${t.procs}: ${g.fase ? phaseLabel(g.fase, lang) : t.noPhase}` }),
          h('thead', {}, h('tr', {}, t.cols.map((c) => h('th', { scope: 'col', text: c })))),
          h(
            'tbody',
            {},
            g.items.map((it) =>
              h(
                'tr',
                {},
                h('td', { class: 'mono', text: it.cdt || '—' }),
                h('td', { text: it.descripcion || '—' }),
                h('td', { class: 'mono', text: it.pieza || '—' }),
                h('td', { class: 'mono', text: it.superficie || '—' }),
                h('td', { class: 'num', text: typeof it.costo === 'number' ? money(it.costo) : '—' })
              )
            )
          ),
          h('tfoot', {}, h('tr', {}, h('th', { scope: 'row', colspan: '4', text: t.subtotal }), h('td', { class: 'num', text: money(planTotal(g.items)) })))
        )
      )
    )
  );

  const warnings = (note.advertencias || []).filter((a) => a.trim());
  const findings = (note.hallazgos_imagen || []).filter((a) => a.trim());
  const imgs = note.imagenes || [];
  const imageSection = imgs.length
    ? h(
        'section',
        { class: 'pv-images' },
        h('h3', { text: t.images }),
        h(
          'ul',
          { class: 'pv-image-grid' },
          imgs.map((img, i) => {
            const pic = h('img', { alt: imageCaption(img, i, lang) });
            imageUrl(img.id).then((url) => {
              if (url) pic.src = url;
            });
            return h('li', {}, h('figure', {}, pic, h('figcaption', { text: imageCaption(img, i, lang) })));
          })
        )
      )
    : null;
  const aiSection = findings.length
    ? h('section', { class: 'pv-ai' }, h('h3', { text: t.ai }), h('ul', {}, findings.map((w) => h('li', { text: w }))))
    : null;
  const warnSection = h(
    'section',
    { class: `pv-warn${warnings.length ? '' : ' is-empty'}`, role: 'note' },
    h('h3', {}, h('span', { class: 'pv-warn-icon', 'aria-hidden': 'true', text: '⚠' }), `${t.warn}${warnings.length ? ` (${warnings.length})` : ''}`),
    warnings.length ? h('p', { class: 'pv-warn-hint', text: t.warnHint }) : null,
    warnings.length ? h('ol', {}, warnings.map((w) => h('li', { text: w }))) : h('p', { class: 'pv-warn-hint', text: t.noWarn })
  );

  return [
    h(
      'header',
      { class: 'pv-doc-head', lang },
      h('p', { class: 'pv-doc-brand', text: 'DR.OSS SOAP notes' }),
      h('h2', { class: 'pv-doc-title', text: t.doc }),
      h('p', { class: 'pv-doc-sub', text: `${note.paciente || '—'} · ${note.fecha || '—'} · ${t.generated} ${new Date().toLocaleString(lang === 'en' ? 'en-US' : 'es-419', { dateStyle: 'medium', timeStyle: 'short' })}` })
    ),
    h('div', { class: 'pv-meta', lang }, row(t.patient, note.paciente), row(t.date, note.fecha), row(t.age, note.edad), row(t.next, note.proxima_cita)),
    lang === 'en' ? h('p', { class: 'pv-translated', text: t.translated }) : null,
    warnSection,
    section('S', t.S, note.S),
    section('O', t.O, note.O),
    section('A', t.A, note.A),
    section('P', t.P, note.P),
    aiSection,
    imageSection,
    h('section', { class: 'pv-plan' }, h('h3', { text: t.plan }), tables.length ? tables : h('p', { class: 'hint', text: t.noProc })),
    h('div', { class: 'pv-total' }, h('span', { text: t.total }), h('strong', { text: money(planTotal(note.plan)) })),
    h('p', { class: 'pv-disclaimer', text: t.disclaimer }),
  ].filter(Boolean);
}

/** Contenido del reporte para "es", "en" o "both" (español, salto de página e inglés). */
function reportNodes(note, mode) {
  if (mode === 'both') {
    const en = buildPreview(note, 'en');
    return [
      h('div', { class: 'pv-lang-block', lang: 'es' }, buildPreview(note, 'es')),
      en.length ? h('div', { class: 'pv-lang-block pv-page-break', lang: 'en' }, en) : null,
    ].filter(Boolean);
  }
  return buildPreview(note, mode);
}

function setEnglish(id, en) {
  if (state.note && state.note.id === id) {
    state.note.en = en;
    saveDraft();
  }
  const list = getHistory();
  const item = list.find((n) => n.id === id);
  if (item) {
    item.en = en;
    setHistory(list);
  }
}

/** Traduce la nota al inglés (o reutiliza la traducción vigente). */
async function ensureEnglish(note, { force = false } = {}) {
  if (!force && englishFresh(note)) return note.en.nota;
  if (state.translating && state.translating.id === note.id) return state.translating.promise;
  const hash = englishHash(note);
  // Nunca se queda "pensando": se corta a los 95 s con un mensaje claro.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TRANSLATE_TIMEOUT_MS);
  const promise = api('/api/translate', { method: 'POST', body: { nota: noteForServer(note) }, signal: ctrl.signal })
    .catch((err) => {
      if (err && err.name === 'AbortError') {
        throw new ApiError('La IA tardó demasiado en traducir. Pulsa “Reintentar traducción” en un momento.', 0, 'translate_timeout');
      }
      throw err;
    })
    .then(({ nota }) => {
      const en = { hash, nota, fecha: new Date().toISOString() };
      note.en = en;
      setEnglish(note.id, en);
      return nota;
    })
    .finally(() => {
      clearTimeout(timer);
      if (state.translating && state.translating.promise === promise) state.translating = null;
    });
  state.translating = { id: note.id, promise };
  return promise;
}

function setPreviewStatus(text, tone = '') {
  const el = $('#previewLangStatus');
  el.textContent = text || '';
  el.dataset.tone = tone;
}

async function renderPreviewMode({ force = false } = {}) {
  const note = state.previewNote;
  const mode = state.previewMode;
  for (const b of $$('.seg-btn')) b.setAttribute('aria-pressed', String(b.dataset.lang === mode));
  const retry = $('#retranslateBtn');
  retry.hidden = true;
  retry.textContent = 'Actualizar traducción';
  const body = $('#previewBody');
  const needsEn = mode === 'en' || mode === 'both';
  if (needsEn && (force || !englishFresh(note))) {
    // Mientras traduce, se ve (y se puede imprimir) el español; nunca queda bloqueado.
    const pending = h('p', { class: 'pv-translating', role: 'status', text: 'Preparando la versión en inglés…' });
    body.replaceChildren(...buildPreview(note, 'es'), ...(mode === 'both' ? [pending] : []));
    syncPrint(note, 'es');
    const started = Date.now();
    const label = note.en && !force ? 'La nota cambió: actualizando la traducción al inglés' : 'Traduciendo al inglés con IA';
    const tick = () => setPreviewStatus(`${label}… ${Math.round((Date.now() - started) / 1000)} s · mientras tanto puedes imprimir en español.`, 'info');
    tick();
    const clock = setInterval(tick, 1000);
    try {
      await ensureEnglish(note, { force });
    } catch (err) {
      if (state.previewNote !== note || state.previewMode !== mode) return;
      pending.remove();
      setPreviewStatus(`No se pudo traducir: ${err.message}`, 'error');
      retry.textContent = 'Reintentar traducción';
      retry.hidden = false;
      return;
    } finally {
      clearInterval(clock);
    }
    if (state.previewNote !== note || state.previewMode !== mode) return;
  }
  body.replaceChildren(...reportNodes(note, mode));
  body.scrollTop = 0;
  syncPrint(note, mode);
  if (needsEn) {
    setPreviewStatus(`Traducción al inglés hecha con IA${note.en ? ` (${fmtDateTime(note.en.fecha)})` : ''}. Revísala antes de usarla en reclamos.`);
    retry.hidden = false;
  } else {
    setPreviewStatus('');
  }
}

function showPreview(note = state.note) {
  state.previewNote = note;
  state.previewMode = ['es', 'en', 'both'].includes(state.prefs.reportLang) ? state.prefs.reportLang : 'es';
  $('#previewSave').hidden = note !== state.note;
  openDialog($('#dlgPreview'));
  renderPreviewMode();
}

/* ── Impresión / PDF ──────────────────────────────────────────── */

/**
 * Mantiene #printRoot (fuera del diálogo) igual a lo que muestra la vista previa,
 * para que cualquier forma de imprimir (botón, ⌘P, Compartir → Imprimir en
 * Safari) produzca el reporte completo desde el encabezado.
 */
function syncPrint(note, mode) {
  const usable = (mode === 'en' || mode === 'both') && !englishFresh(note) ? 'es' : mode;
  $('#printRoot').replaceChildren(...reportNodes(note, usable));
  $('#printRoot').dataset.mode = usable;
}

function printReport() {
  const note = state.previewNote || state.note;
  if (!$('#printRoot').childElementCount) syncPrint(note, state.previewMode || 'es');
  const wanted = state.previewMode || 'es';
  if (wanted !== 'es' && $('#printRoot').dataset.mode === 'es') {
    toast('La versión en inglés aún no está lista: se imprime en español. Vuelve a imprimir cuando termine la traducción.', { type: 'warn', timeout: 7000 });
  }
  window.scrollTo(0, 0);
  window.print(); // directo en el toque: Safari puede bloquear print() tras una espera
}

function bindPreviewLang() {
  for (const b of $$('.seg-btn')) {
    b.addEventListener('click', () => {
      state.previewMode = b.dataset.lang;
      state.prefs.reportLang = b.dataset.lang;
      savePrefs();
      renderPreviewMode();
    });
  }
  $('#retranslateBtn').addEventListener('click', () => renderPreviewMode({ force: true }));
  // Impresión desde el menú del navegador sin pasar por "Imprimir / PDF".
  window.addEventListener('beforeprint', () => {
    if (!$('#dlgPreview').open || !$('#printRoot').childElementCount) syncPrint(state.note, 'es');
  });
}

/* ════════════════════════ Guardar / Google Sheets ════════════════════════ */

function noteForServer(note) {
  return coreOf(note);
}

async function saveNote() {
  const note = state.note;
  if (!hasClinicalContent(note)) {
    toast('La nota está vacía. Genera o escribe la nota antes de guardar.', { type: 'warn' });
    return;
  }
  const wasSent = note.sheets.estado === 'enviado';
  const changed = isDirty();
  note.actualizado = new Date().toISOString();
  const r = upsertHistory(note);
  state.savedSnapshot = snapshot(note);
  saveDraft.flush();
  if (r.ok) toast(r.persisted === false ? 'Nota guardada (solo en memoria en este modo).' : 'Nota guardada en el historial local.', { type: 'ok' });
  updateNoteStatus();

  if (wasSent && !changed) return;
  if (wasSent && changed) {
    const ok = await confirmDialog(
      'Nota ya enviada a Google Sheets',
      'Esta nota ya se envió antes. ¿Agregar una nueva fila con la versión actualizada?',
      'Enviar versión actualizada',
      'Solo guardar'
    );
    if (!ok) return;
  }
  await sendToSheets(note.id, { confirmResend: false });
}

function findNote(id) {
  if (state.note && state.note.id === id) return state.note;
  return getHistory().find((n) => n.id === id) || null;
}

function setSheetsState(id, patch) {
  if (state.note && state.note.id === id) {
    Object.assign(state.note.sheets, patch);
    saveDraft();
    updateNoteStatus();
  }
  const list = getHistory();
  const item = list.find((n) => n.id === id);
  if (item) {
    Object.assign(item.sheets, patch);
    setHistory(list);
  }
  if (state.view === 'history') renderHistory();
}

async function sendToSheets(id, { confirmResend = true, silent = false } = {}) {
  let note = findNote(id);
  if (!note) return;
  if (!hasClinicalContent(note)) {
    toast('La nota está vacía.', { type: 'warn' });
    return;
  }
  if (state.config && state.config.sheets && !state.config.sheets.configured) {
    if (!silent) toast('Google Sheets no está configurado en el servidor (GOOGLE_SCRIPT_URL y SHEETS_TOKEN). La nota queda guardada en este dispositivo.', { type: 'warn', timeout: 9000 });
    setSheetsState(id, { estado: 'no_configurado' });
    return;
  }
  if (confirmResend && note.sheets.estado === 'enviado') {
    const ok = await confirmDialog('Enviar de nuevo', `Esta nota ya se envió el ${fmtDateTime(note.sheets.fecha)}. ¿Agregar otra fila en Google Sheets?`, 'Enviar de nuevo');
    if (!ok) return;
  }
  // Asegura que la nota exista en el historial para poder reintentar.
  if (note === state.note && !getHistory().some((n) => n.id === id)) {
    upsertHistory(note);
    state.savedSnapshot = snapshot(note);
  }
  note = findNote(id);
  setSheetsState(id, { estado: 'enviando' });
  try {
    const mode = ['es', 'en', 'both'].includes(state.prefs.sheetsLang) ? state.prefs.sheetsLang : 'es';
    const idiomas = mode === 'both' ? ['es', 'en'] : [mode];
    const en = idiomas.includes('en') ? await ensureEnglish(note) : null;
    const res = await api('/api/sheets', { method: 'POST', body: await sheetsBody(note, { en, idiomas }) });
    if (res && Array.isArray(res.imagenes)) setImageLinks(id, res.imagenes);
    setSheetsState(id, { estado: 'enviado', fecha: new Date().toISOString(), error: '', intentos: 0 });
    if (!silent) toast('Enviado a Google Sheets.', { type: 'ok' });
  } catch (err) {
    const permanent = ['sheets_not_configured', 'sheets_unauthorized', 'sheets_script_config', 'sheets_bad_request', 'sheets_bad_response', 'sheets_script_outdated', 'sheets_drive_denied', 'sheets_bad_url', 'no_note', 'no_translation', 'llm_not_configured', 'llm_auth', 'bad_image', 'image_too_large', 'images_too_large', 'too_many_images'];
    if (err.status === 401) {
      setSheetsState(id, { estado: 'pendiente', error: err.message });
      return;
    }
    if (permanent.includes(err.code)) {
      setSheetsState(id, { estado: err.code === 'sheets_not_configured' ? 'no_configurado' : 'error', error: err.message });
      if (!silent) toast(err.message, { type: 'error', timeout: 9000 });
      return;
    }
    const intentos = (note.sheets.intentos || 0) + 1;
    const giveUp = intentos >= SHEETS_MAX_ATTEMPTS;
    setSheetsState(id, { estado: giveUp ? 'error' : 'pendiente', error: err.message, intentos });
    if (!silent) {
      toast(giveUp ? `No se pudo enviar a Google Sheets: ${err.message}` : 'No se pudo enviar a Google Sheets. Se reintentará automáticamente.', { type: giveUp ? 'error' : 'warn' });
    }
    if (!giveUp) scheduleSheetsRetry(intentos);
  }
}

/** JSON si no hay imágenes nuevas; multipart con las imágenes guardadas si las hay. */
async function sheetsBody(note, { en = null, idiomas = ['es'] } = {}) {
  const nota = { ...noteForServer(note), id: note.id };
  const imagenes = (note.imagenes || []).map((img, i) => ({
    id: img.id,
    n: i + 1,
    tipo: typeLabel(img.tipo),
    tipo_en: typeLabel(img.tipo, 'en'),
    pieza: img.pieza,
    url: img.drive && img.drive.url ? img.drive.url : '',
  }));
  const pending = imagenes.filter((m) => !m.url);
  if (!pending.length) return { nota, imagenes, en, idiomas };
  const form = new FormData();
  for (const m of pending) {
    const rec = await getImage(m.id);
    if (rec && rec.blob) form.append('imagen', rec.blob, `${m.id}.jpg`);
    else m.missing = true;
  }
  form.append('payload', JSON.stringify({ nota, imagenes, en, idiomas }));
  return form;
}

function setImageLinks(noteId, links) {
  const apply = (n) => {
    for (const l of links) {
      const img = (n.imagenes || []).find((m) => m.id === l.id);
      if (img && l.url) img.drive = { url: String(l.url) };
    }
  };
  if (state.note && state.note.id === noteId) {
    apply(state.note);
    saveDraft();
    renderImages();
  }
  const list = getHistory();
  const item = list.find((n) => n.id === noteId);
  if (item) {
    apply(item);
    setHistory(list);
  }
}

function scheduleSheetsRetry(attempt = 1) {
  clearTimeout(state.sheetsTimer);
  const delay = SHEETS_RETRY_DELAYS[Math.min(attempt - 1, SHEETS_RETRY_DELAYS.length - 1)];
  state.sheetsTimer = setTimeout(retryPendingSheets, delay);
}

async function retryPendingSheets() {
  if (navigator.onLine === false) return;
  const pending = getHistory().filter((n) => n.sheets.estado === 'pendiente');
  for (const n of pending) await sendToSheets(n.id, { confirmResend: false, silent: true });
  const stillPending = getHistory().filter((n) => n.sheets.estado === 'pendiente');
  if (stillPending.length) scheduleSheetsRetry(Math.max(...stillPending.map((n) => n.sheets.intentos || 1)));
  else if (pending.length) toast('Notas pendientes enviadas a Google Sheets.', { type: 'ok' });
}

/* ════════════════════════ Filas TSV / CSV ════════════════════════ */

function planToString(plan) {
  return plan
    .filter((it) => it.cdt || it.descripcion)
    .map((it) =>
      [
        it.cdt || `[sin código: ${it.descripcion}]`,
        it.pieza ? `#${it.pieza}` : '',
        it.superficie,
        it.fase,
        typeof it.costo === 'number' ? it.costo.toFixed(2) : '',
      ]
        .filter(Boolean)
        .join(' ')
    )
    .join('; ');
}

function sheetRow(note) {
  return [
    note.fecha, note.paciente, note.edad, note.S, note.O, note.A, note.P, planToString(note.plan),
    planTotal(note.plan).toFixed(2), note.proxima_cita, note.advertencias.filter((a) => a.trim()).join(' | '),
    (note.imagenes || []).map((img, i) => `${imageCaption(img, i)}: ${img.drive && img.drive.url ? img.drive.url : 'solo en el dispositivo'}`).join(' | '),
    (note.hallazgos_imagen || []).filter((a) => a.trim()).join(' | '),
  ];
}

/** Evita que hojas de cálculo interpreten el texto como fórmula. */
function neutralize(v) {
  const s = String(v ?? '');
  return /^[=+\-@\t\r]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s) ? `'${s}` : s;
}

function toTsv(note) {
  return sheetRow(note).map((c) => neutralize(String(c).replace(/\t/g, ' ').replace(/\r?\n+/g, ' / '))).join('\t');
}

function csvCell(v, sep) {
  const s = neutralize(v);
  return /["\r\n]/.test(s) || s.includes(sep) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv() {
  const list = getHistory();
  if (!list.length) {
    toast('No hay notas para exportar.', { type: 'warn' });
    return;
  }
  const sep = state.prefs.csvSep === ';' ? ';' : ',';
  const lines = [SHEET_HEADERS, ...list.map(sheetRow)].map((r) => r.map((c) => csvCell(c, sep)).join(sep));
  const blob = new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: `dross-notas-${todayISO()}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`CSV exportado (${list.length} nota${list.length === 1 ? '' : 's'}).`, { type: 'ok' });
}

/* ════════════════════════ Historial ════════════════════════ */

function fmtDateTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('es-419', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return iso;
  }
}

const SHEETS_LABEL = {
  no_enviado: ['No enviada a Sheets', 'idle'],
  enviando: ['Enviando…', 'info'],
  enviado: ['En Google Sheets', 'ok'],
  pendiente: ['Sheets: reintento pendiente', 'warn'],
  error: ['Sheets: error', 'error'],
  no_configurado: ['Sheets no configurado', 'idle'],
};

function renderHistory() {
  const q = $('#historySearch').value.trim().toLowerCase();
  const list = getHistory().filter((n) => {
    if (!q) return true;
    return [n.paciente, n.fecha, n.A, ...n.plan.map((p) => p.cdt)].join(' ').toLowerCase().includes(q);
  });
  const ul = $('#historyList');
  ul.replaceChildren(
    ...list.map((n) => {
      const [label, tone] = SHEETS_LABEL[n.sheets.estado] || SHEETS_LABEL.no_enviado;
      const count = planCount(n.plan);
      const warn = n.advertencias.filter((a) => a.trim()).length;
      return h(
        'li',
        { class: 'history-item card' },
        h(
          'div',
          { class: 'hi-main' },
          h('h3', { class: 'hi-name', text: n.paciente || 'Paciente sin nombre' }),
          h(
            'p',
            { class: 'hi-meta' },
            h('span', { text: n.fecha || '—' }),
            h('span', { text: `${count} proc.` }),
            h('span', { text: formatMoney(planTotal(n.plan), state.prefs.currency) }),
            warn ? h('span', { class: 'hi-warn', text: `${warn} advert.` }) : null
          ),
          h('span', { class: 'chip', dataset: { tone }, text: label, title: n.sheets.error || '' })
        ),
        h(
          'div',
          { class: 'hi-actions' },
          h('button', { type: 'button', class: 'btn btn-light btn-sm', text: 'Abrir / editar', onclick: () => openFromHistory(n.id) }),
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Vista previa', onclick: () => showPreview(n) }),
          h('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            text: 'Copiar fila (TSV)',
            onclick: async () => toast((await copyText(toTsv(n))) ? 'Fila copiada. Pégala en Google Sheets.' : 'No se pudo copiar al portapapeles.', { type: 'info' }),
          }),
          n.sheets.estado !== 'enviado'
            ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Enviar a Sheets', onclick: () => sendToSheets(n.id) })
            : null,
          h('button', { type: 'button', class: 'btn btn-danger btn-sm', text: 'Eliminar', onclick: () => deleteFromHistory(n.id) })
        )
      );
    })
  );
  $('#historyEmpty').hidden = list.length > 0;
  $('#historyEmpty').textContent = q ? 'Sin resultados para esta búsqueda.' : 'Aún no hay notas guardadas.';
}

async function openFromHistory(id) {
  const n = getHistory().find((x) => x.id === id);
  if (!n) return;
  if (state.note.id !== id && isDirty() && hasClinicalContent(state.note)) {
    const ok = await confirmDialog('Cambios sin guardar', 'La nota actual tiene cambios sin guardar. ¿Abrir otra nota y descartarlos?', 'Abrir y descartar');
    if (!ok) return;
  }
  loadNote(n, { saved: true });
  switchView('note');
  toast(`Nota de ${n.paciente || 'paciente sin nombre'} abierta.`);
}

async function deleteFromHistory(id) {
  const n = getHistory().find((x) => x.id === id);
  if (!n) return;
  const ok = await confirmDialog('Eliminar nota', `¿Eliminar definitivamente la nota de ${n.paciente || 'paciente sin nombre'} (${n.fecha})? Esta acción no se puede deshacer en este dispositivo.`, 'Eliminar', 'Cancelar', true);
  if (!ok) return;
  setHistory(getHistory().filter((x) => x.id !== id));
  gcImages();
  if (state.note.id === id) {
    state.savedSnapshot = '';
    updateNoteStatus();
  }
  renderHistory();
  toast('Nota eliminada.');
}

/* ════════════════════════ Cargar / nueva nota ════════════════════════ */

function loadNote(note, { saved = false } = {}) {
  state.note = normalizeLoaded(note);
  state.savedSnapshot = saved ? snapshot(state.note) : '';
  renderNoteFields();
  renderPlan();
  updateMetrics();
  saveDraft();
}

async function newNote() {
  if (state.recording) {
    toast('Detén la grabación antes de iniciar una nota nueva.', { type: 'warn' });
    return;
  }
  if (isDirty() && (hasClinicalContent(state.note) || state.note.transcripcion.trim())) {
    const ok = await confirmDialog('Nueva nota', 'Hay cambios sin guardar. ¿Descartarlos y empezar una nota nueva?', 'Descartar y crear');
    if (!ok) return;
  }
  clearAudio();
  loadNote(emptyNote());
  gcImages();
  setImagesMsg('');
  setRecMessage('');
  setUploadMsg('');
  renderTimer(0);
  switchView('capture');
  $('#consent').focus();
}

/* ════════════════════════ Consentimiento ════════════════════════ */

function updateConsentUI() {
  const ok = Boolean(state.note.consentimiento.otorgado);
  const busy = state.busyRec || Boolean(state.upload);
  $('#recBtn').disabled = busy || (!ok && !state.recording);
  $('#fileInput').disabled = !ok || Boolean(state.upload) || state.recording;
  $('#fileLabel').classList.toggle('is-disabled', $('#fileInput').disabled);
  $('#recHint').textContent = ok
    ? state.recording
      ? 'Pulsa para detener. La transcripción se completa al cerrar.'
      : 'Pulsa para grabar la consulta.'
    : 'Confirma el consentimiento informado para habilitar la grabación y la subida de audio.';
  $('#retranscribeBtn').disabled = !ok || Boolean(state.upload) || state.recording;
  if (state.note) renderImages();
}

function bindConsent() {
  $('#consent').addEventListener('change', (e) => {
    const on = e.target.checked;
    state.note.consentimiento = { otorgado: on, fecha: on ? new Date().toISOString() : '' };
    updateConsentUI();
    saveDraft();
  });
}

/* ════════════════════════ Grabación en vivo ════════════════════════ */

const REC_STATES = {
  idle: ['Lista', 'idle'],
  starting: ['Iniciando…', 'info'],
  connecting: ['Conectando…', 'info'],
  live: ['En vivo', 'live'],
  reconnecting: ['Reconectando…', 'warn'],
  local: ['Grabando (sin vivo)', 'warn'],
  stopping: ['Finalizando…', 'info'],
};

function setRecStatus(s, detail) {
  const [text, tone] = REC_STATES[s] || REC_STATES.idle;
  const chip = $('#recStatus');
  chip.textContent = s === 'reconnecting' && detail && detail.attempt ? `${text} (${detail.attempt})` : text;
  chip.dataset.tone = tone;
}

function setRecMessage(text, tone = 'error') {
  const el = $('#recMessage');
  el.hidden = !text;
  el.textContent = text || '';
  el.dataset.tone = tone;
}

function updateRecordUI() {
  const btn = $('#recBtn');
  btn.classList.toggle('is-recording', state.recording);
  btn.setAttribute('aria-pressed', String(state.recording));
  $('#recLabel').textContent = state.recording ? 'Detener' : 'Grabar';
  btn.setAttribute('aria-label', state.recording ? 'Detener grabación' : 'Grabar consulta');
  document.body.classList.toggle('is-recording', state.recording);
  updateConsentUI();
}

function micErrorMessage(err) {
  const kind = err instanceof MicError ? err.kind : 'unknown';
  const ios = isIOS();
  switch (kind) {
    case 'insecure':
      return 'El micrófono requiere una conexión segura (https://). Abre la app desde su dirección HTTPS; en iPhone es obligatorio.';
    case 'unsupported':
      return ios
        ? 'Este navegador no permite grabar audio. En iPhone usa Safari actualizado (iOS 14.3 o superior) o la app instalada desde Safari.'
        : 'Este navegador no permite grabar audio. Usa Microsoft Edge, Google Chrome o Firefox actualizados.';
    case 'denied':
      return ios
        ? 'Permiso de micrófono denegado. En iPhone: Ajustes › Apps › Safari › Micrófono › Permitir (o toca “aA” › Ajustes del sitio web › Micrófono). Si usas la app instalada, ciérrala y ábrela de nuevo.'
        : 'Permiso de micrófono denegado. Haz clic en el candado de la barra de direcciones › Micrófono › Permitir. En Windows revisa Configuración › Privacidad y seguridad › Micrófono.';
    case 'notfound':
      return 'No se encontró ningún micrófono. Conecta uno o revisa la configuración de sonido del dispositivo.';
    case 'busy':
      return 'El micrófono está en uso por otra app (llamada, FaceTime, Teams, Zoom). Ciérrala e inténtalo de nuevo.';
    default:
      return 'No se pudo iniciar la grabación. Recarga la página e inténtalo de nuevo.';
  }
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      const lock = await navigator.wakeLock.request('screen');
      state.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (state.wakeLock === lock) state.wakeLock = null;
      });
    }
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  try {
    if (state.wakeLock) state.wakeLock.release();
  } catch {
    /* ignore */
  }
  state.wakeLock = null;
}

function liveEnabled() {
  if (!state.config) return true;
  return Boolean(state.config.stt && state.config.stt.configured && state.config.stt.live);
}

async function toggleRecording() {
  if (state.busyRec) return;
  if (state.recording) return stopRecording();
  if (!state.note.consentimiento.otorgado) {
    toast('Confirma el consentimiento informado del paciente antes de grabar.', { type: 'warn' });
    $('#consent').focus();
    return;
  }
  if (state.upload) return;
  if (state.config && state.config.stt && !state.config.stt.configured) {
    setRecMessage('La transcripción no está configurada en el servidor: se grabará el audio localmente sin transcribir.', 'warn');
  } else {
    setRecMessage('');
  }

  state.live = { lastSpeaker: null, firstSpeaker: null, startIndex: -1, firstText: '', labeled: false, startedText: false };
  const cap = new CaptureSession({
    live: liveEnabled(),
    diarize: state.prefs.diarize,
    on: {
      state: (s, d) => setRecStatus(s, d),
      tick: (ms) => renderTimer(ms),
      level: (l) => renderLevel(l),
      interim: (t) => {
        $('#interim').textContent = t;
      },
      final: (t, speaker) => appendFinal(t, speaker),
      notice: (msg, code) => {
        if (code !== 'stt_format') setRecMessage(msg, 'warn');
      },
      fatal: (code) => {
        const msg =
          code === 4002
            ? 'La transcripción en vivo no está configurada en el servidor. Se sigue grabando; al detener se intentará transcribir el audio completo.'
            : code === 4004
              ? 'El proveedor configurado no admite transcripción en vivo. Al detener se transcribirá el audio completo.'
              : 'La transcripción en vivo no está disponible. Se sigue grabando; al detener se transcribirá el audio completo.';
        setRecMessage(msg, 'warn');
      },
      unauthorized: () => {
        setRecMessage('Tu sesión expiró. La grabación continúa localmente; inicia sesión de nuevo al terminar para transcribirla.', 'warn');
      },
      interrupted: () => {
        setRecMessage('El micrófono se interrumpió (llamada, otra app o bloqueo de pantalla). Se detuvo la grabación y se conservó el audio.', 'warn');
        stopRecording();
      },
    },
  });

  state.busyRec = true;
  updateConsentUI();
  try {
    await cap.start();
  } catch (err) {
    state.busyRec = false;
    setRecStatus('idle');
    setRecMessage(micErrorMessage(err));
    updateConsentUI();
    return;
  }
  state.busyRec = false;
  state.capture = cap;
  state.recording = true;
  clearAudio();
  updateRecordUI();
  requestWakeLock();
}

async function stopRecording() {
  const cap = state.capture;
  if (!cap || state.busyRec) return;
  state.busyRec = true;
  updateConsentUI();
  let result;
  try {
    result = await cap.stop();
  } finally {
    state.busyRec = false;
    state.capture = null;
    state.recording = false;
    releaseWakeLock();
    $('#interim').textContent = '';
    renderLevel(0);
    updateRecordUI();
  }
  if (!result) return;
  if (result.blob && result.blob.size) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    setAudio(result.blob, `consulta-${stamp}.${extForMime(result.mimeType)}`);
  }
  state.note.transcripcion = $('#transcript').value;
  saveDraft();

  const sttOk = !state.config || (state.config.stt && state.config.stt.configured);
  if ((result.liveFailed || !result.liveUsed) && result.blob && result.blob.size && sttOk) {
    toast('Transcribiendo la grabación completa…');
    await transcribeAudio(result.blob, state.audio.name);
    return;
  }
  if (result.hadGaps) {
    setRecMessage('Hubo cortes de conexión durante la grabación. Si falta texto, usa “Re-transcribir grabación” para procesar el audio completo.', 'warn');
  }
  if (state.prefs.autoSynth && $('#transcript').value.trim()) synthesize({ auto: true });
}

/* Añade resultados finales sin perder lo que el usuario ya editó. */
function appendFinal(text, speaker) {
  if (!text) return;
  const ta = $('#transcript');
  const live = state.live;
  const focused = document.activeElement === ta;
  let selStart = ta.selectionStart;
  let selEnd = ta.selectionEnd;
  let value = ta.value;

  let insertion = '';
  if (!live.startedText) {
    live.startedText = true;
    insertion = value && !/\n\s*$/.test(value) ? '\n\n' : value && !/\s$/.test(value) ? ' ' : '';
  } else {
    insertion = /\s$/.test(value) || !value ? '' : ' ';
  }

  if (state.prefs.diarize && typeof speaker === 'number') {
    if (live.lastSpeaker === null) {
      live.lastSpeaker = speaker;
      live.firstSpeaker = speaker;
    } else if (speaker !== live.lastSpeaker) {
      if (!live.labeled) {
        live.labeled = true;
        const label = `Hablante ${live.firstSpeaker + 1}: `;
        if (live.startIndex >= 0 && value.slice(live.startIndex, live.startIndex + live.firstText.length) === live.firstText) {
          value = value.slice(0, live.startIndex) + label + value.slice(live.startIndex);
          if (selStart >= live.startIndex) selStart += label.length;
          if (selEnd >= live.startIndex) selEnd += label.length;
        }
      }
      insertion = (value ? '\n\n' : '') + `Hablante ${speaker + 1}: `;
      live.lastSpeaker = speaker;
    } else if (live.labeled) {
      // mismo hablante, continúa en la misma línea
    }
  }

  if (live.startIndex < 0) {
    live.startIndex = value.length + insertion.length;
    live.firstText = text;
  }
  value = value + insertion + text;
  ta.value = value;
  if (focused) ta.setSelectionRange(selStart, selEnd);
  else ta.scrollTop = ta.scrollHeight;
  $('#interim').textContent = '';
  state.note.transcripcion = value;
  saveDraft();
}

/* ════════════════════════ Audio local ════════════════════════ */

function setAudio(blob, name) {
  clearAudio();
  const url = URL.createObjectURL(blob);
  state.audio = { url, blob, name };
  $('#audioPlayer').src = url;
  $('#audioDownload').href = url;
  $('#audioDownload').setAttribute('download', name);
  $('#audioWrap').hidden = false;
  updateConsentUI();
}

function clearAudio() {
  if (state.audio) {
    try {
      URL.revokeObjectURL(state.audio.url);
    } catch {
      /* ignore */
    }
  }
  state.audio = null;
  const player = $('#audioPlayer');
  player.removeAttribute('src');
  try {
    player.load();
  } catch {
    /* ignore */
  }
  $('#audioWrap').hidden = true;
}

/* ════════════════════════ Subida de audio ════════════════════════ */

function setUploadMsg(text, tone = 'error') {
  const el = $('#uploadMsg');
  el.hidden = !text;
  el.textContent = text || '';
  el.dataset.tone = tone;
}

function setUploadProgress(mode, detail = {}) {
  const wrap = $('#uploadProgress');
  const bar = $('#uploadBar');
  const text = $('#uploadText');
  if (mode === 'hide') {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  if (mode === 'upload') {
    bar.value = Math.round(detail.pct * 100);
    text.textContent = `Subiendo ${Math.round(detail.pct * 100)} % · ${formatBytes(detail.loaded)} de ${formatBytes(detail.total)}`;
  } else if (mode === 'processing') {
    bar.removeAttribute('value');
    text.textContent = `Transcribiendo en el servidor… ${detail.seconds ? `${detail.seconds} s` : ''}`.trim();
  }
}

function validateAudioFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!AUDIO_EXT.includes(ext)) return 'Formato no admitido. Usa m4a, mp3, wav, ogg, aac o webm.';
  if (file.size > MAX_UPLOAD) return `El archivo pesa ${formatBytes(file.size)}; el límite es 200 MB.`;
  if (!file.size) return 'El archivo está vacío.';
  return '';
}

function uploadXhr(blob, name) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const fd = new FormData();
    fd.append('diarize', state.prefs.diarize ? '1' : '0');
    fd.append('audio', blob, name);
    xhr.open('POST', '/api/transcribe');
    xhr.timeout = 20 * 60 * 1000;
    let procTimer = null;
    const started = Date.now();
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setUploadProgress('upload', { pct: e.loaded / e.total, loaded: e.loaded, total: e.total });
    };
    xhr.upload.onload = () => {
      setUploadProgress('processing', {});
      procTimer = setInterval(() => setUploadProgress('processing', { seconds: Math.round((Date.now() - started) / 1000) }), 1000);
    };
    const finish = () => clearInterval(procTimer);
    xhr.onload = () => {
      finish();
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status === 401) window.dispatchEvent(new CustomEvent('dross:unauthorized'));
      if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
      else reject(new ApiError((data && data.message) || `Error del servidor (${xhr.status}).`, xhr.status, data && data.error));
    };
    xhr.onerror = () => {
      finish();
      reject(new ApiError('Error de red al subir el audio. Revisa tu conexión y pulsa “Reintentar”.', 0, 'network'));
    };
    xhr.ontimeout = () => {
      finish();
      reject(new ApiError('La transcripción tardó demasiado. Pulsa “Reintentar” o usa un archivo más corto.', 0, 'timeout'));
    };
    xhr.onabort = () => {
      finish();
      reject(new ApiError('Subida cancelada.', 0, 'aborted'));
    };
    state.upload = { xhr, name };
    xhr.send(fd);
  });
}

async function transcribeAudio(blob, name) {
  if (state.upload) return;
  setUploadMsg('');
  $('#uploadRetry').hidden = true;
  $('#uploadCancel').hidden = false;
  state.lastUpload = { blob, name };
  setUploadProgress('upload', { pct: 0, loaded: 0, total: blob.size });
  updateConsentUI();
  try {
    const data = await uploadXhr(blob, name);
    state.upload = null;
    setUploadProgress('hide');
    $('#uploadCancel').hidden = true;
    const applied = await applyTranscript(data.text || '');
    if (applied) {
      toast(`Transcripción lista${data.duration ? ` (${formatDuration(data.duration * 1000)} de audio)` : ''}.`, { type: 'ok' });
      if (state.prefs.autoSynth) synthesize({ auto: true, skipConfirm: true });
    }
  } catch (err) {
    state.upload = null;
    setUploadProgress('hide');
    $('#uploadCancel').hidden = true;
    if (err.code === 'aborted') {
      setUploadMsg('Subida cancelada.', 'warn');
    } else {
      setUploadMsg(err.message);
      const retryable = ['network', 'timeout', 'stt_network', 'stt_timeout', 'stt_unavailable', 'stt_rate_limit'].includes(err.code) || err.status >= 500;
      $('#uploadRetry').hidden = !retryable;
    }
  } finally {
    updateConsentUI();
  }
}

/** Coloca el texto en la transcripción. Si ya hay texto, pregunta qué hacer. */
async function applyTranscript(text) {
  const ta = $('#transcript');
  if (!text.trim()) return false;
  let mode = 'replace';
  if (ta.value.trim()) {
    mode = await choiceDialog('Ya hay una transcripción', '¿Qué hacer con el nuevo texto transcrito?', [
      { value: 'replace', label: 'Reemplazar', primary: true },
      { value: 'append', label: 'Añadir al final' },
      { value: '', label: 'Cancelar' },
    ]);
    if (!mode) return false;
  }
  ta.value = mode === 'append' ? `${ta.value.replace(/\s+$/, '')}\n\n${text}` : text;
  state.note.transcripcion = ta.value;
  saveDraft();
  return true;
}

function bindUpload() {
  $('#fileInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!state.note.consentimiento.otorgado) {
      toast('Confirma el consentimiento informado antes de subir audio.', { type: 'warn' });
      return;
    }
    const problem = validateAudioFile(file);
    if (problem) {
      setUploadMsg(problem);
      return;
    }
    setAudio(file, file.name);
    transcribeAudio(file, file.name);
  });
  $('#uploadCancel').addEventListener('click', () => {
    if (state.upload) state.upload.xhr.abort();
  });
  $('#uploadRetry').addEventListener('click', () => {
    if (state.lastUpload) transcribeAudio(state.lastUpload.blob, state.lastUpload.name);
  });
  $('#retranscribeBtn').addEventListener('click', () => {
    if (state.audio) transcribeAudio(state.audio.blob, state.audio.name);
  });
}

/* ════════════════════════ Síntesis SOAP ════════════════════════ */

async function synthesize({ auto = false, skipConfirm = false } = {}) {
  if (state.synthBusy) return;
  const transcript = $('#transcript').value.trim();
  if (!transcript) {
    if (!auto) toast('No hay transcripción para generar la nota.', { type: 'warn' });
    return;
  }
  if (!skipConfirm && hasClinicalContent(state.note)) {
    const ok = await confirmDialog('Reemplazar la nota', 'La nota SOAP y el plan actuales se reemplazarán con una nueva síntesis de la transcripción. ¿Continuar?', 'Reemplazar');
    if (!ok) return;
  } else if (skipConfirm && hasClinicalContent(state.note)) {
    const ok = await confirmDialog('Generar nota', 'La transcripción está lista. ¿Reemplazar la nota y el plan actuales con una nueva síntesis?', 'Generar', 'Mantener nota actual');
    if (!ok) return;
  }
  state.synthBusy = true;
  const btn = $('#synthBtn');
  btn.disabled = true;
  btn.classList.add('is-busy');
  $('span', btn).textContent = 'Generando nota…';
  try {
    const payload = { transcripcion: transcript, fecha_consulta: todayISO() };
    const useImages = state.prefs.aiImages !== false && state.note.imagenes.length > 0;
    let body = payload;
    if (useImages) {
      $('span', btn).textContent = 'Preparando imágenes…';
      const form = new FormData();
      const meta = [];
      for (const [i, img] of state.note.imagenes.entries()) {
        const rec = await getImage(img.id);
        if (!rec || !rec.blob) continue;
        const small = await aiVersion(rec.blob);
        meta.push({ n: i + 1, tipo: typeLabel(img.tipo), pieza: img.pieza });
        form.append('imagen', small, `imagen-${i + 1}.jpg`);
      }
      payload.imagenes = meta;
      form.append('payload', JSON.stringify(payload));
      body = meta.length ? form : payload;
      $('span', btn).textContent = 'Generando nota…';
    }
    const { nota } = await api('/api/synthesize', { method: 'POST', body, retries: 1 });
    const n = state.note;
    n.paciente = nota.paciente || '';
    n.fecha = nota.fecha || todayISO();
    n.edad = nota.edad || '';
    n.S = nota.S || '';
    n.O = nota.O || '';
    n.A = nota.A || '';
    n.P = nota.P || '';
    n.proxima_cita = nota.proxima_cita || '';
    n.plan = (nota.plan || []).map(planItem);
    n.advertencias = (nota.advertencias || []).map(String);
    n.hallazgos_imagen = (nota.hallazgos_imagen || []).map(String);
    n.transcripcion = $('#transcript').value;
    renderNoteFields();
    renderPlan();
    touch();
    switchView('note');
    const w = n.advertencias.length;
    toast(w ? `Nota generada con ${w} advertencia${w === 1 ? '' : 's'} para revisar.` : 'Nota generada. Revísala antes de guardar.', { type: w ? 'warn' : 'ok', timeout: 7000 });
    $('#f-paciente').focus({ preventScroll: true });
  } catch (err) {
    toast(err.message || 'No se pudo generar la nota.', { type: 'error', timeout: 9000 });
  } finally {
    state.synthBusy = false;
    btn.disabled = false;
    btn.classList.remove('is-busy');
    $('span', btn).textContent = 'Generar nota SOAP';
  }
}

/* ════════════════════════ Diálogos ════════════════════════ */

function choiceDialog(title, text, choices) {
  const d = $('#dlgConfirm');
  $('#confirmTitle').textContent = title;
  $('#confirmText').textContent = text;
  const actions = $('#confirmActions');
  return new Promise((resolve) => {
    let result = '';
    actions.replaceChildren(
      ...choices.map((c) =>
        h('button', {
          type: 'button',
          class: `btn ${c.danger ? 'btn-danger' : c.primary ? 'btn-primary' : 'btn-ghost'}`,
          text: c.label,
          onclick: () => {
            result = c.value;
            closeDialog(d, c.value);
          },
        })
      )
    );
    const onClose = () => {
      d.removeEventListener('close', onClose);
      resolve(result);
    };
    d.addEventListener('close', onClose);
    openDialog(d);
    const primary = $('.btn-primary, .btn-danger', actions);
    if (primary) primary.focus();
  });
}

async function confirmDialog(title, text, okLabel = 'Aceptar', cancelLabel = 'Cancelar', danger = false) {
  const v = await choiceDialog(title, text, [
    { value: '', label: cancelLabel },
    { value: 'ok', label: okLabel, primary: !danger, danger },
  ]);
  return v === 'ok';
}

function bindDialogs() {
  for (const d of $$('dialog')) {
    for (const b of $$('[data-close]', d)) b.addEventListener('click', () => closeDialog(d));
    d.addEventListener('click', (e) => {
      if (e.target === d && d.id !== 'dlgPrivacy') closeDialog(d);
    });
  }
  $('#dlgPrivacy').addEventListener('cancel', (e) => e.preventDefault());
  $('#privacyAck').addEventListener('change', (e) => {
    $('#privacyOk').disabled = !e.target.checked;
  });
  $('#privacyOk').addEventListener('click', () => {
    sessionFlag('dross.privacy', true);
    closeDialog($('#dlgPrivacy'));
  });
  $('#privacyBtn').addEventListener('click', () => {
    closeDialog($('#dlgMenu'));
    $('#privacyAck').checked = true;
    $('#privacyOk').disabled = false;
    openDialog($('#dlgPrivacy'));
  });
  $('#printBtn').addEventListener('click', printReport);
  $('#previewSave').addEventListener('click', async () => {
    closeDialog($('#dlgPreview'));
    await saveNote();
  });
}

/* ════════════════════════ Menú / ajustes / sesión ════════════════════════ */

function renderServices() {
  const c = state.config;
  const list = $('#serviceList');
  if (!c) {
    list.replaceChildren(h('li', { class: 'hint', text: 'No se pudo leer la configuración del servidor.' }));
    return;
  }
  const item = (name, ok, detail) =>
    h('li', { class: 'service' }, h('span', { class: 'chip', dataset: { tone: ok ? 'ok' : 'warn' }, text: ok ? 'Activo' : 'Sin configurar' }), h('span', { class: 'service-name', text: name }), h('span', { class: 'hint', text: detail }));
  list.replaceChildren(
    item('Transcripción', c.stt.configured, `${c.stt.provider === 'google' ? 'Google Speech-to-Text' : 'Deepgram nova-3'} · ${c.stt.live ? 'en vivo y archivos' : 'solo archivos'}`),
    item('Síntesis SOAP', c.llm.configured, `${c.llm.provider === 'claude' ? 'Claude' : 'Gemini'} · ${c.llm.model}`),
    item('Google Sheets', c.sheets.configured, 'Apps Script')
  );
  $('#versionText').textContent = `DR.OSS SOAP notes v${c.version}${c.commit ? ` · ${c.commit}` : ''}`;
}

async function runDiagnostics() {
  const btn = $('#diagBtn');
  const out = $('#diagOut');
  btn.disabled = true;
  btn.textContent = 'Probando… (hasta 2 min)';
  out.hidden = false;
  out.replaceChildren(h('p', { class: 'hint', text: 'Enviando una consulta ficticia a la IA…' }));
  try {
    const { llm, commit, version } = await api('/api/diagnostico');
    const t = llm.test || {};
    const lines = [
      h('p', { class: t.ok ? 'diag-ok' : 'diag-bad', text: t.ok ? `✔ ${t.message}` : `✘ ${t.message}` }),
      h('p', { class: 'hint', text: `Modelo configurado: ${llm.model}${t.model && t.model !== llm.model ? ` · respondió: ${t.model}` : ''}${t.ms ? ` · ${(t.ms / 1000).toFixed(1)} s` : ''}` }),
    ];
    if (llm.translate) {
      const tr = llm.translate;
      lines.push(h('p', { class: tr.ok ? 'diag-ok' : 'diag-bad', text: `${tr.ok ? '✔' : '✘'} Traducción: ${tr.message}${tr.model ? ` · ${tr.model}` : ''}${tr.ms ? ` · ${(tr.ms / 1000).toFixed(1)} s` : ''}` }));
    }
    if (llm.available) lines.push(h('p', { class: 'hint', text: `Modelos disponibles con tu clave: ${llm.available.length ? llm.available.join(', ') : 'ninguno'}` }));
    if (llm.listError) lines.push(h('p', { class: 'hint', text: `No se pudo listar modelos: ${llm.listError}` }));
    lines.push(h('p', { class: 'hint', text: `Servidor v${version}${commit ? ` · ${commit}` : ''}` }));
    out.replaceChildren(...lines);
  } catch (err) {
    out.replaceChildren(h('p', { class: 'diag-bad', text: `✘ ${err.message}` }));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Probar conexión con la IA';
  }
}

async function runSheetsTest() {
  const btn = $('#sheetsTestBtn');
  const out = $('#diagOut');
  btn.disabled = true;
  btn.textContent = 'Probando Sheets…';
  out.hidden = false;
  out.replaceChildren(h('p', { class: 'hint', text: 'Comprobando el Apps Script, la hoja y la carpeta de Drive (no se escribe ningún dato)…' }));
  try {
    const r = await api('/api/sheets/test');
    out.replaceChildren(
      h('p', { class: 'diag-ok', text: '✔ Google Sheets y Drive responden correctamente.' }),
      h('p', { class: 'hint', text: `Hoja de cálculo: ${r.spreadsheet || '—'} · pestaña: ${r.sheet || '—'}` }),
      h('p', { class: 'hint', text: `Carpeta de imágenes en Drive: ${r.folder || '—'}` }),
      h('p', { class: 'hint', text: `Apps Script versión ${r.version}` })
    );
  } catch (err) {
    out.replaceChildren(h('p', { class: 'diag-bad', text: `✘ ${err.message}` }));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Probar Google Sheets';
  }
}

function bindMenu() {
  $('#diagBtn').addEventListener('click', runDiagnostics);
  $('#sheetsTestBtn').addEventListener('click', runSheetsTest);
  $('#menuBtn').addEventListener('click', () => {
    renderServices();
    $('#prefCurrency').value = state.prefs.currency;
    $('#prefCsvSep').value = state.prefs.csvSep;
    $('#prefSheetsLang').value = ['es', 'en', 'both'].includes(state.prefs.sheetsLang) ? state.prefs.sheetsLang : 'es';
    renderInstallBox();
    openDialog($('#dlgMenu'));
  });
  $('#prefCurrency').addEventListener('change', (e) => {
    state.prefs.currency = e.target.value;
    savePrefs();
    renderPlan();
    updateMetrics();
  });
  $('#prefSheetsLang').addEventListener('change', (e) => {
    state.prefs.sheetsLang = e.target.value;
    savePrefs();
  });
  $('#prefCsvSep').addEventListener('change', (e) => {
    state.prefs.csvSep = e.target.value;
    savePrefs();
  });
  $('#logoutBtn').addEventListener('click', async () => {
    if (state.recording) {
      toast('Detén la grabación antes de cerrar sesión.', { type: 'warn' });
      return;
    }
    saveDraft.flush();
    try {
      await api('/api/logout', { method: 'POST' });
    } catch {
      /* se redirige igualmente */
    }
    location.replace('/login.html');
  });
  $('#wipeBtn').addEventListener('click', async () => {
    const ok = await confirmDialog(
      'Borrar datos locales',
      'Se eliminarán el historial, el borrador, las imágenes y las preferencias guardadas en este dispositivo. Las filas ya enviadas a Google Sheets no se ven afectadas. ¿Continuar?',
      'Borrar todo',
      'Cancelar',
      true
    );
    if (!ok) return;
    for (const k of Object.values(KEYS)) storage.remove(k);
    await clearAllImages();
    closeDialog($('#dlgMenu'));
    clearAudio();
    loadNote(emptyNote());
    renderHistory();
    toast('Datos locales eliminados.');
  });
  $('#newNoteBtn').addEventListener('click', newNote);
}

function renderInstallBox() {
  const box = $('#installBox');
  const btn = $('#installBtn');
  const text = $('#installText');
  if (isStandalone()) {
    box.hidden = true;
    return;
  }
  if (state.installPrompt) {
    box.hidden = false;
    btn.hidden = false;
    text.textContent = 'Instala DR.OSS como aplicación en este equipo (ventana propia y acceso desde el menú Inicio).';
  } else if (isIOS()) {
    box.hidden = false;
    btn.hidden = true;
    text.textContent = 'En iPhone: abre esta página en Safari, toca Compartir y elige “Añadir a pantalla de inicio”.';
  } else {
    box.hidden = false;
    btn.hidden = true;
    text.textContent = 'En Edge o Chrome: menú ⋯ › Aplicaciones › Instalar este sitio como aplicación.';
  }
}

function bindInstall() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installPrompt = e;
  });
  window.addEventListener('appinstalled', () => {
    state.installPrompt = null;
    toast('Aplicación instalada.', { type: 'ok' });
  });
  $('#installBtn').addEventListener('click', async () => {
    const p = state.installPrompt;
    if (!p) return;
    state.installPrompt = null;
    try {
      await p.prompt();
      await p.userChoice;
    } catch {
      /* ignore */
    }
    renderInstallBox();
  });
}

let unauthorizedShown = false;
function onUnauthorized() {
  saveDraft.flush();
  if (state.recording || unauthorizedShown) return;
  unauthorizedShown = true;
  choiceDialog('Sesión expirada', 'Tu sesión expiró. El borrador quedó guardado en este dispositivo. Inicia sesión de nuevo para continuar.', [
    { value: 'login', label: 'Iniciar sesión', primary: true },
  ]).then(() => {
    location.href = '/login.html';
  });
}

function updateNetStatus() {
  const chip = $('#netStatus');
  const online = navigator.onLine !== false;
  chip.textContent = online ? 'En línea' : 'Sin conexión';
  chip.dataset.tone = online ? 'ok' : 'error';
}

async function loadConfig() {
  try {
    state.config = await api('/api/config', { retries: 2 });
  } catch {
    state.config = null;
    return;
  }
  const c = state.config;
  if (c.version && c.version !== APP_VERSION) {
    // El servidor ya tiene una versión más nueva que el código cargado en este dispositivo.
    reloadForUpdate(`servidor ${c.version} · app ${APP_VERSION}`);
    return;
  }
  const missing = [];
  if (!c.stt.configured) missing.push('transcripción');
  if (!c.llm.configured) missing.push('síntesis IA');
  if (missing.length) toast(`Servidor sin configurar: ${missing.join(' y ')}. Revisa el archivo .env.`, { type: 'warn', timeout: 9000 });
}

/* ════════════════════════ Arranque ════════════════════════ */

/** Recarga una sola vez para tomar la versión nueva, sin interrumpir una grabación o subida. */
function reloadForUpdate(reason) {
  const guard = 'dross.reload.' + (state.config && state.config.version ? state.config.version : APP_VERSION);
  try {
    if (window.sessionStorage.getItem(guard)) return;
  } catch {
    return;
  }
  const go = async () => {
    if (state.recording || state.upload || state.synthBusy) {
      setTimeout(go, 5000);
      return;
    }
    try {
      window.sessionStorage.setItem(guard, reason || '1');
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.update().catch(() => {});
      if ('caches' in window) for (const k of await caches.keys()) if (k.startsWith('dross-')) await caches.delete(k);
    } catch {
      /* se recarga igualmente */
    }
    saveDraft.flush();
    toast('Actualizando DR.OSS a la versión nueva…', { type: 'info' });
    setTimeout(() => window.location.reload(), 600);
  };
  go();
}

function registerSW() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  });
}

function bindCaptureControls() {
  $('#recBtn').addEventListener('click', toggleRecording);
  $('#transcript').addEventListener('input', (e) => {
    state.note.transcripcion = e.target.value;
    saveDraft();
  });
  $('#synthBtn').addEventListener('click', () => synthesize());
  $('#clearTranscript').addEventListener('click', async () => {
    if (!$('#transcript').value.trim()) return;
    if (state.recording) {
      toast('Detén la grabación antes de limpiar la transcripción.', { type: 'warn' });
      return;
    }
    if (!(await confirmDialog('Limpiar transcripción', '¿Borrar el texto de la transcripción? La nota SOAP no se modifica.', 'Limpiar'))) return;
    $('#transcript').value = '';
    state.note.transcripcion = '';
    saveDraft();
  });
  const autoSynth = $('#prefAutoSynth');
  const diarize = $('#prefDiarize');
  autoSynth.checked = state.prefs.autoSynth;
  diarize.checked = state.prefs.diarize;
  autoSynth.addEventListener('change', () => {
    state.prefs.autoSynth = autoSynth.checked;
    savePrefs();
  });
  diarize.addEventListener('change', () => {
    state.prefs.diarize = diarize.checked;
    savePrefs();
    if (state.recording) toast('El cambio se aplicará en la próxima grabación.');
  });
  $('#previewBtn').addEventListener('click', () => showPreview());
  $('#saveBtn').addEventListener('click', saveNote);
  $('#sheetsBtn').addEventListener('click', () => sendToSheets(state.note.id));
  $('#historySearch').addEventListener('input', debounce(renderHistory, 150));
  $('#exportCsv').addEventListener('click', exportCsv);
}

function init() {
  registerSW();
  loadPrefs();
  buildLevelMeter();
  renderLevel(0);
  renderTimer(0);

  const draft = storage.get(KEYS.draft, null);
  const restored = draft && typeof draft === 'object' && draft.id;
  state.note = restored ? normalizeLoaded(draft) : emptyNote();
  const saved = restored && getHistory().find((n) => n.id === state.note.id);
  state.savedSnapshot = saved ? snapshot(saved) : '';

  bindTabs();
  bindNote();
  bindPlan();
  bindConsent();
  bindUpload();
  bindImages();
  bindCaptureControls();
  bindDialogs();
  bindPreviewLang();
  bindMenu();
  bindInstall();

  renderNoteFields();
  renderPlan();
  updateMetrics();
  updateRecordUI();
  updateNetStatus();

  let initialView = 'capture';
  try {
    initialView = window.sessionStorage.getItem('dross.view') || 'capture';
  } catch {
    /* ignore */
  }
  switchView(['capture', 'note', 'plan', 'history'].includes(initialView) ? initialView : 'capture');

  if (!storage.available) $('#storageBanner').hidden = false;
  if (restored && (hasClinicalContent(state.note) || state.note.transcripcion)) toast('Se restauró el borrador de la última sesión.');

  if (!sessionFlag('dross.privacy')) openDialog($('#dlgPrivacy'));

  window.addEventListener('online', () => {
    updateNetStatus();
    retryPendingSheets();
  });
  window.addEventListener('offline', updateNetStatus);
  window.addEventListener('dross:unauthorized', onUnauthorized);
  window.addEventListener('beforeunload', (e) => {
    saveDraft.flush();
    if (state.recording || state.upload) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.recording && !state.wakeLock) requestWakeLock();
    if (document.visibilityState === 'hidden') saveDraft.flush();
  });

  loadConfig();
  loadCatalog();
  setTimeout(gcImages, 2500);
  setTimeout(retryPendingSheets, 4000);
}

init();
