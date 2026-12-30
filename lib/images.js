'use strict';

/*
 * Validación de imágenes clínicas recibidas del navegador.
 * Las imágenes viven solo en memoria durante la solicitud: nunca se escriben
 * en disco ni se registran.
 */

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Límite total para la IA: Gemini admite ~20 MB por solicitud (texto incluido) y base64 suma ~33 %. */
const MAX_AI_TOTAL_BYTES = 13 * 1024 * 1024;
/** Límite total por envío a Google Sheets/Drive (se sube una imagen por solicitud). */
const MAX_SHEETS_TOTAL_BYTES = 60 * 1024 * 1024;

class ImageError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Tipo real según los primeros bytes (no se confía en el nombre ni en el MIME declarado). */
function sniff(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

/**
 * files: [{ buffer, originalname, size }] de multer.
 * Devuelve [{ mime, buffer, name }] o lanza ImageError.
 */
function validateImages(files, { maxTotal = MAX_AI_TOTAL_BYTES } = {}) {
  const list = Array.isArray(files) ? files : [];
  if (list.length > MAX_IMAGES) throw new ImageError('too_many_images', `Máximo ${MAX_IMAGES} imágenes por nota.`, 413);
  let total = 0;
  return list.map((f, i) => {
    const buf = f && f.buffer;
    if (!buf || !buf.length) throw new ImageError('bad_image', `La imagen ${i + 1} llegó vacía.`);
    if (buf.length > MAX_IMAGE_BYTES) throw new ImageError('image_too_large', `La imagen ${i + 1} supera 8 MB.`, 413);
    total += buf.length;
    if (total > maxTotal) {
      throw new ImageError('images_too_large', `Las imágenes suman más de ${Math.round(maxTotal / 1048576)} MB. Quita alguna o usa menos imágenes.`, 413);
    }
    const mime = sniff(buf);
    if (!mime) throw new ImageError('bad_image', `La imagen ${i + 1} no es JPG, PNG ni WebP.`, 415);
    return { mime, buffer: buf, name: String(f.originalname || '') };
  });
}

/** Libera los búferes de la solicitud lo antes posible. */
function releaseFiles(req) {
  for (const f of (req && req.files) || []) f.buffer = null;
}

module.exports = {
  MAX_IMAGES, MAX_IMAGE_BYTES, MAX_AI_TOTAL_BYTES, MAX_SHEETS_TOTAL_BYTES, ImageError, sniff, validateImages, releaseFiles,
};
