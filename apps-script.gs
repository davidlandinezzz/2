/**
 * DR.OSS SOAP notes → Google Sheets
 * ─────────────────────────────────────────────────────────────
 * Recibe filas desde el servidor de DR.OSS (POST /api/sheets) y las agrega
 * a la hoja de cálculo.
 *
 * Instalación (resumen; ver README.md):
 *  1. Crea una hoja de cálculo en Google Sheets → Extensiones → Apps Script.
 *  2. Pega este archivo completo como Code.gs y guarda.
 *  3. Configuración del proyecto (⚙) → Propiedades de la secuencia de comandos:
 *       SHEETS_TOKEN = <el mismo valor que SHEETS_TOKEN en el .env del servidor>
 *       SHEET_NAME   = Notas SOAP          (opcional)
 *       SPREADSHEET_ID = <id>              (opcional; solo si el script NO está
 *                                           vinculado a la hoja)
 *  4. Implementar → Nueva implementación → Tipo "Aplicación web":
 *       Ejecutar como: Yo · Quién tiene acceso: Cualquier persona
 *     Copia la URL que termina en /exec en GOOGLE_SCRIPT_URL del .env.
 *
 * Seguridad: la URL es pública, pero cada solicitud debe traer el token
 * correcto; sin él no se escribe nada. Cambia el token si se filtra y vuelve
 * a desplegar.
 */

var HEADERS = ['Fecha', 'Paciente', 'Edad', 'S', 'O', 'A', 'P', 'Plan CDT', 'Total', 'Próxima cita', 'Advertencias'];
var DEFAULT_SHEET_NAME = 'Notas SOAP';
var TOTAL_COLUMN = 9;
var MAX_CELL = 49000;

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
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

    var row = body.row;
    if (!Array.isArray(row) || row.length !== HEADERS.length) {
      return json_({ ok: false, error: 'bad_request' });
    }

    var values = row.map(function (v, i) {
      if (i === TOTAL_COLUMN - 1) {
        var n = Number(v);
        return isFinite(n) ? n : 0;
      }
      return sanitize_(v);
    });

    lock.waitLock(20000);
    locked = true;

    var sheet = getSheet_(props);
    ensureHeaders_(sheet);
    sheet.appendRow(values);
    var r = sheet.getLastRow();
    sheet.getRange(r, TOTAL_COLUMN).setNumberFormat('#,##0.00');
    sheet.getRange(r, 1, 1, HEADERS.length).setVerticalAlignment('top').setWrap(true);

    return json_({ ok: true, row: r });
  } catch (err) {
    return json_({ ok: false, error: 'exception', message: String((err && err.message) || err) });
  } finally {
    if (locked) {
      try {
        lock.releaseLock();
      } catch (releaseErr) {
        // sin acción
      }
    }
  }
}

/** Comprobación rápida de que la implementación responde. No expone datos. */
function doGet() {
  return json_({ ok: true, service: 'dross-soap-notes' });
}

function getSheet_(props) {
  var name = props.getProperty('SHEET_NAME') || DEFAULT_SHEET_NAME;
  var id = props.getProperty('SPREADSHEET_ID');
  var ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('No hay hoja vinculada: define SPREADSHEET_ID en las propiedades del script.');
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function ensureHeaders_(sheet) {
  if (sheet.getLastRow() > 0) return;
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

  var widths = [100, 190, 80, 320, 320, 260, 320, 380, 100, 130, 320];
  for (var i = 0; i < widths.length; i++) sheet.setColumnWidth(i + 1, widths[i]);

  sheet.getRange('A:A').setNumberFormat('yyyy-mm-dd');
  sheet.getRange(2, TOTAL_COLUMN, sheet.getMaxRows() - 1, 1).setNumberFormat('#,##0.00');
  sheet.getRange(2, 4, sheet.getMaxRows() - 1, 8).setWrap(true);
  try {
    sheet.getRange(1, 1, sheet.getMaxRows(), HEADERS.length).applyRowBanding(SpreadsheetApp.BandingTheme.INDIGO, true, false);
  } catch (bandErr) {
    // la hoja ya tenía bandas; no es crítico
  }
}

/** Evita inyección de fórmulas y respeta el límite de caracteres por celda. */
function sanitize_(v) {
  var s = v === null || v === undefined ? '' : String(v);
  if (s.length > MAX_CELL) s = s.slice(0, MAX_CELL) + ' […]';
  if (/^[=+\-@\t\r]/.test(s) && !/^\d{4}-\d{2}-\d{2}$/.test(s)) s = "'" + s;
  return s;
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
