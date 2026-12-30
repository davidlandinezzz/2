/**
 * DR.OSS SOAP notes → Google Sheets + Google Drive  (versión 3)
 * ─────────────────────────────────────────────────────────────
 * Recibe del servidor de DR.OSS:
 *   action "ping"   → comprueba token, hoja y carpeta de Drive (no escribe nada)
 *   action "image"  → guarda una imagen clínica en Drive y devuelve su enlace
 *   action "append" → agrega la nota como una fila: pestaña "Notas SOAP" (español)
 *                     o "SOAP Notes (EN)" (inglés), según el idioma elegido en la app
 *
 * Instalación (pasos detallados en README.md → "Google Sheets con Apps Script"):
 *  1. Crea una hoja de cálculo en Google Sheets → Extensiones → Apps Script.
 *  2. Borra el contenido de Code.gs, pega este archivo completo y guarda (⌘S / Ctrl+S).
 *  3. Elige la función "autorizar" arriba y pulsa ▶ Ejecutar; acepta los permisos
 *     (Hojas de cálculo y Drive). Es tu propia cuenta: los archivos quedan en tu Drive.
 *  4. Configuración del proyecto (⚙) → Propiedades de la secuencia de comandos:
 *       SHEETS_TOKEN    = <el mismo valor que SHEETS_TOKEN en Render>   (obligatorio)
 *       SHEET_NAME      = Notas SOAP                                    (opcional)
 *       SHEET_NAME_EN   = SOAP Notes (EN)                               (opcional)
 *       DRIVE_FOLDER_ID = <id de una carpeta de Drive>                  (opcional; si no,
 *                         se crea "DR.OSS SOAP notes · Imágenes" en Mi unidad)
 *       SPREADSHEET_ID  = <id>   (opcional; solo si el script NO está vinculado a la hoja)
 *  5. Implementar → Nueva implementación → Tipo "Aplicación web":
 *       Ejecutar como: Yo · Quién tiene acceso: Cualquier persona
 *     Copia la URL que termina en /exec en GOOGLE_SCRIPT_URL (Render → Environment).
 *  Al cambiar este código: Implementar → Gestionar implementaciones → ✎ → Versión: Nueva versión.
 *
 * Seguridad: la URL es pública, pero cada solicitud debe traer el token correcto;
 * sin él no se lee ni se escribe nada. Las imágenes quedan privadas en tu Drive
 * (no se comparten). Cambia el token si se filtra y vuelve a implementar.
 */

var SCRIPT_VERSION = 3;
var HEADERS = [
  'Fecha', 'Paciente', 'Edad', 'S', 'O', 'A', 'P', 'Plan CDT', 'Total', 'Próxima cita', 'Advertencias',
  'Imágenes', 'Hallazgos IA (imágenes)'
];
var HEADERS_EN = [
  'Date', 'Patient', 'Age', 'S', 'O', 'A', 'P', 'CDT plan', 'Total', 'Next visit', 'Review warnings',
  'Images', 'AI image findings (non-diagnostic)'
];
var DEFAULT_SHEET_NAME = 'Notas SOAP';
var DEFAULT_SHEET_NAME_EN = 'SOAP Notes (EN)';
var DEFAULT_FOLDER_NAME = 'DR.OSS SOAP notes · Imágenes';
var TOTAL_COLUMN = 9;
var MAX_CELL = 49000;
var MAX_IMAGE_BYTES = 12 * 1024 * 1024;
var IMAGE_MIME = { 'image/jpeg': true, 'image/png': true, 'image/webp': true };

