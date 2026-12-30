/*
 * Imágenes clínicas de DR.OSS SOAP notes (radiografías, fotos intraorales,
 * capturas del escáner).
 *
 * - Se comprimen en el dispositivo (JPEG, lado mayor ≤ 2560 px) y se guardan en
 *   IndexedDB; la nota solo guarda los metadatos (tipo, pieza, tamaño…).
 * - Para la IA se genera al vuelo una versión más liviana (≤ 1568 px).
 * - Nada se sube sin una acción explícita (Generar nota / Enviar a Sheets).
 */

export const MAX_IMAGES = 10;
export const MAX_SOURCE_BYTES = 40 * 1024 * 1024;

const STORE_EDGE = 2560;
const STORE_QUALITY = 0.88;
const THUMB_EDGE = 360;
const AI_EDGE = 1568;
const AI_QUALITY = 0.85;

export const IMAGE_TYPES = [
  ['periapical', 'Rx periapical'],
  ['aleta', 'Rx aleta de mordida'],
  ['panoramica', 'Rx panorámica'],
  ['oclusal', 'Rx oclusal'],
  ['cbct', 'Corte de CBCT'],
  ['intraoral', 'Foto intraoral'],
  ['extraoral', 'Foto extraoral'],
  ['escaner', 'Captura del escáner'],
  ['otra', 'Otra'],
];
const TYPE_LABEL = Object.fromEntries(IMAGE_TYPES);
const TYPE_LABEL_EN = {
  periapical: 'Periapical X-ray',
  aleta: 'Bitewing X-ray',
  panoramica: 'Panoramic X-ray',
  oclusal: 'Occlusal X-ray',
  cbct: 'CBCT slice',
  intraoral: 'Intraoral photo',
  extraoral: 'Extraoral photo',
  escaner: 'Intraoral scan capture',
  otra: 'Other',
};

export function typeLabel(t, lang = 'es') {
  if (lang === 'en') return TYPE_LABEL_EN[t] || 'Image';
  return TYPE_LABEL[t] || 'Imagen';
}

/** "Imagen 1 · Rx periapical · pieza 30" / "Image 1 · Periapical X-ray · tooth 30" */
export function imageCaption(img, i, lang = 'es') {
  const en = lang === 'en';
  const parts = [`${en ? 'Image' : 'Imagen'} ${i + 1}`, typeLabel(img.tipo, lang)];
  if (img.pieza) parts.push(`${en ? 'tooth' : 'pieza'} ${img.pieza}`);
  return parts.join(' · ');
}

export class ImageError extends Error {
  constructor(message, code = 'image') {
    super(message);
    this.code = code;
  }
}

/* ── IndexedDB ────────────────────────────────────────────────── */

const DB_NAME = 'dross-images';
const STORE = 'images';
let dbPromise = null;
const memory = new Map(); // respaldo si IndexedDB no está disponible (modo privado antiguo)

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (!('indexedDB' in self)) return resolve(null);
    let req;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => {
      result = r;
    });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('abort'));
  });
}

const reqToPromise = (r) =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

export async function putImage(rec) {
  const db = await openDb();
  if (!db) {
    memory.set(rec.id, rec);
    return { persisted: false };
  }
  try {
    await tx(db, 'readwrite', (s) => reqToPromise(s.put(rec)));
    return { persisted: true };
  } catch (err) {
    if (err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || ''))) {
      throw new ImageError('El almacenamiento del dispositivo está lleno. Elimina notas antiguas o imágenes.', 'quota');
    }
    memory.set(rec.id, rec);
    return { persisted: false };
  }
}

export async function getImage(id) {
  if (memory.has(id)) return memory.get(id);
  const db = await openDb();
  if (!db) return null;
  try {
    return (await tx(db, 'readonly', (s) => reqToPromise(s.get(id)))) || null;
  } catch {
    return null;
  }
}

export async function deleteImages(ids) {
  for (const id of ids) memory.delete(id);
  const db = await openDb();
  if (!db || !ids.length) return;
  try {
    await tx(db, 'readwrite', (s) => Promise.all(ids.map((id) => reqToPromise(s.delete(id)))));
  } catch {
    /* sin acción */
  }
}

async function allIds() {
  const db = await openDb();
  const ids = [...memory.keys()];
  if (!db) return ids;
  try {
    const keys = await tx(db, 'readonly', (s) => reqToPromise(s.getAllKeys()));
    return [...new Set([...ids, ...keys])];
  } catch {
    return ids;
  }
}

