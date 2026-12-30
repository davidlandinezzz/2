# DR.OSS SOAP notes

Documentación clínica odontológica **por voz** en español latinoamericano. Graba la consulta (o sube un audio), obtén la transcripción en tiempo real y genera una **nota SOAP** con un **plan de tratamiento CDT** por fases, lista para revisar, guardar en el dispositivo y enviar a **Google Sheets**.

PWA instalable en **iPhone** (Safari → *Añadir a pantalla de inicio*) y **Windows** (Edge/Chrome → *Instalar aplicación*).

## Publicar la app en 3 pasos (sin programar)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/davidlandinezzz/2/tree/claude/dross-soap-notes-app-2v5t9j)

1. **Consigue dos claves** (cuentas gratuitas):
   - Deepgram → [console.deepgram.com](https://console.deepgram.com) → *API Keys* → *Create a New API Key*.
   - Gemini → [aistudio.google.com](https://aistudio.google.com) → *Get API key* → *Create API key*.
2. **Pulsa el botón "Deploy to Render"** (crea la cuenta de Render con tu GitHub si no la tienes). Render mostrará tres campos: escribe tu contraseña para la app en `APP_PASSWORD` (mínimo 8 caracteres) y pega las claves en `DEEPGRAM_API_KEY` y `LLM_API_KEY`. Pulsa **Deploy Blueprint**.
3. **Abre la dirección** `https://dross-soap-notes….onrender.com` que aparece en el panel de Render cuando el estado sea *Live*. En el iPhone: ábrela en Safari → Compartir → *Añadir a pantalla de inicio*. En Windows: Edge → ⋯ → Aplicaciones → *Instalar este sitio como aplicación*.

Si el botón no abre el formulario, en Render elige **New → Blueprint**, selecciona el repositorio `davidlandinezzz/2` y la rama `claude/dross-soap-notes-app-2v5t9j`; el resto es igual.

El plan gratuito de Render se apaga tras 15 minutos sin uso y tarda cerca de un minuto en despertar. Úsalo para pruebas con datos ficticios; para pacientes reales cambia a un plan de pago y revisa la sección [Privacidad y cumplimiento](#privacidad-consentimiento-y-cumplimiento-normativo).

---

> **Importante:** la nota y los códigos CDT son borradores generados con IA. El odontólogo debe revisarlos, corregirlos y firmarlos. Los códigos CDT son sugerencias; confírmalos con el manual vigente de la ADA antes de facturar.

---

## Contenido

1. [Funciones](#funciones)
2. [Estructura del proyecto](#estructura-del-proyecto)
3. [Instalación y puesta en marcha](#instalación-y-puesta-en-marcha)
4. [Variables de entorno](#variables-de-entorno)
5. [HTTPS (obligatorio para el micrófono en iPhone)](#https-obligatorio-para-el-micrófono-en-iphone)
6. [Instalar la app en iPhone y Windows](#instalar-la-app-en-iphone-y-windows)
7. [Google Sheets con Apps Script](#google-sheets-con-apps-script)
8. [Proveedores de transcripción e IA](#proveedores-de-transcripción-e-ia)
9. [Seguridad](#seguridad)
10. [Privacidad, consentimiento y cumplimiento normativo](#privacidad-consentimiento-y-cumplimiento-normativo)
11. [Caso de prueba clínico](#caso-de-prueba-clínico)
12. [Pruebas](#pruebas)
13. [API](#api)
14. [Solución de problemas](#solución-de-problemas)

---

## Funciones

**Captura**
- Botón **Grabar / Detener** con cronómetro y medidor de nivel. El audio viaja por WebSocket (`/live`) en fragmentos de **250 ms**.
- Resultados **parciales** (en gris, cursiva) y **finales** (texto normal) en tiempo real.
- Al detener, se envía `CloseStream` al proveedor para recibir los últimos resultados antes de cerrar; el audio queda en un reproductor local (descargable). El audio **no** se guarda en el servidor ni en el historial.
- **Reconexión automática** con espera progresiva: durante un corte se sigue grabando y el audio se acumula para enviarse al reconectar. Si hubo cortes, el botón **Re-transcribir grabación** procesa el audio completo.
- **Subir audio** (`m4a`, `mp3`, `wav`, `ogg`, `aac`, `webm`, hasta **200 MB**) con barra de progreso, cancelar y reintentar. Al terminar, la transcripción se coloca en el cuadro y se genera la nota automáticamente (si *Síntesis automática* está activa).
- La transcripción siempre es **editable** y admite pegar texto.
- **Separar hablantes** (diarización): etiqueta "Hablante 1, 2…" para atribuir lo que dice cada persona.

**Nota SOAP y plan CDT**
- Campos editables: paciente, fecha, edad, S, O, A, P, próxima cita y **advertencias** resaltadas.
- Plan editable por filas: código CDT (autocompleta la descripción con el catálogo base), pieza en **Sistema Universal** (1–32 permanentes, A–T temporales), superficie, fase, costo. Validación visual de pieza y superficies (M, D, O, I, B/F, L/P). Total y subtotales por fase.
- **Vista previa** con la nota completa y el plan agrupado por fase en tablas con subtotales y total general; imprimible / PDF. Las **advertencias para revisión** salen siempre al inicio del PDF, en un recuadro destacado y numeradas.

**Imágenes clínicas**
- Tarjeta **Imágenes clínicas** en Captura: **Tomar foto** (cámara) o **Elegir imágenes** (JPG/PNG; las fotos HEIC del iPhone se convierten solas). Hasta 10 por nota, con **tipo** (Rx periapical, aleta, panorámica, oclusal, corte de CBCT, foto intra/extraoral, captura del escáner) y **pieza** en Universal.
- Se comprimen en el dispositivo (JPEG, lado mayor ≤ 2560 px) y se guardan en IndexedDB con la nota; miniaturas, visor a pantalla completa, vista previa e impresión. Las imágenes que ya no pertenecen a ninguna nota se borran solas.
- **Usar las imágenes al generar la nota** (activado por defecto): se envía a la IA una copia liviana (≤ 1568 px). Reglas: S, O, A, P y el plan salen **solo del dictado**; lo que la IA ve va a **Hallazgos sugeridos por IA en imágenes (no diagnósticos)** y, si contradice el dictado, a advertencias. Nunca agrega procedimientos al plan.
- Archivos DICOM y modelos 3D del escáner (STL/PLY/OBJ) no se admiten todavía: exporta JPG/PNG o una captura de pantalla.

**Reporte en español e inglés**
- En la vista previa: **Español · English · Ambos**. La versión en inglés la traduce la IA desde la nota revisada (terminología dental de EE. UU.); los códigos CDT, piezas, superficies, costos y fechas se copian sin cambios, y los procedimientos del catálogo base usan su descripción en inglés para reclamos. Las fases salen como *Completed today*, *Urgent*, *Phase 1 · Disease control*, *Phase 2 · Restorative*, *Phase 3 · Maintenance*.
- La traducción se guarda con la nota y se rehace sola si la nota cambia (o con **Actualizar traducción**). **Ambos** imprime el español y, en página nueva, el inglés.
- **Ajustes → Idioma en Google Sheets**: español, inglés o ambos (una fila en cada pestaña).

**Guardado**
- Nada se envía a Google Sheets hasta pulsar **Guardar** o **Enviar a Google Sheets**.
- Historial local con abrir/editar, vista previa, **copiar fila TSV**, enviar a Sheets, **eliminar con confirmación** y **exportar CSV** (UTF-8 con BOM, compatible con Excel; separador `,` o `;` configurable).
- Reintento automático de envíos fallidos a Sheets (en el servidor y, si persiste, desde el dispositivo).
- Borrador autoguardado: si se cierra la app, la nota en curso se restaura.

**Particularidades de iPhone y Windows**
- Selección compatible de `mimeType` en `MediaRecorder` (WebM/Opus → Ogg → MP4/AAC).
- En Safari de iPhone, que graba en MP4, el streaming en vivo usa **PCM 16 kHz** vía AudioWorklet (Deepgram no decodifica MP4 fragmentado en vivo); el MP4 se conserva para el reproductor y la re-transcripción.
- Mensajes específicos para permiso de micrófono denegado (iOS y Windows), falta de HTTPS, micrófono ocupado o inexistente, e interrupciones (llamadas, bloqueo de pantalla).
- `localStorage` protegido: modo privado y cuota llena no rompen la app (respaldo en memoria y aviso).
- Pantalla activa durante la grabación (Wake Lock, cuando el navegador lo permite).

---

## Estructura del proyecto

```
├── server.js               Express + WebSocket /live, autenticación, rutas /api
├── lib/
│   ├── config.js           Lectura de .env
│   ├── auth.js             Sesión por cookie firmada (HMAC), límite de intentos
│   ├── log.js              Registro mínimo sin datos clínicos
│   ├── cdt-catalog.js      Catálogo base CDT (descripciones propias, resumidas)
│   ├── normalize.js        Parseo defensivo del JSON del LLM y normalización
│   ├── sheets.js           Fila para Google Sheets + envío con reintentos
│   ├── llm/prompt.js       Prompt del sistema (7 reglas, fases, catálogo)
│   ├── llm/index.js        Gemini / Claude
│   └── stt/                Deepgram (vivo + archivo) y Google STT (archivo)
├── public/
│   ├── index.html          App (protegida por sesión)
│   ├── login.html, login.js
│   ├── styles.css
│   ├── js/app.js           Interfaz, nota, plan, historial, Sheets
│   ├── js/capture.js       Grabación, streaming, reconexión
│   ├── js/dotmatrix.js     Métricas en matriz de puntos (SVG)
│   ├── js/util.js          Utilidades, almacenamiento seguro
│   ├── pcm-worklet.js      Conversión a PCM 16 kHz
│   ├── manifest.json, sw.js
│   └── icons/              SVG + PNG 32, 180 (Apple), 192, 512, 512 maskable
├── apps-script.gs          Receptor de Google Sheets
├── scripts/validate-case.js Validación del caso clínico contra el LLM real
└── test/                   Pruebas (node:test) + caso clínico de referencia
```

---

## Instalación y puesta en marcha

Requisitos: **Node.js 18.17 o superior**.

```bash
git clone <este-repositorio> dross-soap-notes
cd dross-soap-notes
npm install
cp .env.example .env        # en Windows: copy .env.example .env
# edita .env: APP_PASSWORD, DEEPGRAM_API_KEY, LLM_API_KEY, etc.
npm start
```

Abre `http://localhost:3000`. En el mismo equipo, `localhost` se considera seguro y el micrófono funciona. Para usarla desde el iPhone u otro equipo necesitas **HTTPS** (siguiente sección).

El servidor no arranca sin `APP_PASSWORD` (mínimo 8 caracteres). Si faltan claves de proveedores, la app abre igualmente y muestra qué servicio no está configurado.

---

## Variables de entorno

| Variable | Obligatoria | Descripción |
|---|---|---|
| `PORT` | No (3000) | Puerto HTTP. |
| `APP_PASSWORD` | **Sí** | Contraseña para toda la app (web, `/api/*`, WebSocket `/live`). Cambiarla cierra todas las sesiones. |
| `STT_PROVIDER` | No (`deepgram`) | `deepgram` (en vivo + archivos) o `google` (solo archivos). |
| `DEEPGRAM_API_KEY` | Con Deepgram | Clave de Deepgram. Modelo `nova-3`, `language=es`, `smart_format`, `punctuate`. |
| `GOOGLE_STT_API_KEY` | Con Google | API key de Google Cloud con Speech-to-Text habilitado. |
| `LLM_PROVIDER` | No (`gemini`) | `gemini` o `claude`. |
| `LLM_MODEL` | No | Por defecto `gemini-3.8-flash` (Gemini) o `claude-sonnet-5-5` (Claude). |
| `LLM_FALLBACK_MODELS` | No | Modelos de respaldo separados por comas, usados si el principal está saturado (429/5xx) o no existe (404). Por defecto con Gemini: `gemini-3.5-flash,gemini-3.5-flash-lite,gemini-2.5-flash`. `none` los desactiva. |
| `LLM_TRANSLATE_MODELS` | No | Modelos para la traducción al inglés, en orden. Por defecto se intenta primero uno rápido (`gemini-3.5-flash-lite` o `claude-haiku-5-5`) y luego los de la síntesis. La traducción tiene un límite de ~75 s en el servidor y 95 s en la app. |
| `LLM_API_KEY` | **Sí** para síntesis | Clave del proveedor elegido. |
| `GOOGLE_SCRIPT_URL` | Para Sheets | URL `/exec` del Apps Script desplegado. |
| `SHEETS_TOKEN` | Para Sheets | Token compartido con el Apps Script (genera uno largo y aleatorio). |
| `TRUST_PROXY` | No | Número de proxies de confianza (p. ej. `1` en Render, Railway, Fly.io o detrás de Nginx). Necesario para cookies `Secure` y límite de intentos por IP. |

Generar un token aleatorio: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.

---

## HTTPS (obligatorio para el micrófono en iPhone)

Safari solo permite el micrófono en páginas **HTTPS** (o `localhost`). Opciones:

- **Despliegue en un servicio con HTTPS** (Render, Railway, Fly.io, un VPS con Caddy/Nginx + Let's Encrypt). Configura las variables de entorno en el panel del servicio y `TRUST_PROXY=1`.
- **Túnel temporal para pruebas** (p. ej. Cloudflare Tunnel: `cloudflared tunnel --url http://localhost:3000`). Úsalo solo para pruebas; para datos reales usa un despliegue controlado por la clínica.

El WebSocket usa automáticamente `wss://` cuando la página está en HTTPS. Si tu proxy inverso es Nginx, habilita el *upgrade* de WebSocket para la ruta `/live` (`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`) y un `client_max_body_size 210m;` para subir audios de hasta 200 MB.

---

## Instalar la app en iPhone y Windows

**iPhone (iOS 16.4+ recomendado)**
1. Abre la URL HTTPS en **Safari** e inicia sesión.
2. Toca **Compartir** → **Añadir a pantalla de inicio** → **Añadir**.
3. Abre la app desde el icono. La primera grabación pedirá permiso de micrófono.

Nota: la app instalada tiene su propio almacenamiento, separado de Safari (hay que iniciar sesión dentro de la app y el historial no se comparte con Safari).

**Windows 10/11 (Edge o Chrome)**
1. Abre la URL e inicia sesión.
2. Edge: menú **⋯ → Aplicaciones → Instalar este sitio como aplicación**. Chrome: icono de instalar en la barra de direcciones. También desde **Ajustes → Instalar aplicación** dentro de DR.OSS.
3. La app queda en el menú Inicio con su propia ventana.

¿Necesitas un instalador `.msix` para distribuir en la clínica? Con la app publicada en HTTPS, usa [PWABuilder](https://www.pwabuilder.com/) con la URL para generar el paquete de Windows, sin cambiar el código.

---

## Google Sheets con Apps Script

Toma unos 10 minutos y se hace una sola vez. Todo queda en **tu** cuenta de Google: la hoja de cálculo y una carpeta privada de Drive para las imágenes.

**1. Copia el token desde Render**
- Render → tu servicio **dross-soap-notes** → **Environment** → `SHEETS_TOKEN` → pulsa el ojo y copia el valor (Render lo generó al desplegar). Guárdalo en Notas un momento.

**2. Crea la hoja y pega el script**
1. Entra a [sheets.new](https://sheets.new) con la cuenta de Google de la clínica y ponle nombre, p. ej. *DR.OSS – Notas clínicas*.
2. Menú **Extensiones → Apps Script**. Se abre el editor en otra pestaña.
3. Borra todo lo que hay en `Code.gs`, pega el contenido completo de [`apps-script.gs`](apps-script.gs) y guarda (💾 o Ctrl/⌘ + S).

**3. Guarda el token en el script**
- En el editor, a la izquierda: **⚙ Configuración del proyecto** → baja hasta **Propiedades de la secuencia de comandos** → **Añadir propiedad de secuencia de comandos**:
  - Propiedad: `SHEETS_TOKEN` · Valor: el que copiaste de Render → **Guardar propiedades**.
- Opcionales: `SHEET_NAME` (pestaña en español, por defecto `Notas SOAP`), `SHEET_NAME_EN` (por defecto `SOAP Notes (EN)`), `DRIVE_FOLDER_ID` (carpeta de Drive existente; si no, se crea **DR.OSS SOAP notes · Imágenes** en Mi unidad).

**4. Autoriza los permisos**
1. Vuelve a **Editor** (`< >`). Arriba, en el selector de funciones, elige **autorizar** y pulsa **▶ Ejecutar**.
2. Google pide permisos: **Revisar permisos** → elige tu cuenta → si aparece "Google no verificó esta app", pulsa **Configuración avanzada → Ir a … (no seguro)** (es tu propio script) → **Permitir**. Pide acceso a Hojas de cálculo y a Drive (para guardar las imágenes).
3. En el registro debe salir "Listo. Pestañas: … · Carpeta de imágenes: …". Ya existen las dos pestañas con encabezados.

**5. Publica el script como aplicación web**
1. **Implementar → Nueva implementación** → ⚙ junto a "Seleccionar tipo" → **Aplicación web**.
2. *Descripción*: `DR.OSS` · *Ejecutar como*: **Yo** · *Quién tiene acceso*: **Cualquier persona** → **Implementar**.
3. Copia la **URL de la aplicación web** (termina en `/exec`).

**6. Conecta Render**
1. Render → **Environment** → **Add Environment Variable** → Key `GOOGLE_SCRIPT_URL`, Value: la URL `/exec` → **Save Changes**. Render reinicia el servicio solo (1–2 min).
2. En la app: **☰ Ajustes → Probar Google Sheets**. Debe mostrar ✔ con el nombre de la hoja y la carpeta de Drive.
3. Elige **Idioma en Google Sheets** (español, inglés o ambos) y guarda una nota de prueba con datos ficticios.

**Qué se escribe**
- Una fila por nota en `Notas SOAP` (y/o `SOAP Notes (EN)`): `Fecha`, `Paciente`, `Edad`, `S`, `O`, `A`, `P`, `Plan CDT`, `Total`, `Próxima cita`, `Advertencias`, `Imágenes`, `Hallazgos IA (imágenes)`.
- `Plan CDT`: `código #pieza superficie fase costo; …`, p. ej. `D2392 #30 MO Realizado hoy 120.00; D2391 #31 O Fase 2 · Restaurador 85.00` (en inglés: `D2392 #30 MO Completed today 120.00`). Sin código: `[sin código: descripción]`.
- `Imágenes`: una línea por imagen con enlace clicable a Drive (`Imagen 1 · Rx periapical · pieza 30: https://drive.google.com/…`). Las imágenes se guardan en una subcarpeta por nota (`fecha · paciente · id`), **privadas** (no se comparten); si un envío se reintenta, no se duplican.

**Seguridad y mantenimiento**
- La URL del script es pública, pero sin el token correcto no lee ni escribe nada. El script neutraliza textos que empiecen con `=`, `+`, `-` o `@` (inyección de fórmulas).
- Si actualizas `apps-script.gs`: pégalo, guarda y ve a **Implementar → Gestionar implementaciones → ✎ → Versión: Nueva versión → Implementar** (así conservas la misma URL). Si cambias el token, cámbialo en ambos lados.
- Si "Probar Google Sheets" dice que el script es una versión anterior, repite el paso 2 y crea una nueva versión.

---

## Proveedores de transcripción e IA

**Deepgram (recomendado).** Transcripción en vivo y de archivos con `nova-3` en español (`language=es`), `smart_format=true`, `punctuate=true`; diarización opcional. La clave vive solo en el servidor; el navegador habla con el servidor, nunca con Deepgram.

**Google Speech-to-Text (alternativa).** `STT_PROVIDER=google`. Transcribe archivos `wav`, `mp3`, `ogg` y `webm` de hasta 10 MB (límite del envío directo de Google); no admite `m4a`/`aac`. Con este proveedor no hay transcripción en vivo: la app graba y transcribe el audio completo al detener.

**Síntesis (LLM).** `LLM_PROVIDER=gemini` o `claude`, con el modelo en `LLM_MODEL`. El servidor exige **solo JSON** y lo procesa de forma defensiva: elimina bloques markdown o texto extra, reintenta hasta 3 veces por modelo con espera creciente si el proveedor está saturado (429/5xx), pasa a los modelos de respaldo (`LLM_FALLBACK_MODELS`) si el principal sigue fallando o no existe, reintenta una vez si el JSON no es válido, y normaliza el resultado (fases exactas, piezas en Sistema Universal —si llega un número que solo existe en FDI, como 46, lo convierte a Universal (30) y lo deja en advertencias—, superficies, costos numéricos, códigos CDT con formato `D####`). Lo dudoso se agrega a `advertencias`.

El prompt del sistema (`lib/llm/prompt.js`) incluye literalmente las 7 reglas de síntesis, el formato de salida, la guía de fases, la referencia del Sistema Universal, la conversión FDI → Universal y el catálogo base CDT.

---

## Seguridad

- **Claves solo en el servidor** (`.env`). Nunca llegan al navegador ni se imprimen en registros. `/api/config` solo informa si cada servicio está configurado.
- **Contraseña obligatoria** para toda la app: páginas, `/api/*` y WebSocket `/live` (se cierra con código **4001** si no hay sesión válida). Cookie `HttpOnly`, `SameSite=Lax`, `Secure` en HTTPS, firmada con HMAC y válida 12 h. Límite de 10 intentos fallidos por IP cada 15 min. Comparaciones de tiempo constante.
- **Verificación de origen** en peticiones que modifican datos y en el WebSocket.
- **Sin audio en disco**: `multer` en memoria (máx. 200 MB) y el búfer se libera al terminar.
- **Sin datos clínicos en registros**: el registro solo contiene eventos técnicos (códigos de estado, duraciones, tamaños).
- **Encabezados**: CSP estricta (sin scripts ni estilos en línea), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (solo micrófono), HSTS en HTTPS.
- El **Service Worker** nunca almacena respuestas de `/api/*`.
- **En el dispositivo**: el historial vive en `localStorage` del navegador. Protege el equipo con código/contraseña y cifrado (FileVault, BitLocker, iPhone con código), no uses equipos compartidos y usa **Ajustes → Borrar datos locales** al retirar un dispositivo.

---

## Privacidad, consentimiento y cumplimiento normativo

DR.OSS SOAP notes procesa **información de salud identificable**. La app incluye:

- Un **aviso de privacidad** al iniciar cada sesión del navegador, que debe aceptarse.
- Una casilla de **consentimiento informado del paciente** obligatoria en cada nota para grabar o subir audio; se registra con fecha en la nota local.
- El aviso explícito de que el audio, el texto y las **imágenes clínicas** se envían **cifrados (HTTPS/TLS)** a proveedores externos de transcripción e IA.
- Las imágenes se guardan en el dispositivo (IndexedDB) y, al enviar a Sheets, en una carpeta **privada** de tu Google Drive; el servidor las procesa solo en memoria. Las radiografías y fotos también son información de salud: aplican los mismos acuerdos (Google Workspace con BAA para Drive en EE. UU.). Las imágenes no deben mostrar el rostro del paciente salvo que sea clínicamente necesario.
- La traducción al inglés envía el texto de la nota al proveedor de IA configurado, igual que la síntesis.

Antes de usarla con pacientes reales, la clínica debe:

1. **Firmar acuerdos de tratamiento de datos** con cada proveedor que recibe información: transcripción (Deepgram o Google Cloud), IA (Google o Anthropic), Google Workspace (Sheets/Apps Script) y el hosting del servidor.
   - En **EE. UU. (HIPAA)**: un **Business Associate Agreement (BAA)** con cada proveedor que procese PHI, y confirmar que el producto concreto que usas está cubierto por ese BAA (no todos los planes ni APIs lo están). Evita niveles gratuitos de APIs de IA, cuyas condiciones pueden permitir el uso de los datos para mejorar productos.
   - En **Latinoamérica**, revisa la ley aplicable y sus requisitos de consentimiento, transferencia internacional de datos y seguridad, por ejemplo: México (Ley Federal de Protección de Datos Personales en Posesión de los Particulares), Colombia (Ley 1581 de 2012), Argentina (Ley 25.326), Chile (Ley 19.628 y su reforma por la Ley 21.719), Perú (Ley 29733).
   - En la **UE**, el RGPD trata los datos de salud como categoría especial.
2. **Configurar la retención**: el servidor no guarda nada; Google Sheets y los dispositivos sí. Define quién accede a la hoja, cuánto tiempo se conservan las notas y cómo se eliminan.
3. **Informar al paciente** de qué se graba, para qué, qué terceros procesan la información y cómo ejercer sus derechos.
4. **Revisar la nota** siempre antes de incorporarla al expediente clínico.

Esta sección es orientativa y no constituye asesoría legal. Confirma los requisitos con un asesor de cumplimiento de tu jurisdicción.

---

## Caso de prueba clínico

`test/fixtures/caso-30.txt` contiene una consulta realista (diálogo doctora–paciente + dictado, numeración Universal): caries profunda ocluso-mesial en la **30** (primer molar inferior derecho) con pulpitis reversible, restauración de resina MO **realizada hoy**, y plan futuro (resina oclusal en 31, aleta de mordida ×4, profilaxis con costo dudoso, endodoncia condicional).

El JSON esperado está en `test/fixtures/caso-30.expected.json`. Puntos que valida:

| Regla | Qué debe ocurrir |
|---|---|
| 1. No inventar | Costo de profilaxis dudoso ("60 u 80") → `costo: ""` + advertencia. |
| 2. S vs O | Síntomas en S; frío, percusión y Rx en O. |
| 3. Negaciones | "Niega dolor espontáneo y nocturno", "Niega alergias". |
| 5. Universal | "la treinta" → `30`; "mesio oclusal" → `MO`. |
| 6. Ambigüedad | "Consulta" sin tipo → `cdt: ""` + advertencia; endodoncia condicional fuera del plan + advertencia. |
| Fases | D2392/D0220 en *Realizado hoy*; D0274 en *Fase 1 · Control*; D2391 en *Fase 2 · Restaurador*; D1110 en *Fase 3 · Mantenimiento*. |

```json
{
  "paciente": "María Fernanda Rojas",
  "fecha": "2026-11-26",
  "edad": "34 años",
  "S": "Dolor en molar inferior derecho al frío, de dos semanas de evolución; cede rápidamente. Niega dolor espontáneo y nocturno. Niega alergias medicamentosas.",
  "O": "Pieza 30: caries profunda OM. Prueba de frío positiva, cede en menos de 5 s. Percusión negativa, sin movilidad. Encía sin inflamación. Rx periapical 30: radiolucidez próxima a la cámara pulpar sin exposición evidente; sin lesión periapical.",
  "A": "Pulpitis reversible en 30 secundaria a caries profunda.",
  "P": "Realizado hoy en 30: anestesia infiltrativa con lidocaína 2 % con epinefrina (1 cartucho), aislamiento absoluto, remoción de caries, protección pulpar indirecta con ionómero de vidrio y restauración con resina compuesta MO. Indicaciones: evitar alimentos muy fríos por 48 h; ibuprofeno 400 mg cada 8 h si hay dolor, máximo 3 días. Control en 6 semanas con prueba de vitalidad del 30; si persiste el dolor o aparece dolor espontáneo, valorar endodoncia. Pendiente: resina oclusal en 31, radiografías de aleta de mordida (4) y profilaxis.",
  "proxima_cita": "2027-01-08",
  "plan": [
    { "cdt": "", "descripcion": "Consulta / evaluación oral (tipo no especificado)", "pieza": "", "superficie": "", "fase": "Realizado hoy", "costo": 45 },
    { "cdt": "D0220", "descripcion": "Radiografía periapical, primera imagen", "pieza": "30", "superficie": "", "fase": "Realizado hoy", "costo": 25 },
    { "cdt": "", "descripcion": "Protección pulpar indirecta con ionómero de vidrio", "pieza": "30", "superficie": "", "fase": "Realizado hoy", "costo": "" },
    { "cdt": "D2392", "descripcion": "Resina compuesta posterior, 2 superficies", "pieza": "30", "superficie": "MO", "fase": "Realizado hoy", "costo": 120 },
    { "cdt": "D0274", "descripcion": "Radiografías de aleta de mordida, 4 imágenes", "pieza": "", "superficie": "", "fase": "Fase 1 · Control", "costo": "" },
    { "cdt": "D2391", "descripcion": "Resina compuesta posterior, 1 superficie", "pieza": "31", "superficie": "O", "fase": "Fase 2 · Restaurador", "costo": 85 },
    { "cdt": "D1110", "descripcion": "Profilaxis (limpieza) en adulto", "pieza": "", "superficie": "", "fase": "Fase 3 · Mantenimiento", "costo": "" }
  ],
  "advertencias": [
    "Tipo de evaluación de la consulta no especificado (D0140 limitada vs. D0150 integral); se dejó sin código.",
    "Protección pulpar indirecta realizada en 30 sin código en el catálogo base; asignar código si corresponde.",
    "Endodoncia del 30 condicionada a la evolución; no se incluyó en el plan.",
    "Costo de la profilaxis no confirmado (se mencionaron 60 u 80); se dejó en blanco."
  ],
  "hallazgos_imagen": []
}
```

Total estimado: **$275.00** (45 + 25 + 120 + 85).

Para validarlo contra tu LLM real (con el servidor en marcha y `LLM_API_KEY` configurada):

```bash
npm run validate:case
```

El script inicia sesión, envía la transcripción a `/api/synthesize` y verifica 17 hechos clínicos clave (no el texto literal, porque los LLM no son deterministas). También puedes pegar el texto de `caso-30.txt` en el cuadro de transcripción y pulsar **Generar nota SOAP**.

---

## Pruebas

```bash
npm test
```

Ejecuta (sin llamar a proveedores externos):
- Parseo defensivo del JSON, normalización de fases, numeración Universal (con conversión desde FDI), superficies y costos.
- Presencia literal de las 7 reglas en el prompt.
- Formato de la fila de Google Sheets.
- Integración del servidor: redirección a login, 401 en la API, 403 por origen ajeno, cierre **4001** del WebSocket sin sesión, respuestas claras cuando faltan claves, rechazo de formatos no admitidos y cierre de sesión.

---

## API

Todas las rutas (salvo `login`, `logout` y `session`) requieren sesión.

| Método | Ruta | Descripción |
|---|---|---|
| `POST` | `/api/login` | `{ "password" }` → cookie de sesión (204). |
| `POST` | `/api/logout` | Cierra la sesión. |
| `GET` | `/api/session` | `{ authenticated }`. |
| `GET` | `/api/config` | Estado de los servicios (sin claves). |
| `GET` | `/api/catalog` | Catálogo base CDT. |
| `POST` | `/api/transcribe` | `multipart/form-data` con `audio` (≤ 200 MB) y `diarize` (`1`/`0`) → `{ text, duration }`. 422 `no_speech` si no hay voz. |
| `POST` | `/api/synthesize` | `{ transcripcion, fecha_consulta }` → `{ nota }`. Con imágenes: `multipart/form-data` con `payload` (el mismo JSON + `imagenes: [{tipo, pieza}]`) y hasta 10 archivos `imagen` (JPG/PNG/WebP, ≤ 8 MB c/u, ≤ 13 MB en total). |
| `POST` | `/api/translate` | `{ nota }` → `{ nota }` en inglés (solo textos; códigos, piezas, fases y costos sin cambios). |
| `POST` | `/api/sheets` | `{ nota, imagenes, idiomas: ["es","en"], en }` (o multipart con `payload` + archivos `imagen` llamados `<id>.jpg`) → sube imágenes a Drive y agrega la(s) fila(s); devuelve `{ row, imagenes: [{id, url}] }`. 503 si Sheets no está configurado. |
| `GET` | `/api/sheets/test` | Comprueba token, hoja y carpeta de Drive sin escribir datos. |
| `GET` | `/api/diagnostico` | Prueba de la IA con una consulta ficticia. |
| `WS` | `/live?mode=container\|pcm&diarize=1` | Audio binario → `{type:'ready'}`, `{type:'transcript', text, is_final, speaker}`, `{type:'closed'}`. Enviar `{type:'close'}` para finalizar. |

Códigos de cierre del WebSocket: `4001` no autorizado · `4002` STT sin configurar · `4003` origen no permitido · `4004` proveedor sin streaming · `4010` clave rechazada · `4415` formato no decodificable (el cliente cambia a PCM) · `4502` proveedor desconectado (el cliente reconecta).

---

## Solución de problemas

| Síntoma | Causa probable y solución |
|---|---|
| "El micrófono requiere una conexión segura" | Abre la app por **HTTPS**. |
| Permiso de micrófono denegado en iPhone | Ajustes → Apps → Safari → Micrófono → Permitir (o "aA" → Ajustes del sitio web). Si usas la app instalada, ciérrala y ábrela de nuevo. |
| Permiso denegado en Windows | Candado de la barra de direcciones → Micrófono → Permitir; y Configuración → Privacidad y seguridad → Micrófono. |
| "Grabando (sin vivo)" | Falta `DEEPGRAM_API_KEY`, el proveedor es Google o la clave fue rechazada. El audio se conserva y se transcribe al detener si hay proveedor configurado. |
| Cualquier error al generar la nota | Menú (☰) → **Probar conexión con la IA**: envía una consulta ficticia, muestra la respuesta real del proveedor, los modelos que tu clave puede usar y la versión del servidor (`v1.2.0 · commit`). |
| "El proveedor de IA está saturado o caído (503)" | Google o Anthropic no tienen capacidad en ese momento. La app ya reintentó, probó los modelos de respaldo y los que tu clave tiene disponibles; espera unos minutos y pulsa **Generar nota SOAP** de nuevo (la transcripción no se pierde). En Render → *Logs* verás `llm_call_failed` con el modelo y el código. |
| "El proveedor de IA rechazó la clave" | `LLM_API_KEY` mal copiada (espacios, incompleta) o de otro proveedor. En Render → *Environment* pégala de nuevo y guarda. |
| "Límite de uso del proveedor de IA alcanzado" | Plan gratuito de Gemini: límite por minuto o por día. Espera o activa la facturación en Google AI Studio. |
| "No se detectó voz en el archivo" | El audio está en silencio, muy bajo o en otro idioma. |
| Sheets: "El Apps Script no devolvió JSON" | La implementación no tiene acceso "Cualquier persona" o la URL no es la de `/exec`. |
| Sheets: "no tiene permiso para Google Drive" | En el editor del Apps Script ejecuta la función **autorizar** y acepta los permisos; luego crea una nueva versión de la implementación. |
| Una imagen del iPhone o de Windows "no se pudo abrir" | Formato HEIC en Windows o DICOM: expórtala como JPG/PNG (o usa **Tomar foto** en el iPhone). |
| La traducción al inglés tarda o falla | La vista previa muestra los segundos y, si falla, el motivo real y **Reintentar traducción**; mientras tanto puedes imprimir en español. Menú → **Probar conexión con la IA** incluye una prueba de traducción con su tiempo y modelo. |
| Sheets: "El token no coincide" | `SHEETS_TOKEN` del `.env` y la propiedad del script deben ser idénticos. |
| El historial desapareció | Se borraron los datos del navegador o se usa otro navegador/la app instalada (almacenamientos distintos). Exporta CSV periódicamente o usa Google Sheets como respaldo. |