function doPost(e) {
  try {
    var props = PropertiesService.getScriptProperties();
    var expected = props.getProperty('SHEETS_TOKEN');
    if (!expected) return json_({ ok: false, error: 'server_misconfigured' });

    var body;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (parseErr) {
      return json_({ ok: false, error: 'bad_request' });
    }
    if (!safeEqual_(String(body.token || ''), String(expected))) {
      return json_({ ok: false, error: 'unauthorized' });
    }

    var action = String(body.action || 'append');
    if (action === 'ping') return ping_(props);
    if (action === 'image') return saveImage_(props, body);
    if (action === 'append') return appendRow_(props, body);
    return json_({ ok: false, error: 'bad_request' });
  } catch (err) {
    var msg = String((err && err.message) || err);
    if (/DriveApp|drive|autoriz|authoriz|permission/i.test(msg)) return json_({ ok: false, error: 'drive_denied' });
    return json_({ ok: false, error: 'exception' });
  }
}

/** Comprobación rápida de que la implementación responde. No expone datos. */
function doGet() {
  return json_({ ok: true, service: 'dross-soap-notes', version: SCRIPT_VERSION });
}

/**
 * Ejecútala UNA vez desde el editor (▶ Ejecutar) para conceder los permisos de
 * Hojas de cálculo y Drive y crear la hoja y la carpeta.
 */
function autorizar() {
  var props = PropertiesService.getScriptProperties();
  var sheet = getSheet_(props, 'es');
  ensureHeaders_(sheet, HEADERS);
  var sheetEn = getSheet_(props, 'en');
  ensureHeaders_(sheetEn, HEADERS_EN);
  var folder = getRootFolder_(props);
  Logger.log('Listo. Pestañas: "' + sheet.getName() + '" y "' + sheetEn.getName() + '" · Carpeta de imágenes: "' + folder.getName() + '"');
  if (!props.getProperty('SHEETS_TOKEN')) {
    Logger.log('Falta la propiedad SHEETS_TOKEN (Configuración del proyecto → Propiedades de la secuencia de comandos).');
  }
}

/* ── Acciones ─────────────────────────────────────────────────── */

function ping_(props) {
  var sheet = getSheet_(props, 'es');
  var folder = getRootFolder_(props);
  return json_({
    ok: true,
    version: SCRIPT_VERSION,
    spreadsheet: sheet.getParent().getName(),
    sheet: sheet.getName(),
    folder: folder.getName(),
    drive: true
  });
}

function saveImage_(props, body) {
  var mime = String(body.mimeType || '');
  var data = String(body.data || '');
  var folderName = clean_(body.folder, 120) || 'Sin nota';
  var fileName = clean_(body.fileName, 160) || 'imagen.jpg';
  if (!IMAGE_MIME[mime] || !data) return json_({ ok: false, error: 'bad_request' });

  var bytes = Utilities.base64Decode(data);
  if (bytes.length > MAX_IMAGE_BYTES) return json_({ ok: false, error: 'bad_request' });

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var folder = childFolder_(getRootFolder_(props), folderName);
    // Si ya existe (reintento), se reutiliza en lugar de duplicarla.
    var existing = folder.getFilesByName(fileName);
    var file = existing.hasNext() ? existing.next() : folder.createFile(Utilities.newBlob(bytes, mime, fileName));
    return json_({ ok: true, id: file.getId(), url: file.getUrl() });
  } finally {
    lock.releaseLock();
  }
}

function appendRow_(props, body) {
  var lang = body.sheet === 'en' ? 'en' : 'es';
  var headers = lang === 'en' ? HEADERS_EN : HEADERS;
  var row = body.row;
  if (!Array.isArray(row) || row.length !== headers.length) return json_({ ok: false, error: 'bad_request' });

  var values = row.map(function (v, i) {
    if (i === TOTAL_COLUMN - 1) {
      var n = Number(v);
      return isFinite(n) ? n : 0;
    }
    return sanitize_(v);
  });

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getSheet_(props, lang);
    ensureHeaders_(sheet, headers);
    sheet.appendRow(values);
    var r = sheet.getLastRow();
    sheet.getRange(r, TOTAL_COLUMN).setNumberFormat('#,##0.00');
    sheet.getRange(r, 1, 1, headers.length).setVerticalAlignment('top').setWrap(true);
    linkify_(sheet.getRange(r, 12), values[11]);
    return json_({ ok: true, row: r });
  } finally {
    lock.releaseLock();
  }
}