/** Borra las imágenes que ya no pertenecen a ninguna nota (borrador o historial). */
export async function collectGarbage(referencedIds) {
  const keep = new Set(referencedIds);
  const orphan = (await allIds()).filter((id) => !keep.has(id));
  if (orphan.length) await deleteImages(orphan);
  return orphan.length;
}

export async function clearAllImages() {
  memory.clear();
  const db = await openDb();
  if (!db) return;
  try {
    await tx(db, 'readwrite', (s) => reqToPromise(s.clear()));
  } catch {
    /* sin acción */
  }
}

/** Pide al navegador que no borre el almacenamiento por falta de espacio (mejor esfuerzo). */
export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    /* sin acción */
  }
}

/* ── Decodificación y compresión ──────────────────────────────── */

async function decode(blob) {
  if ('createImageBitmap' in self) {
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
      /* se intenta con <img> */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

function sizeOf(src) {
  return { w: src.naturalWidth || src.width, h: src.naturalHeight || src.height };
}

function toJpeg(src, maxEdge, quality) {
  const { w, h } = sizeOf(src);
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, cw, ch); // PNG con transparencia → fondo negro (habitual en Rx)
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cw, ch);
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      canvas.width = 0;
      canvas.height = 0;
      if (b) resolve({ blob: b, width: cw, height: ch });
      else reject(new ImageError('No se pudo procesar la imagen.'));
    }, 'image/jpeg', quality);
  });
}

/** Convierte un archivo del usuario en { blob, thumb, width, height } listos para guardar. */
export async function processFile(file) {
  if (!file) throw new ImageError('No se recibió ninguna imagen.');
  const name = String(file.name || '');
  if (file.type && !/^image\//.test(file.type)) throw new ImageError(`"${name}" no es una imagen. Usa JPG o PNG.`, 'type');
  if (file.size > MAX_SOURCE_BYTES) throw new ImageError(`"${name}" pesa más de 40 MB.`, 'size');
  let src;
  try {
    src = await decode(file);
  } catch {
    const heic = /\.(heic|heif)$/i.test(name) || /hei[cf]/i.test(file.type || '');
    throw new ImageError(
      heic
        ? `Este navegador no puede abrir "${name}" (HEIC). En el iPhone usa “Tomar foto” o comparte la imagen como JPG; en Windows conviértela a JPG.`
        : `No se pudo abrir "${name}". Usa JPG o PNG (si es DICOM, expórtala como JPG desde el programa del sensor).`,
      'decode'
    );
  }
  try {
    const full = await toJpeg(src, STORE_EDGE, STORE_QUALITY);
    const thumb = await toJpeg(src, THUMB_EDGE, 0.75);
    return { blob: full.blob, thumb: thumb.blob, width: full.width, height: full.height };
  } finally {
    if (src && typeof src.close === 'function') src.close();
  }
}

/** Versión liviana para la IA (≤ 1568 px), generada al vuelo desde la guardada. */
export async function aiVersion(blob) {
  const src = await decode(blob);
  try {
    const { w, h } = sizeOf(src);
    if (Math.max(w, h) <= AI_EDGE && blob.size <= 900 * 1024) return blob;
    return (await toJpeg(src, AI_EDGE, AI_QUALITY)).blob;
  } finally {
    if (src && typeof src.close === 'function') src.close();
  }
}

/* ── URLs de miniaturas ───────────────────────────────────────── */

const thumbUrls = new Map();

/** URL (blob:) de la miniatura o de la imagen completa; se reutiliza mientras exista. */
export async function imageUrl(id, { full = false } = {}) {
  const key = `${id}:${full ? 'f' : 't'}`;
  if (thumbUrls.has(key)) return thumbUrls.get(key);
  const rec = await getImage(id);
  if (!rec) return '';
  const blob = full ? rec.blob : rec.thumb || rec.blob;
  if (!blob) return '';
  const url = URL.createObjectURL(blob);
  thumbUrls.set(key, url);
  return url;
}

export function releaseImageUrls(ids) {
  for (const id of ids) {
    for (const suffix of ['t', 'f']) {
      const key = `${id}:${suffix}`;
      const url = thumbUrls.get(key);
      if (url) {
        URL.revokeObjectURL(url);
        thumbUrls.delete(key);
      }
    }
  }
}