/* ── Hoja ─────────────────────────────────────────────────────── */

function getSheet_(props, lang) {
  var name = lang === 'en'
    ? props.getProperty('SHEET_NAME_EN') || DEFAULT_SHEET_NAME_EN
    : props.getProperty('SHEET_NAME') || DEFAULT_SHEET_NAME;
  var id = props.getProperty('SPREADSHEET_ID');
  var ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('No hay hoja vinculada: define SPREADSHEET_ID en las propiedades del script.');
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function ensureHeaders_(sheet, headers) {
  var HEADERS = headers;
  var last = sheet.getLastRow();
  if (last > 0) {
    // Hoja de la versión 1 (11 columnas): agrega las 2 columnas nuevas al encabezado.
    var current = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0];
    if (current[0] === HEADERS[0] && current.length < HEADERS.length) {
      sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold').setFontColor('#ffffff').setBackground('#171629');
      sheet.setColumnWidth(12, 360);
      sheet.setColumnWidth(13, 360);
    }
    return;
  }
  var header = sheet.getRange(1, 1, 1, HEADERS.length);
  header
    .setValues([HEADERS])
    .setFontWeight('bold')
    .setFontColor('#ffffff')
    .setBackground('#171629')
    .setHorizontalAlignment('left')
    .setVerticalAlignment('middle');
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 34);

  var widths = [100, 190, 80, 320, 320, 260, 320, 380, 100, 130, 320, 360, 360];
  for (var i = 0; i < widths.length; i++) sheet.setColumnWidth(i + 1, widths[i]);

  sheet.getRange('A:A').setNumberFormat('yyyy-mm-dd');
  sheet.getRange(2, TOTAL_COLUMN, sheet.getMaxRows() - 1, 1).setNumberFormat('#,##0.00');
  sheet.getRange(2, 4, sheet.getMaxRows() - 1, HEADERS.length - 3).setWrap(true);
  try {
    sheet.getRange(1, 1, sheet.getMaxRows(), HEADERS.length).applyRowBanding(SpreadsheetApp.BandingTheme.INDIGO, true, false);
  } catch (bandErr) {
    // la hoja ya tenía bandas; no es crítico
  }
}

/** Convierte las URL de Drive de la celda de imágenes en enlaces clicables. */
function linkify_(range, text) {
  var s = String(text || '');
  var re = /https:\/\/(?:drive|docs)\.google\.com\/[^\s]+/g;
  var builder = SpreadsheetApp.newRichTextValue().setText(s);
  var m;
  var any = false;
  while ((m = re.exec(s)) !== null) {
    builder.setLinkUrl(m.index, m.index + m[0].length, m[0]);
    any = true;
  }
  if (any) range.setRichTextValue(builder.build());
}

/* ── Drive ────────────────────────────────────────────────────── */

function getRootFolder_(props) {
  var id = props.getProperty('DRIVE_FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  var found = DriveApp.getFoldersByName(DEFAULT_FOLDER_NAME);
  var folder = found.hasNext() ? found.next() : DriveApp.createFolder(DEFAULT_FOLDER_NAME);
  props.setProperty('DRIVE_FOLDER_ID', folder.getId());
  return folder;
}

function childFolder_(parent, name) {
  var found = parent.getFoldersByName(name);
  return found.hasNext() ? found.next() : parent.createFolder(name);
}

/* ── Utilidades ───────────────────────────────────────────────── */

/** Evita inyección de fórmulas y respeta el límite de caracteres por celda. */
function sanitize_(v) {
  var s = v === null || v === undefined ? '' : String(v);
  if (s.length > MAX_CELL) s = s.slice(0, MAX_CELL) + ' […]';
  if (/^[=+\-@\t\r]/.test(s) && !/^\d{4}-\d{2}-\d{2}$/.test(s)) s = "'" + s;
  return s;
}

function clean_(v, max) {
  return String(v || '').replace(/[\\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Comparación de longitud constante para el token. */
function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
