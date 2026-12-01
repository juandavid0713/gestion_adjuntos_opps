/* ===========================================================================
   VALIDACIÓN DE ADJUNTOS CON EL AGENTE DE ZIA AGENTS (sección nueva)
   ---------------------------------------------------------------------------
   FLUJO ACTUAL (sin subida a ZFS y SIN "attachments" en el body):
     1. El usuario carga el adjunto de "Pruebas saber11" (#inputGroupFile1) o
        "Pruebas saberpro" (#inputGroupFile7) en el widget.
     2. extraerTextoDocumento(file) extrae el TEXTO del documento:
          - PDF digital        -> pdf-parse v2.4.5 (parser.getText())
          - imagen (jpg/png/..) o PDF escaneado (sin capa de texto)
                               -> OCR con tesseract.js v5.1.1 (spa+eng)
     3. triggerValidationAgent(texto) arma el body
          { "query": "<contexto del formulario + texto extraído>",
            "systemArgs": {}, "reasoning": false }        <- SIN "attachments"
        y lo envía (replica el ejemplo Deluge adjunto y la documentación de la
        "API de agente"). El contexto incluye número de documento, tipo de
        programa, tipo de prueba, número de registro diligenciado y fecha de
        aplicación (construirQuery).
     4. evaluateAgentResponse() interpreta la respuesta del agente ->
        'valid' | 'invalid' | 'unknown' ('unknown' deja el botón bloqueado).
        PRIORIDAD: el JSON estructurado que ahora devuelve el agente
        ({ estado_definitivo, documento_estudiante, tipo_documento,
           coincidencia_identidad, justificacion } -> ver REGLAS DE DECISIÓN
        más abajo). Si ese JSON no viene o está mal formado, se aplica el
        FLUJO DE RESPALDO de siempre (flags estructurados + palabras clave).
     5. Además de la identidad, el widget aplica las reglas DETERMINISTAS del
        instructivo "Validaciones pruebas saber" (PASO 1b de este archivo):
        estructura del código Saber 11 / Saber Pro, coincidencia del número de
        registro del adjunto con el diligenciado y reglas de la fecha de
        aplicación. No dependen del LLM y bloquean el envío si fallan.

   LLAMADA AL AGENTE (replica el ejemplo Deluge adjunto y la documentación de
   la "API de agente"):
      método : POST https://ziaagents.zoho.com/ziaagents/api/v1/agents/
               8500000000798085/trigger   (org 914859810, tomadas del ejemplo)
      headers: X-ZIAAGENTS-ORG: 914859810
               X-ZIAAGENTS-AGENT-SESSION-ID: <ID DE LA OPORTUNIDAD>
               Content-Type: application/json
               Authorization: Zoho-oauthtoken <access-token>  -> lo inyecta ZRC
               desde la conexión ZIAAGENTS_CONNECTION (ámbito ZiaAgents.agents.TRIGGER)
      body   : { "query": "<texto>", "systemArgs": {}, "reasoning": false }

   LIBRERÍAS DE EXTRACCIÓN (cargadas en widget.html ANTES de index.js, con
   versiones fijas en jsDelivr):
      - pdf-parse 2.4.5     -> global "PdfParse"  (UMD + pdf.worker.mjs)
      - tesseract.js 5.1.1  -> global "Tesseract" (UMD)

   SUPUESTOS documentados a pedido del requerimiento:
     1. Conexión ZRC: el valor actual de ZIAAGENTS_CONNECTION es "zia_agents"
        y debe existir en Zoho Connections con permisos para llamar a
        agents.zoho.com / ziaagents.zoho.com (mismo esquema que "workdrive" /
        "crm_cun" que ya se usan en este archivo). Si la conexión tiene otro
        nombre, cambiarla en ZIAAGENTS_CONNECTION.
     2. Respuesta esperada del agente: { "data": { "response": "<texto>" } }.
        El agente responde AHORA con un JSON estructurado que puede llegar como
        objeto, como string JSON puro, envuelto en ```json ... ``` o con texto
        antes/después del objeto: { estado_definitivo, documento_estudiante,
        tipo_documento, coincidencia_identidad, justificacion }.
        evaluateAgentResponse() lo interpreta PRIMERO (ver evaluarRespuestaJson
        y las REGLAS DE DECISIÓN); si ese JSON no viene o está mal formado, se
        aplica el respaldo actual: { response }, { message }, la respuesta
        directa y flags estructurados ({valid:false}, {status:"INVALID"}) con
        PALABRAS_CLAVE_* y PATRON_NEGACION.
     3. El campo "query" del body se arma en construirQuery() (ÚNICO punto de
        ajuste): "Número de documento del estudiante: <doc>" + el texto
        extraído del adjunto. El número de documento se incluye porque el
        agente lo compara contra el contenido del adjunto (requisito previo);
        si se prefiere enviar solo el texto, se cambia en esa función.
     4. ZDK.Client.showLoader reemplaza el mensaje del loader mostrado, por lo
        que los pasos se anuncian en secuencia: "Extrayendo texto del
        documento..." -> "Aplicando OCR..." -> "Validando documento con el
        agente...".
     5. tesseract.js NO recibe "langPath": por defecto descarga los datos de
        idioma desde jsDelivr
        (https://cdn.jsdelivr.net/npm/@tesseract.js-data/<lang>/4.0.0_best_int,
        calculado POR CADA idioma) y un langPath fijo no serviría para la
        combinación "spa+eng".
     6. Si pdf-parse no puede ni leer ni rasterizar el PDF (archivo dañado) o
        si el OCR falla, extraerTextoDocumento() lanza un error; quien llama
        deja la validación en 'unknown' y el botón queda bloqueado.
     7. ZIAAGENTS_AGENT_ID, la URL del trigger, los headers y la conexión NO
        se tocaron: ya estaban correctos.
        https://ziaagents.zoho.com/ziaagents/api/v1/agents/8500000000798085/trigger
     =========================================================================== */

const ZIAAGENTS_ORG_ID = "914859810";
const ZIAAGENTS_AGENT_ID = "8500000000798085";
const ZIAAGENTS_TRIGGER_URL = "https://ziaagents.zoho.com/ziaagents/api/v1/agents/" + ZIAAGENTS_AGENT_ID + "/trigger";
const ZIAAGENTS_CONNECTION = "zia_agents";

/* --- Palabras clave de la respuesta del agente (fáciles de ajustar) --------
   Se comparan en minúsculas y sin acentos (ver normalizarTexto), por lo que se
   pueden escribir con o sin tilde.

   INVÁLIDO = el adjunto NO coincide con el número de documento del estudiante
              O el documento adjunto NO es válido (también aplica a la negación
              "no es válido", "does not match", etc.).
   VÁLIDO   = el agente confirma que el adjunto SÍ corresponde / SÍ es válido.

   IMPORTANTE: se evalúan PRIMERO las de INVÁLIDO, así frases como "no coincide"
   o "no es válido" nunca caen en la lista de válidos por contener "coincide" /
   "válido". */
const PALABRAS_CLAVE_INVALIDO = [
    "no coincide",
    "no correspond",
    "no es válido",
    "no es valido",
    "no válido",
    "no valido",
    "inválido",
    "invalido",
    // Inglés (importante: "invalid" va aquí para que no lo capture "valid")
    "invalid",
    "does not correspond",
    "does not match",
    "document not valid",
    "not valid",
    "no match",
    "mismatch",
    "failed",
    "failure",
    "reject",
    "unmatched",
    "incorrect",
    "rechazad"
];

const PALABRAS_CLAVE_VALIDO = [
    "coincide",
    "corresponde",
    "es válido",
    "es valido",
    "válido",
    "valido",
    "valid",
    "matches",
    "match",
    "aprobado",
    "aprobada",
    "approved",
    "correcto",
    "correcta"
];

/* Negación general: detecta "no" seguido (dentro de una ventana corta) de una
   palabra de la lista VÁLIDO, p. ej. "no es un documento válido" o "el archivo
   no corresponde al estudiante". Se evalúa junto con las palabras clave de
   INVÁLIDO, es decir ANTES que las de VÁLIDO. La ventana es corta a propósito
   para no confundir frases como "no hay observaciones, el documento es válido". */
const PATRON_NEGACION = /\bno\b[^.?!]{0,20}\b(valido|coincide|coinciden|corresponde|corresponden|match|matches|aprobado|aprobada|correcto|correcta)\b/;

/** Minúsculas + sin acentos, para comparar la respuesta con las listas de arriba. */
const normalizarTexto = (texto) => String(texto === null || texto === undefined ? "" : texto)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

let globalState = {
    globalEntity: '',
    globalEntityId: '',
    userId: '',
    periodosVigentes: [],
    contactId: '',
    globalFolderId: '',
    globalTipoPrograma: '',
    globalPrograma: '',
    globalDoc: ''
};

export const setGlobalPrograma = (programa) => {
    globalState.globalPrograma = programa;
};

export const getGlobalPrograma = () => {
    return globalState.globalPrograma;
};

export const setContactInfo = (entity, entityId) => {
    globalState.globalEntity = entity;
    globalState.globalEntityId = entityId;
};

export const getContactInfo = () => {
    return {
        entity: globalState.globalEntity,
        entityId: globalState.globalEntityId,
    };
};

export const setGlobalFolderId = (folderId) => {
    globalState.globalFolderId = folderId;
};

export const getGlobalFolderId = () => {
    return globalState.globalFolderId;
};

export const setGlobalTipoPrograma = (tipoPrograma) => {
    globalState.globalTipoPrograma = tipoPrograma;
};

export const getGlobalTipoPrograma = () => {
    return globalState.globalTipoPrograma;
};

export const setGlobalDoc = (doc) => {
    globalState.globalDoc = doc;
};

export const getGlobalDoc = () => {
    return globalState.globalDoc;
};

/**
 * ZRC puede RESOLVER (sin lanzar) cuando la respuesta trae un error HTTP:
 * { status: 400, data: null, error: { code, message } }. Esta función lanza en
 * ese caso para que los flujos nuevos no continúen con respuestas fallidas.
 */
const verificarRespuestaZrc = (response, contexto) => {
    if (!response || typeof response !== 'object') return response;
    const errorPayload = response.error;
    if (errorPayload && typeof errorPayload === 'object' && (errorPayload.code || errorPayload.message)) {
        throw new Error(contexto + ': ' + (errorPayload.message || errorPayload.code));
    }
    const status = typeof response.status === 'number' ? response.status : null;
    if (status !== null && status >= 400) {
        throw new Error(contexto + ': error HTTP ' + status);
    }
    return response;
};

/**
 * Verificación adicional para CRM: los endpoints de escritura pueden devolver
 * HTTP 200 con el resultado POR REGISTRO dentro de data (patrón habitual:
 * { data: [{ code: "SUCCESS" | "INVALID_DATA" | ..., status: "error", ... }] }).
 * Sin este chequeo, un guardado fallido se vería como exitoso.
 */
const verificarRespuestaCrm = (response, contexto) => {
    verificarRespuestaZrc(response, contexto);
    const cuerpo = response && response.data;
    const registros = (cuerpo && Array.isArray(cuerpo.data)) ? cuerpo.data : [];
    for (const registro of registros) {
        if (!registro || typeof registro !== 'object') continue;
        const estado = (typeof registro.status === 'string') ? registro.status.toLowerCase() : '';
        const codigo = (typeof registro.code === 'string') ? registro.code : '';
        const esError = estado === 'error' || estado === 'failure' ||
            /error|invalid|mandatory|duplicate|not[_ ]?found/i.test(codigo);
        if (esError) {
            throw new Error(contexto + ': ' + (registro.message || codigo || 'Zoho CRM reportó un error al guardar'));
        }
    }
    return response;
};

export const createFolder = async (folderName) => {
     ZDK.Client.showLoader({
                type: 'page',
                template: 'vertical-bar',
                message: 'Creando carpeta...'
        });
    
    const create_folder = await zrc.request({
        method: 'POST',
        path: 'https://www.zohoapis.com/workdrive/api/v1/files',
        connection: 'workdrive',
        body: {
            "data": {
                "attributes": {
                    "name": folderName,
                    "parent_id": "7us0qa3598843e17a4ef1bbd639c34d2c3904"
                },
                "type": "files"
            }
        },
        responseType: 'json'
    });
    ZDK.Client.hideLoader();
    return create_folder;
};

export const getDealsCoql = async (coqlQuery) => {
    ZDK.Client.showLoader({
                type: 'page',
                template: 'vertical-bar',
                message: 'Recuperando información...'
        });
    const response = await zrc.post("/crm/v8/coql", coqlQuery);
    ZDK.Client.hideLoader();
    return response;
};

/* Nombres API de los campos nuevos de la oportunidad, indicados tal cual en el
   requerimiento: Fecha_aplicaci_n_prueba y N_mero_de_registro_prueba. */
const API_NAME_FECHA_APLICACION = "Fecha_aplicaci_n_prueba";
const API_NAME_NUMERO_REGISTRO = "N_mero_de_registro_prueba";

/**
 * Actualiza la oportunidad.
 *
 * Backward-compatible: se conserva la firma original updateDeal(dealId, folderId)
 * y se acepta también updateDeal(dealId, { folderId, fechaAplicacionPrueba,
 * numeroRegistro }). Los campos nuevos SOLO se envían si tienen valor, de modo
 * que la llamada de PageLoad (que únicamente guarda la carpeta recién creada)
 * no se rompe.
 *
 * @param {string} dealId  id de la oportunidad
 * @param {string|object} options  folderId (string) u objeto { folderId, fechaAplicacionPrueba, numeroRegistro }
 */
export const updateDeal = async (dealId, options) => {
    let folderId = '';
    let fechaAplicacionPrueba = '';
    let numeroRegistro = '';

    if (options !== null && typeof options === 'object') {
        folderId = options.folderId || '';
        // Se recortan los espacios: un valor en blanco no debe enviarse
        fechaAplicacionPrueba = String(options.fechaAplicacionPrueba || '').trim();
        numeroRegistro = String(options.numeroRegistro || '').trim();
    } else {
        folderId = options || '';
    }

    const payload = {};
    if (folderId !== '' && folderId !== null && folderId !== undefined) {
        payload.Workdrive_Folder_ID = folderId;
    }
    // Campo tipo Date de Zoho CRM: formato "YYYY-MM-DD" (value del input type="date")
    if (fechaAplicacionPrueba) {
        payload[API_NAME_FECHA_APLICACION] = fechaAplicacionPrueba;
    }
    // Campo tipo Text: string tal como lo escribió el usuario
    if (numeroRegistro) {
        payload[API_NAME_NUMERO_REGISTRO] = numeroRegistro;
    }

    const enviar = (data) => zrc.put(`/crm/v8/Deals/${dealId}`, { data: [data] });

    ZDK.Client.showLoader({
                type: 'page',
                template: 'vertical-bar',
                message: 'Actualizando oportunidad...'
        });

    let response;
    try {
        response = await enviar(payload);
        verificarRespuestaCrm(response, 'updateDeal');
    } finally {
        ZDK.Client.hideLoader();
    }
    return response;
};


export const uploadFile = async (file, parentId,fileType) => {
     ZDK.Client.showLoader({
                type: 'page',
                template: 'vertical-bar',
                message: 'Subiendo archivos...'
    });
    
	const folderId = parentId;
	const path = "https://zohoapis.com/workdrive/api/v1/upload";
	const formData = new FormData();
	formData.append("filename", file.name);
	formData.append("override-name-exist", "true");
	formData.append("parent_id", folderId);
	formData.append("content", file);
	const uploadRes = await zrc.post(path, formData, {
		connection: "workdrive"
	});
    ZDK.Client.hideLoader();
    return uploadRes;
};

export const linkFile = async (dealId, permalink, title) => {
     ZDK.Client.showLoader({
                type: 'page',
                template: 'vertical-bar',
                message: 'Linkeando archivos...'
    });
    let perma = encodeURIComponent(permalink);
    let tit = encodeURIComponent(title);
    const linkRes2 = await zrc.request({
        method: "post",
        path: `https://www.zohoapis.com/crm/v8/Deals/${dealId}/Attachments/attachmentUrl=${permalink}&title=${title}`,
        headers: {
                "content-type": "boundary=----WebKitFormBoundarYWxkTrZu0gW"
        },
        connection: "crm_cun",
        
    }); 
    ZDK.Client.hideLoader();
    return linkRes2;
};

export const fileToGCP = async (file,fileName,doc) => {
    ZDK.Client.showLoader({
        type: 'page',
        template: 'vertical-bar',
        message: 'Subiendo archivo a GCP...'
    });
    const contentType = file.type || 'application/octet-stream';
    //console.log('tipo de archivo:', contentType);
    const rawPath = `zoho/oportunidades/${doc}/${fileName}`;
    const encodedPath = encodeURIComponent(rawPath);
    const formData = new FormData();
    formData.append("file", file);

    const response = await zrc.request({
        method: "post",
        headers : {
            "Content-Type": contentType,
        },
        path: `https://www.googleapis.com/upload/storage/v1/b/it-docs-fuv2-std-useast4/o?uploadType=media&name=${encodedPath}`,
        body: formData,
        connection: "gcp_conn"
    });

    ZDK.Client.hideLoader();
    return response;
};

export const fileToAWS = async (file, fileName, doc, program) => {
    ZDK.Client.showLoader({
        type: 'page',
        template: 'vertical-bar',
        message: 'Subiendo archivo a AWS...'
    });

    const getToken = await zrc.request({
        method: "post",
        headers: {
            "x-internal-key": "a7b3c9f2e1d4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0"
        },
        path: `https://appdocat.cunapp.pro/internal/generate-token`,
    });
    const token = getToken.data.token;
    //console.log("getToken:", getToken);
    //console.log('Token obtenido para AWS S3:', token);
    let bodyParams = new FormData();
    bodyParams.append("cedula", doc);
    bodyParams.append("programa", program);
    bodyParams.append("file", file);
    bodyParams.append("source", "zoho");
    bodyParams.append("tipoDocumento", fileName);
    const uploadResponseAWS = await zrc.request({
        method: "post",
        headers: {
            "Authorization": `Bearer ${token}`
        },
        path: `https://appdocat.cunapp.pro/storage/upload/v2`,
        body: bodyParams
    });
    //console.log('respuesta upload AWS S3:', uploadResponseAWS.data);
    

    ZDK.Client.hideLoader();
    return uploadResponseAWS;
};

/* ===========================================================================
   EXTRACCIÓN DE TEXTO DEL ADJUNTO (nuevo flujo: SIN subida a ZFS)
   ---------------------------------------------------------------------------
   El texto del documento viaja al agente dentro de "query", por lo que ya NO
   se sube el archivo a ZFS y el body NO lleva la llave "attachments".

   Librerías cargadas en widget.html con versiones fijas:
     - pdf-parse 2.4.5   global "PdfParse"  -> PDF digital (getText) y
                           rasterizado de páginas (getScreenshot) para el OCR.
     - tesseract.js 5.1.1 global "Tesseract" -> OCR de imágenes y de PDFs
                           escaneados, idiomas "spa+eng".
   =========================================================================== */

// Constantes ajustables (exportadas para poder probarlas):

// PDF con al menos esta cantidad de caracteres alfanuméricos -> PDF digital
export const MIN_CARACTERES_PDF_DIGITAL = 30;
// OCR (imágenes y PDF escaneado): por debajo de esta cantidad de caracteres
// alfanuméricos se considera que el OCR no leyó el documento (texto basura).
// En ese caso se lanza error -> la validación queda en 'unknown' (con opción de
// reintentar) en vez de mandar texto ilegible al agente.
export const MIN_CARACTERES_OCR = 20;
// Máximo de páginas del PDF que se rasterizan para aplicar OCR (velocidad)
export const MAX_PAGINAS_OCR = 3;
// Ancho (px) al rasterizar cada página: ~300 DPI para una hoja carta
const ANCHO_PAGINA_OCR = 2200;
/* --- CALIDAD DEL OCR (prevención de dígitos perdidos) ----------------------
   En pruebas con imágenes pequeñas (p. ej. 794x678) el OCR perdía dígitos del
   número de documento (leía 104751026 en vez de 1047510261). Para evitarlo:
     1) se REESCALA la imagen (ancho mínimo OCR_ANCHO_MINIMO px, hasta
        OCR_ANCHO_MAXIMO) con interpolación de alta calidad,
     2) se pasa a escala de grises con realce de contraste,
     3) se le indica a Tesseract un DPI fijo (OCR_DPI) para que no tenga que
        estimarlo (con imágenes pequeñas estima mal y pierde precisión),
     4) si el resultado trae pocos dígitos (OCR_DIGITOS_MINIMOS) se repite el
        OCR sobre la versión BINARIZADA (umbral de Otsu) y se queda con el
        mejor de los dos resultados. */
export const OCR_ANCHO_MINIMO = 2200;
export const OCR_ANCHO_MAXIMO = 4400;
export const OCR_DPI = '300';
export const OCR_DIGITOS_MINIMOS = 8;
export const OCR_PRESERVAR_ESPACIOS = '1';
// Factor de realce de contraste aplicado en escala de grises (1 = sin cambio)
export const OCR_CONTRASTE = 1.35;
// Factor de realce de NITIDEZ (unsharp 3x3: centro 1+4*k, vecinos -k).
// Validado con una imagen real (794x678): sin nitidez el OCR leía
// "104751026" (perdía el último dígito del documento); con nitidez leyó
// "1047510261" completo. k=1 => kernel [0 -1 0 / -1 5 -1 / 0 -1 0].
export const OCR_NITIDEZ = 1;
// Tope de caracteres del texto que viaja en "query". El número de documento
// SIEMPRE queda al inicio, aunque se recorte el final del texto.
export const MAX_CARACTERES_QUERY = 20000;
// Idiomas del OCR: español + inglés
const TESSERACT_IDIOMAS = 'spa+eng';
// OEM.LSTM_ONLY (=1), el mismo modo que usa Tesseract.recognize por defecto
const TESSERACT_OEM_LSTM_ONLY = 1;
// Rutas explícitas de tesseract.js (versiones fijas en jsDelivr). "langPath"
// NO se pasa a propósito: ver SUPUESTO 5 de la cabecera del archivo.
const TESSERACT_WORKER_PATH = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js';
const TESSERACT_CORE_PATH = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1';
// Worker de pdf.js que utiliza pdf-parse dentro del navegador
const PDF_PARSE_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdf-parse@2.4.5/dist/pdf-parse/web/pdf.worker.mjs';

/**
 * Accede a una global cargada por <script> en widget.html ("PdfParse",
 * "Tesseract"). globalThis cubre el navegador (window) y también los mocks
 * que se inyectan en las pruebas de Node.
 */
const obtenerGlobal = (nombre) => {
    if (typeof globalThis !== 'undefined' && globalThis[nombre]) return globalThis[nombre];
    if (typeof window !== 'undefined' && window[nombre]) return window[nombre];
    return null;
};

/**
 * Muestra/actualiza el loader del paso actual (ZDK reemplaza el mensaje).
 * Se oculta antes de mostrar para no apilar overlays si ZDK creara varios.
 */
const mostrarLoader = (mensaje) => {
    ZDK.Client.hideLoader();
    ZDK.Client.showLoader({
        type: 'page',
        template: 'vertical-bar',
        message: mensaje
    });
};

/** ¿El archivo seleccionado es un PDF? (por MIME o por extensión) */
const esArchivoPdf = (file) => {
    const nombre = String((file && file.name) || '').toLowerCase();
    const tipo = String((file && file.type) || '').toLowerCase();
    return tipo === 'application/pdf' || /\.pdf$/.test(nombre);
};

/** Cuenta caracteres alfanuméricos (incluye tildes/ñ), sin espacios ni signos. */
const contarCaracteresAlfanumericos = (texto) => {
    const fuente = String(texto === null || texto === undefined ? '' : texto);
    const coincidencias = fuente.match(/[0-9a-zA-ZáéíóúñüÁÉÍÓÚÑÜ]/g);
    return coincidencias ? coincidencias.length : 0;
};

/** Texto con espacios/saltos de línea colapsados (para decidir si hay contenido). */
const colapsarEspacios = (texto) => String(texto === null || texto === undefined ? '' : texto)
    .replace(/\s+/g, ' ')
    .trim();

// pdf-parse necesita apuntar al worker de pdf.js; se hace una sola vez.
let workerPdfParseConfigurado = false;
const asegurarWorkerPdfParse = () => {
    if (workerPdfParseConfigurado) return;
    const lib = obtenerGlobal('PdfParse');
    if (lib && lib.PDFParse && typeof lib.PDFParse.setWorker === 'function') {
        lib.PDFParse.setWorker(PDF_PARSE_WORKER_URL);
        workerPdfParseConfigurado = true;
        console.log('[ZET][PDF] Worker de pdf.js apuntado a:', PDF_PARSE_WORKER_URL);
    }
};

/** Crea un parser de pdf-parse a partir del archivo seleccionado. */
const crearParserPdf = async (file) => {
    const lib = obtenerGlobal('PdfParse');
    if (!lib || typeof lib.PDFParse !== 'function') {
        throw new Error('pdf-parse no está disponible (no se cargó el script del CDN en widget.html).');
    }
    asegurarWorkerPdfParse();
    const buffer = await file.arrayBuffer();
    // LoadParameters acepta { data: Uint8Array }; cada parser recibe su propio
    // buffer porque pdf.js puede transferir la propiedad del arreglo.
    return new lib.PDFParse({ data: new Uint8Array(buffer) });
};

/**
 * PASO 2a) Texto de un PDF digital con pdf-parse.
 * pageJoiner:'' para que NO inyecte los marcadores "-- page 1 of 3 --".
 */
const extraerTextoPdf = async (file) => {
    const parser = await crearParserPdf(file);
    try {
        const resultado = await parser.getText({ pageJoiner: '' });
        return resultado && typeof resultado.text === 'string' ? resultado.text : '';
    } finally {
        try {
            await parser.destroy();
        } catch (err) {
            console.warn('[ZET][PDF] No se pudo liberar el parser:', err);
        }
    }
};

/**
 * PASO 2b) Rasteriza las primeras MAX_PAGINAS_OCR páginas del PDF a dataURL
 * (pdf-parse.getScreenshot) para pasarlas al OCR.
 */
const rasterizarPaginasPdf = async (file) => {
    const parser = await crearParserPdf(file);
    try {
        const resultado = await parser.getScreenshot({
            first: MAX_PAGINAS_OCR,
            desiredWidth: ANCHO_PAGINA_OCR,
            imageDataUrl: true,
            imageBuffer: false
        });
        const paginas = (resultado && Array.isArray(resultado.pages)) ? resultado.pages : [];
        return paginas
            .map(p => (p && typeof p.dataUrl === 'string') ? p.dataUrl : '')
            .filter(d => d !== '');
    } finally {
        try {
            await parser.destroy();
        } catch (err) {
            console.warn('[ZET][PDF] No se pudo liberar el parser de imágenes:', err);
        }
    }
};

/**
 * OCR con tesseract.js sobre UNA o varias imágenes (File o dataURL).
 * Se crea UN solo worker para todas las imágenes y se termina al finalizar.
 */
/** Cuenta dígitos en un texto (métrica para comparar resultados de OCR). */
const contarDigitos = (texto) => {
    const m = String(texto === null || texto === undefined ? '' : texto).match(/[0-9]/g);
    return m ? m.length : 0;
};

/* --- Identificación leída por OCR: candidato y calidad ---------------------
   Contar dígitos NO alcanza para imágenes: un reporte trae DANE (12), número
   de registro (AC/EK…), puntajes, percentiles y fechas, así que el pass 1 puede
   sumar 8+ dígitos aunque el número de IDENTIFICACIÓN esté mal leído. Por eso
   se localiza el candidato anclado a su etiqueta y se compara con el documento
   del CRM: si no coincide exactamente, se ejecuta el pass 2 (binarizado). */

const RE_ETIQUETA_IDENTIDAD = /identificaci[oó06a-z]{0,2}[oó06]n\s*[:.]?\s*/i;
const RE_PREFIJO_DOC = /^(?:C\.?\s?C\.?|T\.?\s?I\.?|C\.?\s?E\.?|R\.?\s?C\.?|P\.?\s?A\.?|PASAPORTE|CEDULA DE CIUDADANIA|CÉDULA DE CIUDADANÍA|TARJETA DE IDENTIDAD|DOCUMENTO)\s*[:.]?\s*/i;
// Secuencia candidata: dígitos + letras que Tesseract confunde con dígitos
const RE_SECUENCIA_DOC = /[0-9OoQIlSBZG][0-9OoQIlSBZG.,\s-]{4,}/;
// Líneas de otros números que NUNCA son la identificación
const RE_LINEA_DISTRACTOR = /registro|DANE|SNIES|puntaje|percentil|fecha/i;

/** Corrige confusiones OCR letra->dígito y deja solo dígitos. */
const normalizarCandidatoIdentidad = (valor) => String(valor === null || valor === undefined ? '' : valor)
    .replace(/[OoQ]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/S/g, '5')
    .replace(/B/g, '8')
    .replace(/Z/g, '2')
    .replace(/G/g, '6')
    .replace(/\D/g, '');

/** Devuelve los dígitos del candidato si tiene longitud de documento (6-11). */
const validarCandidatoIdentidad = (valor) => {
    const digitos = normalizarCandidatoIdentidad(valor);
    return (digitos.length >= 6 && digitos.length <= 11) ? digitos : '';
};

/** Primer documento válido dentro de un fragmento de texto. */
const buscarCandidatoEnFragmento = (fragmento) => {
    const resto = String(fragmento || '').replace(RE_PREFIJO_DOC, '').trim();
    const m = resto.match(RE_SECUENCIA_DOC);
    return m ? validarCandidatoIdentidad(m[0]) : '';
};

/**
 * Extrae el número de identificación ANCLADO a su etiqueta. Reconoce los
 * formatos de los adjuntos reales:
 *   1) «Identificación: CC 1047510261»          (valor en la misma línea)
 *   2) «Identificación:» + «T.I. 1011102846»    (valor en la línea siguiente)
 *   3) «NOMBRE DOCUMENTO DE IDENTIDAD» + «APELLIDOS NOMBRES 79970859»
 *   4) «CEDULA DE CIUDADANIA 53075949»          (certificado de asistencia)
 * Devuelve SOLO dígitos o '' si no encuentra un candidato fiable.
 */
export const extraerCandidatoIdentidad = (texto) => {
    const lineas = String(texto === null || texto === undefined ? '' : texto)
        .split(/\r?\n/).map(l => l.trim());

    // 1) Identificación con el valor en la misma línea
    for (const linea of lineas) {
        const m = linea.match(RE_ETIQUETA_IDENTIDAD);
        if (!m) continue;
        const candidato = buscarCandidatoEnFragmento(linea.slice(m.index + m[0].length));
        if (candidato) return candidato;
    }

    // 2) Etiqueta sola: el valor está en las 2 líneas siguientes
    for (let i = 0; i < lineas.length; i++) {
        if (!/^identificaci[oó06a-z]{0,2}[oó06]n\s*[:.]?$/i.test(lineas[i])) continue;
        for (let j = i + 1; j <= i + 2 && j < lineas.length; j++) {
            if (RE_LINEA_DISTRACTOR.test(lineas[j])) continue;
            const candidato = buscarCandidatoEnFragmento(lineas[j]);
            if (candidato) return candidato;
        }
    }

    // 3) Certificado de asistencia: «CEDULA DE CIUDADANIA 53075949»
    for (const linea of lineas) {
        const m = linea.match(/(?:CEDULA DE CIUDADANIA|CÉDULA DE CIUDADANÍA|TARJETA DE IDENTIDAD)\s+(.+)$/i);
        if (!m) continue;
        const candidato = buscarCandidatoEnFragmento(m[1]);
        if (candidato) return candidato;
    }

    // 4) Informe antiguo: encabezado «DOCUMENTO DE IDENTIDAD»; el número va al
    //    final de la línea del nombre.
    for (let i = 0; i < lineas.length; i++) {
        if (!/documento de identidad/i.test(lineas[i])) continue;
        for (let j = i + 1; j <= i + 3 && j < lineas.length; j++) {
            if (RE_LINEA_DISTRACTOR.test(lineas[j])) continue;
            const m = lineas[j].match(/([0-9][0-9.,\s-]{4,})\s*$/);
            if (!m) continue;
            const candidato = validarCandidatoIdentidad(m[1]);
            if (candidato) return candidato;
        }
    }

    return '';
};

/**
 * Calidad de un texto de OCR respecto al documento del CRM.
 *   nivel 3 -> el candidato de identificación coincide EXACTO con el CRM
 *   nivel 2 -> hay candidato y la longitud coincide (posible error de 1 dígito)
 *   nivel 1 -> hay candidato pero con otra longitud
 *   nivel 0 -> no se localizó la identificación
 * Sirve solo para ELEGIR entre variantes de OCR; la validez la decide el agente.
 */
const evaluarCalidadOcr = (texto, documentoCrm) => {
    const candidato = extraerCandidatoIdentidad(texto);
    let nivel = 0;
    if (candidato) {
        if (documentoCrm && candidato === documentoCrm) nivel = 3;
        else if (documentoCrm && candidato.length === documentoCrm.length) nivel = 2;
        else nivel = 1;
    }
    return {
        candidato,
        nivel,
        digitos: contarDigitos(texto),
        alfa: contarCaracteresAlfanumericos(texto)
    };
};

/** true si `a` es mejor que `b` (calidad de identificación y luego texto). */
const esMejorOcr = (a, b) => {
    if (a.nivel !== b.nivel) return a.nivel > b.nivel;
    if (a.digitos !== b.digitos) return a.digitos > b.digitos;
    return a.alfa > b.alfa;
};

/** Umbral de Otsu a partir de un histograma de 256 bins. */
const umbralOtsu = (histograma) => {
    const total = histograma.reduce((a, b) => a + b, 0);
    if (total === 0) return 128;
    let sumaTotal = 0;
    for (let i = 0; i < 256; i++) sumaTotal += i * histograma[i];
    let sumaFondo = 0, pesoFondo = 0, mejorVarianza = 0, umbral = 127;
    for (let i = 0; i < 256; i++) {
        pesoFondo += histograma[i];
        if (pesoFondo === 0) continue;
        const pesoFrente = total - pesoFondo;
        if (pesoFrente === 0) break;
        sumaFondo += i * histograma[i];
        const mediaFondo = sumaFondo / pesoFondo;
        const mediaFrente = (sumaTotal - sumaFondo) / pesoFrente;
        const varianza = pesoFondo * pesoFrente * (mediaFondo - mediaFrente) * (mediaFondo - mediaFrente);
        if (varianza > mejorVarianza) { mejorVarianza = varianza; umbral = i; }
    }
    return umbral;
};

/**
 * Prepara una imagen para OCR (mejora la precisión en dígitos):
 *   1) reescalado con interpolación de alta calidad (ancho mínimo
 *      OCR_ANCHO_MINIMO px, tope OCR_ANCHO_MAXIMO),
 *   2) escala de grises con realce de contraste.
 * Devuelve el <canvas> procesado o la FUENTE ORIGINAL si algo falla (así el
 * OCR sigue funcionando aunque falle el preprocesado o no haya DOM, p. ej.
 * las pruebas en Node).
 */
const preprocesarImagenParaOCR = async (fuente) => {
    if (typeof document === 'undefined' || !document.createElement) return fuente;
    let urlObjeto = null;
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('No se pudo cargar la imagen para el OCR.'));
            if (typeof Blob !== 'undefined' && fuente instanceof Blob) {
                urlObjeto = URL.createObjectURL(fuente);
                el.src = urlObjeto;
            } else {
                el.src = fuente; // dataURL (p. ej. página rasterizada de un PDF)
            }
        });
        if (!img || !img.width || !img.height) return fuente;

        const anchoObjetivo = Math.min(Math.max(img.width * 2, OCR_ANCHO_MINIMO), OCR_ANCHO_MAXIMO);
        const factor = anchoObjetivo / img.width;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * factor);
        canvas.height = Math.round(img.height * factor);
        const ctx = canvas.getContext('2d');
        if (!ctx) return fuente;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        // Escala de grises + realce de contraste lineal alrededor del 128
        const datos = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const d = datos.data;
        for (let i = 0; i < d.length; i += 4) {
            const gris = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            const valor = (gris - 128) * OCR_CONTRASTE + 128;
            const v = valor < 0 ? 0 : (valor > 255 ? 255 : valor);
            d[i] = d[i + 1] = d[i + 2] = v;
        }
        ctx.putImageData(datos, 0, 0);

        // Realce de nitidez: paso CLAVE para no perder dígitos en documentos
        // pequeños o con tipografía fina (validado con una imagen real donde
        // el OCR leía "104751026" en vez de "1047510261").
        realzarNitidezCanvas(canvas);

        console.log('[ZET][OCR] Imagen preprocesada:', img.width + 'x' + img.height,
            '->', canvas.width + 'x' + canvas.height);
        return canvas;
    } catch (err) {
        console.warn('[ZET][OCR] No se pudo preprocesar la imagen; se usa el original:', err);
        return fuente;
    } finally {
        if (urlObjeto) {
            try { URL.revokeObjectURL(urlObjeto); } catch (e) { /* noop */ }
        }
    }
};

/**
 * Realza la NITIDEZ del <canvas> con un kernel "unsharp" 3x3
 * [0 -1 0 / -1 (1+4k) -1 / 0 -1 0] con k = OCR_NITIDEZ (=1 -> centro 5).
 * Opera sobre escala de grises (los 3 canales son iguales tras la conversión
 * anterior). Validado contra una imagen real: es el paso que recupera el
 * último dígito del número de documento que el OCR perdía.
 * Devuelve el mismo <canvas>.
 */
const realzarNitidezCanvas = (canvas) => {
    if (!canvas || typeof canvas.getContext !== 'function') return canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;
    const { width: w, height: h } = canvas;
    if (w < 3 || h < 3) return canvas;
    const datos = ctx.getImageData(0, 0, w, h);
    const d = datos.data;
    const centro = 1 + 4 * OCR_NITIDEZ;
    const copia = new Uint8ClampedArray(d); // leer píxeles vecinos sin pisarlos
    const idx = (x, y) => (y * w + x) * 4;
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = idx(x, y);
            const c = copia[i];
            const v = centro * c
                - OCR_NITIDEZ * copia[idx(x - 1, y)]
                - OCR_NITIDEZ * copia[idx(x + 1, y)]
                - OCR_NITIDEZ * copia[idx(x, y - 1)]
                - OCR_NITIDEZ * copia[idx(x, y + 1)];
            const s = v < 0 ? 0 : (v > 255 ? 255 : v);
            d[i] = d[i + 1] = d[i + 2] = s; // bordes intactos (no se tocan)
        }
    }
    ctx.putImageData(datos, 0, 0);
    return canvas;
};

/** Binariza un <canvas> con el umbral de Otsu (devuelve el mismo canvas). */
const binarizarCanvas = (canvas) => {
    if (!canvas || typeof canvas.getContext !== 'function') return canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;
    const datos = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = datos.data;
    const histograma = new Array(256).fill(0);
    for (let i = 0; i < d.length; i += 4) {
        histograma[Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])]++;
    }
    const umbral = umbralOtsu(histograma);
    for (let i = 0; i < d.length; i += 4) {
        const gris = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const v = gris > umbral ? 255 : 0;
        d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(datos, 0, 0);
    return canvas;
};

/**
 * Crea y configura el worker de tesseract.js (operación COSTOSA: descarga el
 * core wasm y los datos de idioma). Por eso ocrConCalidad lo crea UNA sola vez
 * y lo comparte entre el pass 1 y el pass 2.
 * Parámetros de calidad: DPI fijo (evita que Tesseract lo estime mal en
 * imágenes pequeñas, causa típica de dígitos perdidos) y espacios preservados.
 */
const crearWorkerTesseract = async () => {
    const Tesseract = obtenerGlobal('Tesseract');
    if (!Tesseract || typeof Tesseract.createWorker !== 'function') {
        throw new Error('tesseract.js no está disponible (no se cargó el script del CDN en widget.html).');
    }
    const worker = await Tesseract.createWorker(TESSERACT_IDIOMAS, TESSERACT_OEM_LSTM_ONLY, {
        workerPath: TESSERACT_WORKER_PATH,
        corePath: TESSERACT_CORE_PATH,
        logger: (m) => {
            if (!m) return;
            const pct = typeof m.progress === 'number' ? Math.round(m.progress * 100) : 0;
            console.log('[ZET][OCR]', m.status, pct + '%');
        }
    });
    // Parámetros de calidad del OCR
    if (typeof worker.setParameters === 'function') {
        try {
            await worker.setParameters({
                user_defined_dpi: OCR_DPI,
                preserve_interword_spaces: OCR_PRESERVAR_ESPACIOS
            });
        } catch (err) {
            console.warn('[ZET][OCR] No se pudieron aplicar los parámetros (se usa la configuración por defecto):', err);
        }
    }
    return worker;
};

/** Termina el worker de OCR sin propagar errores (limpieza). */
const terminarWorkerTesseract = async (worker) => {
    if (worker && typeof worker.terminate === 'function') {
        try {
            await worker.terminate();
        } catch (err) {
            console.warn('[ZET][OCR] No se pudo terminar el worker:', err);
        }
    }
};

/**
 * OCR con tesseract.js sobre UNA o varias imágenes (File, dataURL o canvas).
 *
 * @param {Array<File|string|HTMLCanvasElement>} imagenes
 * @param {object|null} workerExistente  worker YA creado (se reutiliza y NO se
 *        termina aquí; lo termina quien lo creó). Si es null se crea uno y se
 *        termina al finalizar.
 */
const reconocerConTesseract = async (imagenes, workerExistente = null) => {
    const worker = workerExistente || await crearWorkerTesseract();
    try {
        const textos = [];
        for (const imagen of imagenes) {
            const res = await worker.recognize(imagen);
            const texto = (res && res.data && typeof res.data.text === 'string') ? res.data.text.trim() : '';
            if (texto !== '') textos.push(texto);
        }
        return textos.join('\n\n').trim();
    } finally {
        if (!workerExistente) await terminarWorkerTesseract(worker);
    }
};

/**
 * OCR "de calidad" contra la pérdida de dígitos:
 *   Pass 1 -> preprocesa cada imagen (reescalado + grises + contraste + nitidez)
 *             y OCR.
 *   Pass 2 -> se repite sobre la versión BINARIZADA (umbral de Otsu) cuando:
 *             a) NO se localizó el número de identificación (o no coincide con
 *                el documento del CRM), o
 *             b) no hay documento del CRM y el pass 1 trae pocos dígitos
 *                (menos de OCR_DIGITOS_MINIMOS).
 *             Se queda con el MEJOR texto: primero por calidad de la
 *             identificación (nivel 3 = coincide exacto con el CRM), luego por
 *             cantidad de dígitos y de caracteres alfanuméricos.
 *
 * IMPORTANTE: ambos passes comparten el MISMO worker (crear uno nuevo cuesta
 * varios segundos porque descarga el core wasm y los datos de idioma).
 *
 * @param {Array<File|string|HTMLCanvasElement>} fuentes imágenes a reconocer
 * @returns {Promise<string>} texto consolidado
 */
const ocrConCalidad = async (fuentes) => {
    const lista = Array.isArray(fuentes) ? fuentes : [fuentes];
    const preprocesadas = [];
    for (const fuente of lista) {
        preprocesadas.push(await preprocesarImagenParaOCR(fuente));
    }

    // Documento del CRM: se usa SOLO para elegir la mejor variante de OCR.
    // Se ignora si no tiene una longitud plausible (6-11 dígitos).
    const documentoCrmCrudo = normalizarCandidatoIdentidad(getGlobalDoc());
    const documentoCrm = (documentoCrmCrudo.length >= 6 && documentoCrmCrudo.length <= 11)
        ? documentoCrmCrudo : '';

    const worker = await crearWorkerTesseract();
    try {
        const primero = await reconocerConTesseract(preprocesadas, worker);
        const calidadPrimero = evaluarCalidadOcr(primero, documentoCrm);
        console.log('[ZET][OCR] Pass 1 (reescalado+contraste+nitidez) | caracteres:', primero.length,
            '| dígitos:', calidadPrimero.digitos,
            '| candidato:', calidadPrimero.candidato || '(no localizado)',
            '| nivel:', calidadPrimero.nivel);

        // Coincidencia exacta con el CRM: no hace falta reintentar
        if (calidadPrimero.nivel === 3) return primero;

        // Sin documento del CRM: se mantiene la heurística anterior
        if (!documentoCrm && calidadPrimero.digitos >= OCR_DIGITOS_MINIMOS) return primero;

        if (documentoCrm) {
            console.warn('[ZET][OCR] La identificación del pass 1 no coincide con el CRM; se reintenta sobre la versión BINARIZADA.');
        } else {
            console.warn('[ZET][OCR] Pocos dígitos en el pass 1; se reintenta sobre la versión BINARIZADA.');
        }
        const binarizadas = preprocesadas.map(p => binarizarCanvas(p));
        const segundo = await reconocerConTesseract(binarizadas, worker);
        const calidadSegundo = evaluarCalidadOcr(segundo, documentoCrm);
        console.log('[ZET][OCR] Pass 2 (binarizado) | caracteres:', segundo.length,
            '| dígitos:', calidadSegundo.digitos,
            '| candidato:', calidadSegundo.candidato || '(no localizado)',
            '| nivel:', calidadSegundo.nivel);

        if (esMejorOcr(calidadSegundo, calidadPrimero)) {
            console.log('[ZET][OCR] Se conserva el resultado del pass 2 (binarizado).');
            return segundo;
        }
        console.log('[ZET][OCR] Se conserva el resultado del pass 1 (realce).');
        return primero;
    } finally {
        await terminarWorkerTesseract(worker);
    }
};

/**
 * PASO 1) Extrae el TEXTO del adjunto cargado.
 *
 *   - No es PDF (imagen) -> OCR con preprocesado (ocrConCalidad: reescalado
 *     + escala de grises + contraste, y reintento binarizado si faltan
 *     dígitos).
 *   - Es PDF -> intento con pdf-parse; si el texto tiene al menos
 *     MIN_CARACTERES_PDF_DIGITAL caracteres alfanuméricos es PDF digital;
 *     si no (PDF escaneado), se rasterizan MAX_PAGINAS_OCR páginas y cada
 *     imagen pasa por OCR.
 *   - Si pdf-parse falla se intenta OCR como respaldo; si todo falla se
 *     lanza un error con mensaje claro (quien llama deja la validación en
 *     'unknown' y el botón queda bloqueado).
 *
 * Mensajes del loader por paso: "Extrayendo texto del documento..." y
 * "Aplicando OCR..." (el paso siguiente, "Validando documento con el
 * agente...", lo muestra triggerValidationAgent).
 *
 * @param {File} file archivo seleccionado en inputGroupFile1 o inputGroupFile7
 * @returns {Promise<{texto: string, metodo: 'pdf-digital'|'ocr'}>}
 */
export const extraerTextoDocumento = async (file) => {
    if (!file) {
        throw new Error('No se recibió el archivo para extraer el texto.');
    }
    console.log('[ZET][Extracción] Archivo:', file.name, '| tipo:', file.type);

    try {
        // --- Imagen (jpg/png/...): OCR con preprocesado ---------------------
        if (!esArchivoPdf(file)) {
            mostrarLoader('Aplicando OCR...');
            const texto = await ocrConCalidad([file]);
            const alfa = contarCaracteresAlfanumericos(texto);
            if (alfa < MIN_CARACTERES_OCR) {
                throw new Error('El OCR no detectó texto suficiente en la imagen (' + alfa +
                    ' caracteres). Cargue una imagen más nítida o el PDF original.');
            }
            console.log('[ZET][Extracción] OCR de imagen OK. caracteres:', texto.length);
            return { texto: texto, metodo: 'ocr' };
        }

        // --- PDF: primero se intenta la capa de texto con pdf-parse --------
        mostrarLoader('Extrayendo texto del documento...');
        let textoDigital = '';
        try {
            textoDigital = await extraerTextoPdf(file);
        } catch (err) {
            console.warn('[ZET][Extracción] pdf-parse falló, se intentará OCR:', err);
        }

        if (contarCaracteresAlfanumericos(colapsarEspacios(textoDigital)) >= MIN_CARACTERES_PDF_DIGITAL) {
            console.log('[ZET][Extracción] PDF digital. caracteres alfanuméricos:', contarCaracteresAlfanumericos(textoDigital));
            return { texto: textoDigital, metodo: 'pdf-digital' };
        }

        // --- PDF escaneado (o sin capa de texto): rasterizar + OCR ---------
        console.log('[ZET][Extracción] PDF sin capa de texto útil; OCR sobre las primeras', MAX_PAGINAS_OCR, 'página(s).');
        mostrarLoader('Aplicando OCR...');
        let textoOcr = '';
        let errorOcr = null;
        try {
            const paginas = await rasterizarPaginasPdf(file);
            console.log('[ZET][Extracción] Páginas rasterizadas para OCR:', paginas.length);
            if (paginas.length > 0) {
                textoOcr = await ocrConCalidad(paginas);
            }
        } catch (err) {
            errorOcr = err;
            console.warn('[ZET][Extracción] OCR del PDF falló:', err);
        }

        if (textoOcr !== '' && contarCaracteresAlfanumericos(textoOcr) >= MIN_CARACTERES_OCR) {
            console.log('[ZET][Extracción] OCR del PDF OK. caracteres:', textoOcr.length);
            return { texto: textoOcr, metodo: 'ocr' };
        }
        if (textoOcr !== '') {
            console.warn('[ZET][Extracción] El OCR del PDF devolvió muy poco texto (' +
                contarCaracteresAlfanumericos(textoOcr) + ' caracteres alfanuméricos); no se usa.');
        }
        // Último recurso: el texto corto que sí devolvió pdf-parse
        if (String(textoDigital || '').trim() !== '') {
            console.warn('[ZET][Extracción] OCR sin resultado; se usa el texto corto de pdf-parse.');
            return { texto: textoDigital, metodo: 'pdf-digital' };
        }
        if (errorOcr) {
            throw new Error('No fue posible extraer el texto del documento (pdf-parse y OCR fallaron): ' +
                (errorOcr && errorOcr.message ? errorOcr.message : errorOcr));
        }
        throw new Error('No se pudo extraer texto del documento: el PDF no tiene capa de texto y el OCR no devolvió texto suficiente.');
    } finally {
        ZDK.Client.hideLoader();
    }
};

/* ===========================================================================
   PASO 1b) VALIDACIONES DETERMINISTAS DEL NÚMERO DE REGISTRO Y LA FECHA
   ---------------------------------------------------------------------------
   Reglas del instructivo "Validaciones pruebas saber" (ICFES). Se aplican en
   el widget, sin depender del LLM, porque son reglas de NEGOCIO verificables:

   Saber 11 (número de registro = código de la prueba):
     - Longitud 12 a 20, empieza por AC o VG (o "CONVENIO + código").
     - Long >= 14: los dígitos 3 a 6 son el año de presentación (> 1960).
     - Long == 12: si el dígito 3 es 1 o 2, los dígitos 4-5 son los 2 últimos
       dígitos de un año < 1996; si no, los dígitos 3-4 son los 2 últimos
       dígitos de un año >= 1996.
     - El año del código debe coincidir con el año de la FECHA DE APLICACIÓN.
     - Fecha aplicable solo a pregrado (posgrado usa Saber Pro en este widget).
   Saber Pro (número de registro = código de la prueba):
     - Empieza por EK seguido de números, longitud 14 a 20, o GRADOPOSTUMO.
     - Fecha de aplicación posterior al 14/10/2009.
     - "Anterior a la fecha de grado": el CRM no tiene ese dato todavía, así
       que se omite (ver opciones.fechaGrado en validarFechaSaberPro).

   La comparación del número de registro es ESTRICTA (sin tolerancia OCR):
   ahora solo se aceptan PDF, que tienen capa de texto.
   =========================================================================== */

export const TIPO_PRUEBA_SABER11 = 'saber11';
export const TIPO_PRUEBA_SABERPRO = 'saberpro';

// Mínimo de la fecha de aplicación de Saber Pro (instructivo ICFES).
const FECHA_MINIMA_SABER_PRO = '2009-10-14';
// Rango plausible de un año dentro del código (evita años absurdos por OCR).
const ANIO_MINIMO = 1900;
const ANIO_MAXIMO = 2200;

/* Mensajes de la EXCEPCIÓN del acta de grados (postgrado con fecha de
   graduación anterior al 14/10/2009). */
export const MSG_ACTA_REQUERIDA = 'Porque la fecha de graduación es anterior al 14/10/2009 no se exige número de registro de Saber Pro: adjunte el ACTA DE GRADOS en "Pruebas saberpro".';
const MSG_ACTA_NO_RECONOCIDA = 'El adjunto no corresponde a un acta de grados. Para una fecha de graduación anterior al 14/10/2009 adjunte el ACTA DE GRADOS (donde figure el número de documento y la fecha de graduación).';
const MSG_ACTA_DOC_NO_LEIDO = 'No se pudo leer el número de documento del acta de grados. Verifique que el PDF sea legible o use "Reintentar validación".';
const MSG_ACTA_FECHA_NO_LEIDA = 'No se pudo leer la fecha de graduación del acta de grados. Verifique que el PDF sea legible o use "Reintentar validación".';
const MSG_ACTA_NO_LEIDA = 'No se pudo leer el acta de grados (el PDF parece un escaneo ilegible). Cargue un PDF más nítido o use "Reintentar validación".';

/** Nombre legible de cada tipo de prueba (para mensajes de error). */
const nombrePrueba = (tipo) => (tipo === TIPO_PRUEBA_SABERPRO ? 'Saber Pro' : 'Saber 11');

/**
 * Tipo de prueba que CORRESPONDE al tipo de programa:
 *   pregrado / tecnico -> Saber 11 (AC…/VG… o CONVENIO + código)
 *   postgrado          -> Saber Pro (EK… o gradopostumo)
 * Devuelve '' si el tipo de programa no se reconoce (no se puede exigir nada).
 *
 * Es la fuente de verdad de la validación: NO se deduce del campo de archivo
 * donde el usuario cargó el PDF, porque un usuario puede cargar el certificado
 * equivocado (p. ej. un EK de Saber Pro en una oportunidad de pregrado).
 */
export const tipoPruebaPorPrograma = (tipoPrograma) => {
    const p = normalizarTexto(tipoPrograma);
    if (p === 'postgrado' || p === 'posgrado') return TIPO_PRUEBA_SABERPRO;
    if (p === 'pregrado' || p === 'tecnico') return TIPO_PRUEBA_SABER11;
    return '';
};

/**
 * Tipo de prueba que sugiere el PREFIJO del código de registro:
 *   AC / VG / CONVENIO -> Saber 11
 *   EK / GRADOPOSTUMO  -> Saber Pro
 * Devuelve '' si el código está vacío o no se reconoce.
 */
export const tipoPruebaPorCodigo = (codigo) => {
    const c = normalizarNumeroRegistro(codigo);
    if (!c) return '';
    if (/^(AC|VG)/.test(c) || c.startsWith('CONVENIO')) return TIPO_PRUEBA_SABER11;
    if (/^EK/.test(c) || c === 'GRADOPOSTUMO') return TIPO_PRUEBA_SABERPRO;
    return '';
};

/**
 * Normaliza un número de registro: mayúsculas, sin acentos, sin espacios ni
 * separadores (puntos, guiones). Solo letras A-Z y dígitos.
 * Ej.: "ac 2018-2166.9035" -> "AC201821669035".
 */
export const normalizarNumeroRegistro = (valor) => String(valor === null || valor === undefined ? '' : valor)
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9]/g, '');

/**
 * Extrae el NÚMERO DE REGISTRO (código ICFES) del texto del adjunto.
 *
 * Orden de búsqueda:
 *   1) Valor pegado a la etiqueta "Número de registro" (formatos 2020+).
 *   2) Cualquier código AC/VG/EK de 12 a 20 caracteres (certificados Saber Pro
 *      e informes antiguos, donde la etiqueta está en una cabecera de tabla).
 *   3) GRADOPOSTUMO.
 *   4) "CONVENIO + código" (examen internacional reconocido).
 *
 * Nunca devuelve la identificación (solo dígitos) ni DANE/SNIES (no empiezan
 * por AC/VG/EK), por eso no hacen falta listas de distractores.
 *
 * @param {string} texto
 * @returns {string} código normalizado o '' si no se encontró
 */
export const extraerNumeroRegistro = (texto) => {
    const t = String(texto === null || texto === undefined ? '' : texto);
    const conEtiqueta = t.match(/N[UÚ]MERO\s+DE\s+REGISTRO[^A-Z0-9]{0,40}((?:AC|VG|EK)[0-9]{10,18}|GRADOPOSTUMO)/i);
    if (conEtiqueta) return normalizarNumeroRegistro(conEtiqueta[1]);

    const codigo = t.match(/(?:AC|VG|EK)[0-9]{10,18}/i);
    if (codigo) return normalizarNumeroRegistro(codigo[0]);

    if (/GRADOPOSTUMO/i.test(t)) return 'GRADOPOSTUMO';

    const convenio = t.match(/CONVENIO\s*[:.+\-]?\s*([A-Z0-9][A-Z0-9.\-]*)/i);
    if (convenio) return normalizarNumeroRegistro('CONVENIO' + convenio[1]);

    return '';
};

/**
 * Extrae la FECHA DE APLICACIÓN / PRESENTACIÓN de la prueba del texto del
 * adjunto (Saber 11 o Saber Pro). Devuelve la fecha en ISO `AAAA-MM-DD` o ''
 * si no se pudo leer.
 *
 * Formatos soportados (los que aparecen en los certificados/reports ICFES):
 *   - "Aplicación del examen:" + fecha en la línea siguiente (DD/MM/AAAA)
 *   - "Fecha de aplicación del examen: 27 DE AUGUST DE 2017"
 *   - "Fecha de Examen: Septiembre 13 de 2009"
 *   - "Fecha de aplicación:\t29 de noviembre de 2020"
 *   - "FECHA DE PRESENTACIÓN DEL EXAMEN ..." + "05/12/2020 ..." (certificado)
 *   - informe antiguo: "AC9721345065 23 de Agosto de 1997 29 de Octubre de 2026"
 *
 * Es tolerante a mayúsculas/minúsculas y a meses en español o inglés. Si hay
 * varias fechas en la misma línea, toma la primera (la de presentación viene
 * antes que la de expedición/impresión).
 */
const MESES_FECHA = {
    enero: 1, ene: 1, january: 1, jan: 1,
    febrero: 2, feb: 2, february: 2,
    marzo: 3, mar: 3, march: 3,
    abril: 4, abr: 4, april: 4, apr: 4,
    mayo: 5, may: 5,
    junio: 6, jun: 6, june: 6,
    julio: 7, jul: 7, july: 7,
    agosto: 8, ago: 8, aug: 8, august: 8,
    septiembre: 9, sep: 9, set: 9, september: 9, sept: 9,
    octubre: 10, oct: 10, october: 10,
    noviembre: 11, nov: 11, november: 11,
    diciembre: 12, dic: 12, dec: 12, december: 12
};

const normalizarMesFecha = (nombre) => {
    const k = String(nombre || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    return MESES_FECHA[k] || 0;
};

const isoDePartes = (dia, mes, anio) => {
    const d = Number(dia), m = Number(mes), a = Number(anio);
    if (!d || !m || !a) return '';
    if (d < 1 || d > 31 || m < 1 || m > 12) return '';
    let anioFinal = a;
    if (a < 100) anioFinal = a >= 96 ? 1900 + a : 2000 + a;
    if (anioFinal < 1900 || anioFinal > 2200) return '';
    return anioFinal + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
};

const extraerPrimeraFecha = (texto) => {
    const t = String(texto || '');
    // 1) DD/MM/AAAA o DD-MM-AAAA (formato colombiano)
    let m = t.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
    if (m) {
        const iso = isoDePartes(m[1], m[2], m[3]);
        if (iso) return iso;
    }
    // 2) "DD de MES de AAAA" (español) o "DD MES AAAA"
    m = t.match(/(\d{1,2})\s+(?:de\s+)?([a-záéíóúñ]+)\s+(?:de\s+)?(\d{4})/i);
    if (m && normalizarMesFecha(m[2])) {
        const iso = isoDePartes(m[1], normalizarMesFecha(m[2]), m[3]);
        if (iso) return iso;
    }
    // 3) "MES DD de AAAA" / "MES DD, AAAA" / "MES DD AAAA" (inglés u otros)
    m = t.match(/([a-záéíóúñ]+)\s+(\d{1,2})(?:\s+de)?[\s,]+(\d{4})/i);
    if (m && normalizarMesFecha(m[1])) {
        const iso = isoDePartes(m[2], normalizarMesFecha(m[1]), m[3]);
        if (iso) return iso;
    }
    // 4) "DD MES AAAA" todo en mayúsculas (ej. "27 DE AUGUST DE 2017")
    m = t.match(/(\d{1,2})\s+([A-ZÁÉÍÓÚÑ]+)\s+(\d{4})/);
    if (m && normalizarMesFecha(m[2])) {
        const iso = isoDePartes(m[1], normalizarMesFecha(m[2]), m[3]);
        if (iso) return iso;
    }
    return '';
};

export const extraerFechaAplicacion = (texto) => {
    const t = String(texto === null || texto === undefined ? '' : texto);
    if (!t.trim()) return '';
    const lineas = t.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

    const esEtiquetaAplicacion = (l) =>
        /aplicaci[oó]n\s+del\s+examen/i.test(l) ||
        /fecha\s+de\s+presentaci[oó]n/i.test(l) ||
        /fecha\s+de\s+aplicaci[oó]n/i.test(l) ||
        /fecha\s+de\s+examen/i.test(l) ||
        /fecha\s+del\s+examen/i.test(l);

    const esLineaIgnorable = (l) =>
        /acta\s+de\s+grado/i.test(l) ||
        /publicaci[oó]n\s+de\s+resultados/i.test(l) ||
        /impresi[oó]n\s+del\s+certificado/i.test(l) ||
        /fecha\s+de\s+expedici[oó]n/i.test(l);

    // 1) Etiqueta de aplicación: fecha en la misma línea o en las 2 siguientes
    for (let i = 0; i < lineas.length; i++) {
        if (esEtiquetaAplicacion(lineas[i]) && !esLineaIgnorable(lineas[i])) {
            let f = extraerPrimeraFecha(lineas[i]);
            if (f) return f;
            for (let j = i + 1; j < Math.min(i + 3, lineas.length); j++) {
                if (esLineaIgnorable(lineas[j])) continue;
                f = extraerPrimeraFecha(lineas[j]);
                if (f) return f;
            }
        }
    }
    // 2) Líneas que contienen un código de registro (informe antiguo): la
    //    fecha de presentación viene justo después del código.
    for (const l of lineas) {
        if (esLineaIgnorable(l)) continue;
        if (/[A-Z]{2}\d{10,}/.test(l)) {
            const f = extraerPrimeraFecha(l);
            if (f) return f;
        }
    }
    // 3) Respaldo: primera fecha de cualquier línea no ignorable
    for (const l of lineas) {
        if (esLineaIgnorable(l)) continue;
        const f = extraerPrimeraFecha(l);
        if (f) return f;
    }
    return '';
};

/* --- EXCEPCIÓN: ACTA DE GRADOS (postgrado con graduación anterior a 2009) ---
   Regla de negocio: si el programa es POSTGRADO y la fecha de graduación es
   anterior al 14/10/2009, el estudiante no pudo presentar Saber Pro (la prueba
   se aplicó por primera vez ese año). En ese caso NO se exige número de
   registro: se adjunta el ACTA DE GRADOS y de ella se validan, de forma
   determinista, el NÚMERO DE DOCUMENTO (contra el del CRM) y la FECHA DE
   GRADUACIÓN (contra la fecha diligenciada).

   No se toca NINGUNA validación de Saber 11: la excepción solo entra cuando el
   tipo de programa es postgrado y la fecha diligenciada es anterior al mínimo
   de Saber Pro. */

/** ¿El texto corresponde a un acta de grados (no a un certificado ICFES)? */
export const esActaGrado = (texto) => {
    const t = String(texto === null || texto === undefined ? '' : texto);
    return /acta\s+(?:individual\s+)?de\s+grado/i.test(t) ||
        /acta\s+de\s+graduaci[oó]n/i.test(t);
};

// Documento del acta: «Cédula de Ciudadanía No. 1.003.805.237»,
// «C.C. No 1121949974», «identificada con cédula de ciudadanía No 1085915035».
const RE_DOCUMENTO_ACTA = /\b(?:c[ée]dula\s+de\s+ciudadan[ií]a|tarjeta\s+de\s+identidad|c\.?\s?c\.?|t\.?\s?i\.?)\s*(?:no\.?|n[uú]mero|n[°º]|#)?\s*[:.]?\s*([0-9][0-9.,\s-]{4,20})/i;

// Fecha del acto de graduación: «a los 13 días del mes de Abril del año Dos mil
// veintiséis 2026», «a los veintiocho (28) días del mes de Agosto de 2013».
const RE_FECHA_GRADO_ACTA = /(\d{1,2})\s*(?:d[ií]as?)?\s*(?:del?\s+mes\s+de\s+|de\s+)([a-záéíóúñ]+)[^0-9]{0,45}?(\d{4})/i;
// Frase del acto de graduación, con «días del mes de» OBLIGATORIO (evita tomar
// la fecha de una resolución del encabezado: «Resolución … del 26 de octubre
// de 1976»).
const RE_FECHA_ACTO_GRADO = /(\d{1,2})\s*d[ií]as?\s+del?\s+mes\s+de\s+([a-záéíóúñ]+)[^0-9]{0,45}?(\d{4})/i;

/** Fecha de un fragmento de acta (día primero) o, si no, una fecha estándar. */
const fechaGradoEnLinea = (fragmento, soloDiaPrimero) => {
    // «(28)» -> «28»: el día suele venir en letras y su número entre paréntesis.
    const normalizada = String(fragmento || '').replace(/\s*\(\s*(\d{1,2})\s*\)/g, ' $1 ');
    const m = normalizada.match(soloDiaPrimero ? RE_FECHA_ACTO_GRADO : RE_FECHA_GRADO_ACTA);
    if (m && normalizarMesFecha(m[2])) {
        const iso = isoDePartes(m[1], normalizarMesFecha(m[2]), m[3]);
        if (iso) return iso;
    }
    return soloDiaPrimero ? '' : extraerPrimeraFecha(normalizada);
};

/**
 * FECHA DE GRADUACIÓN del acta, en ISO `AAAA-MM-DD` ('' si no se puede leer).
 * Prioridad: la etiqueta explícita «Fecha de grado:», luego la frase del acto de
 * graduación («a los 13 días del mes de abril de 2024») y, por último, la
 * primera fecha estándar del documento.
 *
 * El texto se aplana (los saltos de línea de PDF/OCR parten la frase en varias
 * líneas: «veintiuno (21)\ndías del mes de noviembre del año dos\nmil quince
 * (2015)»).
 */
export const extraerFechaGrado = (texto) => {
    const t = String(texto === null || texto === undefined ? '' : texto);
    if (!t.trim()) return '';
    const plano = t.replace(/\s*\r?\n\s*/g, ' ');

    // 1) Etiqueta explícita «Fecha de Grado: Septiembre 07 de 2013»
    const etiqueta = plano.match(/fecha\s+de\s+grado/i);
    if (etiqueta) {
        const desde = etiqueta.index + etiqueta[0].length;
        const f = fechaGradoEnLinea(plano.slice(desde, desde + 120), false);
        if (f) return f;
    }
    // 2) Frase del acto de graduación (día + «días del mes de» + mes + año)
    const fFrase = fechaGradoEnLinea(plano, true);
    if (fFrase) return fFrase;    // 3) Respaldo: primera fecha estándar legible
    return extraerFechaAplicacion(t);
};

/**
 * Datos del acta de grados que se validan: número de DOCUMENTO del estudiante y
 * FECHA DE GRADUACIÓN. Ambos deterministas (sin LLM).
 * @returns {{documento: string, fechaGrado: string}} '' cuando no se pudo leer.
 */
export const extraerDatosActaGrado = (texto) => {
    const t = String(texto === null || texto === undefined ? '' : texto);
    let documento = '';
    const m = t.match(RE_DOCUMENTO_ACTA);
    if (m) documento = validarCandidatoIdentidad(m[1]);
    if (!documento) documento = extraerCandidatoIdentidad(t);
    return { documento: documento, fechaGrado: extraerFechaGrado(t) };
};

/**
 * Año de presentación codificado en un código Saber 11 (AC/VG), según las
 * reglas del instructivo. Devuelve null si el código no permite determinarlo
 * (longitud 13, "CONVENIO ...", etc.).
 */
export const anioCodigoSaber11 = (codigo) => {
    const c = normalizarNumeroRegistro(codigo);
    if (!/^(AC|VG)[0-9]{10,18}$/.test(c)) return null;

    if (c.length >= 14) {
        const anio = Number(c.slice(2, 6));
        return (anio > ANIO_MINIMO && anio <= ANIO_MAXIMO) ? anio : null;
    }
    if (c.length === 12) {
        const digito3 = c[2];
        if (digito3 === '1' || digito3 === '2') {
            // Dígitos 4-5: 2 últimos dígitos de un año < 1996 -> 19xx
            return 1900 + Number(c.slice(3, 5));
        }
        // Dígitos 3-4: 2 últimos dígitos de un año >= 1996
        const yy = Number(c.slice(2, 4));
        return yy >= 96 ? 1900 + yy : 2000 + yy;
    }
    return null;
};

/** Valida la estructura del código Saber 11. */
export const validarRegistroSaber11 = (codigo) => {
    const errores = [];
    const c = normalizarNumeroRegistro(codigo);

    if (!c) {
        return { ok: false, errores: ['Ingrese el número de registro de la prueba Saber 11.'] };
    }
    // Caso especial del instructivo: examen internacional reconocido. No se
    // puede verificar el reconocimiento desde el widget, solo la forma.
    if (c.startsWith('CONVENIO')) {
        return { ok: true, errores: [] };
    }
    if (!/^(AC|VG)/.test(c)) {
        errores.push('El código Saber 11 debe empezar por AC o VG (o ser "CONVENIO + código").');
    }
    if (c.length < 12 || c.length > 20) {
        errores.push('El código Saber 11 debe tener entre 12 y 20 caracteres.');
    } else if (c.length >= 14) {
        const anio = Number(c.slice(2, 6));
        if (!(anio > 1960 && anio <= ANIO_MAXIMO)) {
            errores.push('En un código de 14 o más caracteres, los dígitos 3 a 6 deben ser un año mayor a 1960.');
        }
    } else if (c.length === 12) {
        const digito3 = c[2];
        if (digito3 === '1' || digito3 === '2') {
            const anio = 1900 + Number(c.slice(3, 5));
            if (!(anio < 1996)) {
                errores.push('Con 12 caracteres y dígito 3 igual a ' + digito3 +
                    ', los dígitos 4 y 5 deben ser los 2 últimos dígitos de un año menor a 1996.');
            }
        } else {
            const yy = Number(c.slice(2, 4));
            const anio = yy >= 96 ? 1900 + yy : 2000 + yy;
            if (!(anio >= 1996)) {
                errores.push('Con 12 caracteres y dígito 3 distinto de 1 o 2, los dígitos 3 y 4 deben ser los 2 últimos dígitos de un año mayor o igual a 1996.');
            }
        }
    }
    return { ok: errores.length === 0, errores: errores };
};

/** Valida la estructura del código Saber Pro. */
export const validarRegistroSaberPro = (codigo) => {
    const errores = [];
    const c = normalizarNumeroRegistro(codigo);

    if (!c) {
        return { ok: false, errores: ['Ingrese el número de registro de la prueba Saber Pro.'] };
    }
    if (c === 'GRADOPOSTUMO') return { ok: true, errores: [] };

    if (!/^EK[0-9]+$/.test(c)) {
        errores.push('El código Saber Pro debe empezar por EK seguido de números, o ser "gradopostumo".');
    } else if (c.length < 14 || c.length > 20) {
        errores.push('El código Saber Pro debe tener entre 14 y 20 caracteres.');
    }
    return { ok: errores.length === 0, errores: errores };
};

/** Parsea una fecha ISO 'AAAA-MM-DD' del input type="date". null si no es válida. */
export const parsearFechaISO = (valor) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(valor === null || valor === undefined ? '' : valor).trim());
    if (!m) return null;
    const anio = Number(m[1]);
    const mes = Number(m[2]);
    const dia = Number(m[3]);
    const fecha = new Date(Date.UTC(anio, mes - 1, dia));
    if (fecha.getUTCFullYear() !== anio || fecha.getUTCMonth() !== mes - 1 || fecha.getUTCDate() !== dia) {
        return null;
    }
    return { anio: anio, mes: mes, dia: dia, iso: m[1] + '-' + m[2] + '-' + m[3] };
};

/**
 * Valida la FECHA DE APLICACIÓN contra el código Saber 11.
 *
 * Regla implementada sin periodo de reporte: el AÑO de la fecha debe coincidir
 * con el año codificado en el código de la prueba (es la parte de la regla que
 * se puede verificar con los datos que hoy tenemos).
 *
 * @param {string} fechaISO  valor del campo "Fecha de aplicación prueba"
 * @param {string} codigo    número de registro (preferiblemente el del adjunto)
 * @param {{periodoReporte?: string, esArticulacion?: boolean}} [opciones]
 *        periodoReporte (ej. "2026-1"): si se envía, además se exige que la
 *        fecha sea anterior al inicio del periodo (1 de enero o 1 de julio).
 */
export const validarFechaSaber11 = (fechaISO, codigo, opciones = {}) => {
    const errores = [];
    const fecha = parsearFechaISO(fechaISO);
    if (!fecha) {
        return { ok: false, errores: ['Ingrese una fecha de aplicación de la prueba válida (AAAA-MM-DD).'] };
    }

    const codigoNorm = normalizarNumeroRegistro(codigo);
    if (/^(AC|VG)[0-9]{10,18}$/.test(codigoNorm)) {
        if (codigoNorm.length >= 14) {
            const anioCodigo = Number(codigoNorm.slice(2, 6));
            if (anioCodigo !== fecha.anio) {
                errores.push('El año de la fecha de aplicación (' + fecha.anio +
                    ') no coincide con los dígitos 3 a 6 del código (' + anioCodigo + ').');
            }
        } else if (codigoNorm.length === 12) {
            const digito3 = codigoNorm[2];
            if (digito3 === '1' || digito3 === '2') {
                // Formato para años ANTERIORES a 1996: dígitos 4 y 5 = YY de 19YY.
                if (fecha.anio >= 1996) {
                    errores.push('El código tiene 12 caracteres y el dígito 3 es ' + digito3 +
                        ': ese formato exige un año de presentación menor a 1996, pero la fecha indica ' +
                        fecha.anio + '.');
                } else {
                    const yy = Number(codigoNorm.slice(3, 5));
                    if ((1900 + yy) !== fecha.anio) {
                        errores.push('Los dígitos 4 y 5 del código (' + codigoNorm.slice(3, 5) +
                            ') no corresponden al año de la fecha (' + fecha.anio + ').');
                    }
                }
            } else {
                // Formato para años 1996 o posteriores: dígitos 3 y 4 = YY.
                if (fecha.anio < 1996) {
                    errores.push('El código tiene 12 caracteres y el dígito 3 es ' + digito3 +
                        ': ese formato exige un año de presentación mayor o igual a 1996, pero la fecha indica ' +
                        fecha.anio + '.');
                } else {
                    const yy = Number(codigoNorm.slice(2, 4));
                    const anioCodigo = yy >= 96 ? 1900 + yy : 2000 + yy;
                    if (anioCodigo !== fecha.anio) {
                        errores.push('Los dígitos 3 y 4 del código (' + codigoNorm.slice(2, 4) +
                            ') no corresponden al año de la fecha (' + fecha.anio + ').');
                    }
                }
            }
        }
    }

    const periodo = String(opciones && opciones.periodoReporte || '').trim();
    if (periodo !== '') {
        const m = periodo.match(/^(\d{4})\s*[-/ ]?\s*([12])/);
        if (m) {
            const anioReporte = Number(m[1]);
            const semestre = Number(m[2]);
            const inicio = semestre === 1 ? anioReporte + '-01-01' : anioReporte + '-07-01';
            // Excepción de articulación (programas técnicos): se permite que la
            // fecha esté dentro del mismo periodo de reporte.
            const esArticulacion = !!(opciones && opciones.esArticulacion);
            if (!esArticulacion && fecha.iso >= inicio) {
                errores.push('La fecha de aplicación debe ser anterior al inicio del periodo de reporte (' +
                    inicio + ').');
            }
        }
    }
    return { ok: errores.length === 0, errores: errores };
};

/**
 * Valida la FECHA DE APLICACIÓN de Saber Pro: posterior al 14/10/2009 y, si se
 * conoce, anterior a la fecha de grado.
 */
export const validarFechaSaberPro = (fechaISO, opciones = {}) => {
    const errores = [];
    const fecha = parsearFechaISO(fechaISO);
    if (!fecha) {
        return { ok: false, errores: ['Ingrese una fecha de aplicación de la prueba válida (AAAA-MM-DD).'] };
    }
    if (fecha.iso <= FECHA_MINIMA_SABER_PRO) {
        errores.push('La fecha de aplicación de Saber Pro debe ser posterior al 14/10/2009.');
    }
    const fechaGrado = parsearFechaISO(opciones && opciones.fechaGrado);
    if (fechaGrado && fecha.iso >= fechaGrado.iso) {
        errores.push('La fecha de aplicación de Saber Pro debe ser anterior a la fecha de grado.');
    }
    return { ok: errores.length === 0, errores: errores };
};

/**
 * ¿Aplica la EXCEPCIÓN del acta de grados? Solo postgrado con fecha
 * diligenciada ANTERIOR al 14/10/2009 (fecha de graduación previa a la primera
 * aplicación de Saber Pro). En cualquier otro caso se sigue el flujo normal.
 *
 * @param {string} tipoPrograma 'pregrado' | 'postgrado' | 'tecnico'
 * @param {string} fechaAplicacion fecha diligenciada (AAAA-MM-DD)
 */
export const aplicaExcepcionActaGrado = (tipoPrograma, fechaAplicacion) => {
    if (tipoPruebaPorPrograma(tipoPrograma) !== TIPO_PRUEBA_SABERPRO) return false;
    const fecha = parsearFechaISO(fechaAplicacion);
    return !!fecha && fecha.iso < FECHA_MINIMA_SABER_PRO;
};

/**
 * Validación determinista del ACTA DE GRADOS (excepción de postgrado anterior
 * al 14/10/2009). Reemplaza por completo la validación del número de registro:
 *   - el adjunto debe ser un acta de grados;
 *   - el NÚMERO DE DOCUMENTO del acta debe coincidir con el del CRM;
 *   - la FECHA DE GRADUACIÓN del acta debe coincidir con la diligenciada.
 * Si no se puede leer el documento o la fecha -> 'unknown' (reintento).
 *
 * @param {object} datos mismos datos de validarDatosPrueba
 * @param {string} texto texto extraído del adjunto
 * @param {string[]} erroresPrevios errores ya detectados (programa ↔ campo)
 * @returns {{status:'ok'|'invalid'|'unknown', message:string,
 *            registro:string, errores:string[]}}
 */
const validarActaGrado = (datos, texto, erroresPrevios = []) => {
    const errores = erroresPrevios.slice();

    // 1) Debe ser un acta de grados (no un certificado ICFES). Si además no se
    //    puede leer ni documento ni fecha, es un fallo de OCR -> reintento.
    const acta = extraerDatosActaGrado(texto);
    if (!esActaGrado(texto)) {
        if (!acta.documento && !acta.fechaGrado) {
            errores.push(MSG_ACTA_NO_LEIDA);
            return { status: 'unknown', message: errores.join(' '), registro: '', errores: errores };
        }
        errores.push(MSG_ACTA_NO_RECONOCIDA);
        return { status: 'invalid', message: errores.join(' '), registro: '', errores: errores };
    }

    const crmDigitos = normalizarCandidatoIdentidad(
        (datos.documentoCrm !== undefined && datos.documentoCrm !== null && datos.documentoCrm !== '')
            ? datos.documentoCrm
            : getGlobalDoc()
    );
    const crmVerificable = crmDigitos.length >= 6 && crmDigitos.length <= 11;

    // 2) Sin documento legible no se puede confirmar nada -> reintento.
    if (!acta.documento) {
        errores.push(MSG_ACTA_DOC_NO_LEIDO);
        return { status: 'unknown', message: errores.join(' '), registro: '', errores: errores };
    }
    // 3) Documento del acta vs documento del CRM (comparación estricta).
    if (crmVerificable && acta.documento !== crmDigitos) {
        errores.push('El número de documento del acta de grados (' + acta.documento +
            ') no coincide con el registrado en la oportunidad (' + crmDigitos + '). Verifique el archivo.');
    }

    // 4) Fecha de graduación del acta vs fecha diligenciada.
    const fechaDiligenciada = parsearFechaISO(datos.fechaAplicacion);
    if (!acta.fechaGrado) {
        errores.push(MSG_ACTA_FECHA_NO_LEIDA);
        return { status: 'unknown', message: errores.join(' '), registro: '', errores: errores };
    }
    if (fechaDiligenciada && acta.fechaGrado !== fechaDiligenciada.iso) {
        const fmt = (iso) => {
            const p = parsearFechaISO(iso);
            return p ? (p.dia + '/' + String(p.mes).padStart(2, '0') + '/' + p.anio) : iso;
        };
        errores.push('La fecha de graduación del acta (' + fmt(acta.fechaGrado) +
            ') no coincide con la diligenciada (' + fmt(fechaDiligenciada.iso) + ').');
    }

    const unicos = Array.from(new Set(errores));
    console.log('[ZET][ActaGrado] documento:', acta.documento || '(no leído)',
        '| documento CRM:', crmDigitos || '(vacío)',
        '| fecha de graduación:', acta.fechaGrado || '(no leída)',
        '| diligenciada:', datos.fechaAplicacion || '(vacía)',
        '| errores:', unicos.length);
    return {
        status: unicos.length === 0 ? 'ok' : 'invalid',
        message: unicos.join(' '),
        registro: '',
        errores: unicos
    };
};

/**
 * Validación COMPLETA (determinista) del adjunto de pruebas Saber:
 *   0) el TIPO DE PRUEBA lo exige el TIPO DE PROGRAMA (pregrado -> Saber 11,
 *      postgrado -> Saber Pro). Un código o certificado del otro tipo se
 *      rechaza aunque coincida con el diligenciado y con el documento;
 *   0b) EXCEPCIÓN: postgrado con fecha de graduación anterior al 14/10/2009 ->
 *      no se exige número de registro; se valida el ACTA DE GRADOS
 *      (documento contra el CRM y fecha de graduación contra la diligenciada);
 *   1) extrae el número de registro del texto del PDF;
 *   2) lo compara con el valor diligenciado por el usuario;
 *   3) valida la estructura del código;
 *   4) valida la fecha de aplicación contra el código.
 *
 * @param {{tipoPrueba?: string, tipoPrograma?: string, numeroRegistro?: string,
 *          fechaAplicacion?: string, textoDocumento?: string,
 *          periodoReporte?: string, fechaGrado?: string}} datos
 *        tipoPrograma ('pregrado' | 'postgrado' | 'tecnico') es obligatorio
 *        para poder exigir el formato correcto. tipoPrueba indica el campo de
 *        archivo usado (saber11/saberpro) y solo sirve para detectar que el
 *        PDF se cargó en el campo equivocado.
 * @returns {{status: 'ok'|'invalid'|'unknown', message: string,
 *            registro: string, errores: string[]}}
 */
export const validarDatosPrueba = (datos = {}) => {
    const tipoPrograma = normalizarTexto(datos.tipoPrograma);
    // Tipo de prueba EXIGIDO por el programa: es la fuente de verdad de toda la
    // validación. Nunca se deduce del campo de archivo donde el usuario cargó el
    // PDF, porque podría cargar el certificado del otro tipo de prueba.
    const tipoEsperado = tipoPruebaPorPrograma(tipoPrograma);
    const tipoDelAdjunto = normalizarTexto(datos.tipoPrueba) === TIPO_PRUEBA_SABERPRO
        ? TIPO_PRUEBA_SABERPRO : TIPO_PRUEBA_SABER11;
    const tipo = tipoEsperado || tipoDelAdjunto;
    const esSaberPro = tipo === TIPO_PRUEBA_SABERPRO;
    const diligenciado = normalizarNumeroRegistro(datos.numeroRegistro);
    const texto = typeof datos.textoDocumento === 'string' ? datos.textoDocumento : '';
    const registroAdjunto = extraerNumeroRegistro(texto);
    const errores = [];

    // 0) Coherencia programa ↔ campo del adjunto: pregrado usa Saber 11 y
    //    postgrado usa Saber Pro. Un PDF cargado en el campo de la otra prueba
    //    se rechaza siempre.
    if (tipoEsperado && tipoDelAdjunto !== tipoEsperado) {
        errores.push('El programa es de ' +
            (esSaberPro ? 'postgrado y corresponde a la prueba Saber Pro' : 'pregrado y corresponde a la prueba Saber 11') +
            ', pero el adjunto se cargó en el campo de ' + nombrePrueba(tipoDelAdjunto) + '.');
    }

    // EXCEPCIÓN del acta de grados: postgrado con fecha de graduación anterior
    // al 14/10/2009. Se omite por completo el número de registro (estructura,
    // comparación y fecha) y se valida el acta de grados.
    if (aplicaExcepcionActaGrado(tipoPrograma, datos.fechaAplicacion)) {
        console.log('[ZET][Pruebas] Excepción ACTA DE GRADOS (postgrado con fecha anterior al ' +
            FECHA_MINIMA_SABER_PRO + '): no se exige número de registro.');
        return validarActaGrado(datos, texto, errores);
    }

    // 1) Estructura del valor diligenciado. Si el usuario escribió un código del
    //    OTRO tipo de prueba (p. ej. un EK en una oportunidad de pregrado), se
    //    informa explícitamente en lugar del error genérico de estructura.
    const tipoCodigoDiligenciado = tipoPruebaPorCodigo(diligenciado);
    const diligenciadoDeOtroTipo = !!(tipoEsperado && tipoCodigoDiligenciado &&
        tipoCodigoDiligenciado !== tipoEsperado);
    if (diligenciadoDeOtroTipo) {
        errores.push('El número de registro diligenciado (' + diligenciado + ') es un código de ' +
            nombrePrueba(tipoCodigoDiligenciado) + ', pero el programa es de ' +
            (esSaberPro ? 'postgrado' : 'pregrado') + ' y exige un código de ' +
            nombrePrueba(tipoEsperado) + ' (' +
            (esSaberPro ? 'EK… o gradopostumo' : 'AC…, VG… o CONVENIO + código') + ').');
    } else {
        const estructuraDiligenciado = esSaberPro
            ? validarRegistroSaberPro(diligenciado)
            : validarRegistroSaber11(diligenciado);
        errores.push(...estructuraDiligenciado.errores);
    }

    // 2) Sin número de registro legible en el PDF no se puede confirmar nada
    if (!registroAdjunto) {
        const unicos = Array.from(new Set(errores));
        return {
            status: 'unknown',
            message: 'No se pudo leer el número de registro de la prueba en el adjunto. Verifique que el PDF sea el documento correcto e intente de nuevo.',
            registro: '',
            errores: unicos
        };
    }

    // 3) El número del adjunto debe coincidir EXACTAMENTE con el diligenciado
    if (diligenciado && registroAdjunto !== diligenciado) {
        errores.push('El número de registro del adjunto (' + registroAdjunto +
            ') no coincide con el diligenciado (' + diligenciado + ').');
    }

    // 4) Estructura del código LEÍDO del adjunto. Si el certificado es del otro
    //    tipo de prueba, el error lo dice explícitamente.
    const tipoCodigoAdjunto = tipoPruebaPorCodigo(registroAdjunto);
    if (tipoEsperado && tipoCodigoAdjunto && tipoCodigoAdjunto !== tipoEsperado) {
        errores.push('El adjunto corresponde a ' + nombrePrueba(tipoCodigoAdjunto) +
            ' (' + registroAdjunto + '), pero el programa es de ' +
            (esSaberPro ? 'postgrado' : 'pregrado') + ' y exige ' +
            nombrePrueba(tipoEsperado) + ': adjunte el certificado correcto.');
    } else {
        const estructuraAdjunto = esSaberPro
            ? validarRegistroSaberPro(registroAdjunto)
            : validarRegistroSaber11(registroAdjunto);
        for (const error of estructuraAdjunto.errores) {
            if (!errores.includes(error)) errores.push('En el adjunto: ' + error);
        }
    }

    // 5) Fecha de aplicación vs código
    const opcionesFecha = {
        periodoReporte: datos.periodoReporte,
        esArticulacion: tipoPrograma === 'tecnico'
    };
    const validacionFecha = esSaberPro
        ? validarFechaSaberPro(datos.fechaAplicacion, { fechaGrado: datos.fechaGrado })
        : validarFechaSaber11(datos.fechaAplicacion, registroAdjunto, opcionesFecha);
    errores.push(...validacionFecha.errores);

    // 5c) La fecha de presentación/aplicación leída del adjunto debe coincidir
    //     con la fecha diligenciada por el usuario. Comparación determinista:
    //     el PDF es la fuente de verdad de la fecha real de la prueba.
    const fechaAdjunto = extraerFechaAplicacion(texto);
    if (fechaAdjunto && parsearFechaISO(datos.fechaAplicacion) &&
        fechaAdjunto !== datos.fechaAplicacion) {
        const fmtFecha = (iso) => {
            const p = parsearFechaISO(iso);
            return p ? (p.dia + '/' + String(p.mes).padStart(2, '0') + '/' + p.anio) : iso;
        };
        errores.push('La fecha de aplicación del adjunto (' + fmtFecha(fechaAdjunto) +
            ') no coincide con la diligenciada (' + fmtFecha(datos.fechaAplicacion) + ').');
    }

    // 5b) Si el usuario diligenció un código distinto al del adjunto, también se
    // valida ESE código contra la fecha: así se alerta, por ejemplo, de un código
    // de 12 caracteres con dígito 3 = 1 o 2 cuando la fecha es de 1996 o posterior
    // (ese formato solo aplica a años anteriores a 1996).
    if (!esSaberPro && !diligenciadoDeOtroTipo && diligenciado && diligenciado !== registroAdjunto &&
        parsearFechaISO(datos.fechaAplicacion)) {
        const validacionFechaDiligenciado = validarFechaSaber11(
            datos.fechaAplicacion, diligenciado, opcionesFecha);
        for (const error of validacionFechaDiligenciado.errores) {
            const conContexto = 'En el número de registro diligenciado: ' + error;
            if (!errores.includes(conContexto)) errores.push(conContexto);
        }
    }

    const unicos = Array.from(new Set(errores));
    console.log('[ZET][Pruebas] Programa:', tipoPrograma || '(no indicado)',
        '| prueba exigida:', tipoEsperado || '(según el campo)',
        '| registro del adjunto:', registroAdjunto || '(no encontrado)',
        '| diligenciado:', diligenciado || '(vacío)', '| errores:', unicos.length);
    return {
        status: unicos.length === 0 ? 'ok' : 'invalid',
        message: unicos.join(' '),
        registro: registroAdjunto,
        errores: unicos
    };
};


/**
 * Id de sesión del agente (header X-ZIAAGENTS-AGENT-SESSION-ID).
 * REGLA: es el ID DE LA OPORTUNIDAD (deal id), igual que en el ejemplo
 * adjunto (donde se usaba el id del registro/ticket). Solo si por algún
 * motivo no hubiera deal id disponible se genera un id alternativo.
 */
const obtenerIdSesionAgente = (dealId) => {
    if (dealId !== undefined && dealId !== null && String(dealId).trim() !== '') {
        return String(dealId).trim();
    }
    const idOportunidad = getContactInfo().entityId;
    if (idOportunidad !== undefined && idOportunidad !== null && String(idOportunidad).trim() !== '') {
        return String(idOportunidad).trim();
    }
    // Último recurso (no debería ocurrir): id generado en el cliente
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return 'sesion-' + Date.now() + '-' + Math.random().toString(16).slice(2);
};

/**
 * Arma el contenido de la llave "query" del body del agente.
 *
 * ─── ÚNICO PUNTO DE AJUSTE del texto que recibe el agente ───
 * Formato actual (requisito previo: el agente necesita el número de documento
 * del estudiante para compararlo con el contenido del adjunto):
 *
 *     Número de documento del estudiante: <doc>
 *
 *     Texto del documento adjunto:
 *     <textoExtraido>
 *
 * Si se prefiriera enviar SOLO el texto del adjunto, se cambia aquí.
 *
 * @param {string} textoExtraido  texto devuelto por extraerTextoDocumento()
 * @param {string|number} numeroDocumento  número de documento del estudiante
 * @returns {string} contenido de "query"
 */
export const construirQuery = (textoExtraido, numeroDocumento, contexto = {}) => {
    const doc = (numeroDocumento === undefined || numeroDocumento === null) ? '' : String(numeroDocumento).trim();
    let texto = (textoExtraido === undefined || textoExtraido === null) ? '' : String(textoExtraido).trim();
    if (texto.length > MAX_CARACTERES_QUERY) {
        console.warn('[ZET][Agente] Texto del adjunto demasiado largo (' + texto.length +
            ' caracteres); se recorta a ' + MAX_CARACTERES_QUERY + '.');
        texto = texto.slice(0, MAX_CARACTERES_QUERY) + '\n[...texto truncado...]';
    }
    const ctx = contexto || {};
    const dato = (v) => (v === undefined || v === null) ? '' : String(v).trim();
    // Cabecera con el contexto del formulario. Si no se pasa contexto, el query
    // conserva EXACTAMENTE el formato anterior (compatibilidad con las pruebas).
    const lineas = ['Número de documento del estudiante: ' + doc];
    if (dato(ctx.tipoPrograma)) lineas.push('Tipo de programa: ' + dato(ctx.tipoPrograma));
    if (dato(ctx.tipoPrueba)) lineas.push('Tipo de prueba: ' + dato(ctx.tipoPrueba));
    if (dato(ctx.numeroRegistro)) lineas.push('Número de registro diligenciado: ' + dato(ctx.numeroRegistro));
    if (dato(ctx.fechaAplicacion)) lineas.push('Fecha de aplicación de la prueba: ' + dato(ctx.fechaAplicacion));
    // Excepción del acta de grados: se le dice al agente qué documento esperar
    // para que no lo rechace por no ser un certificado ICFES.
    if (aplicaExcepcionActaGrado(ctx.tipoPrograma, ctx.fechaAplicacion)) {
        lineas.push('Documento esperado: ACTA DE GRADOS (graduación anterior al 14/10/2009; no aplica número de registro de Saber Pro).');
    }
    return lineas.join('\n') + '\n\nTexto del documento adjunto:\n' + texto;
};

/**
 * PASO B) Dispara la validación con el agente de Zia Agents.
 *
 * La llamada replica el ejemplo y la documentación de la "API de agente"
 * (POST .../agents/<agent-id>/trigger):
 *   headers : X-ZIAAGENTS-ORG, X-ZIAAGENTS-AGENT-SESSION-ID (= id de la
 *             oportunidad) y Content-Type: application/json. El header
 *             Authorization: Zoho-oauthtoken <access-token> lo agrega ZRC
 *             desde la conexión ZIAAGENTS_CONNECTION.
 *   body    : { query, systemArgs:{}, reasoning:false }   -> SIN "attachments"
 *             (el contenido del adjunto viaja dentro de "query" como texto).
 *
 * @param {string} textoExtraido  texto devuelto por extraerTextoDocumento()
 * @param {object} [options]  { doc, programa, dealId, tipoPrograma, tipoPrueba,
 *                             numeroRegistro, fechaAplicacion }
 * @returns {Promise<{response: object, sessionId: string}>}
 */
export const triggerValidationAgent = async (textoExtraido, options = {}) => {
    // X-ZIAAGENTS-AGENT-SESSION-ID = id de la oportunidad
    const sessionId = obtenerIdSesionAgente(options.dealId);
    const doc = (options.doc !== undefined && options.doc !== null && options.doc !== '') ? options.doc : getGlobalDoc();
    const programa = options.programa || getGlobalPrograma();

    const body = {
        // Texto armado por construirQuery(): número de documento + contexto del
        // formulario (programa, registro, fecha) + texto del adjunto
        query: construirQuery(textoExtraido, doc, {
            tipoPrograma: options.tipoPrograma,
            tipoPrueba: options.tipoPrueba,
            numeroRegistro: options.numeroRegistro,
            fechaAplicacion: options.fechaAplicacion
        }),
        systemArgs: {},
        reasoning: false
        // Sin "attachments": el adjunto NO se sube a ZFS en este flujo
    };

    console.log('[ZET][Agente] Disparando validación. oportunidad:', sessionId, '| programa:', programa,
        '| caracteres del query:', body.query.length);

    ZDK.Client.showLoader({
        type: 'page',
        template: 'vertical-bar',
        message: 'Validando documento con el agente...'
    });
    try {
        const response = await zrc.request({
            method: 'POST',
            path: ZIAAGENTS_TRIGGER_URL,
            headers: {
                // Igual que el ejemplo y la documentación de la API de agente
                'X-ZIAAGENTS-ORG': ZIAAGENTS_ORG_ID,
                // ID de la OPORTUNIDAD (deal id) usada como id de sesión
                'X-ZIAAGENTS-AGENT-SESSION-ID': sessionId,
                'Content-Type': 'application/json'
                // Authorization: "Zoho-oauthtoken <access-token>" lo inyecta ZRC
                // desde la conexión ZIAAGENTS_CONNECTION (ver constante).
            },
            body: body,
            connection: ZIAAGENTS_CONNECTION
        });
        verificarRespuestaZrc(response, 'Zia Agents');
        return { response: response, sessionId: sessionId };
    } finally {
        ZDK.Client.hideLoader();
    }
};

/** Extrae el texto de la respuesta del agente sin importar el formato exacto. */
const extraerTextoRespuestaAgente = (raw) => {
    if (raw === null || raw === undefined) return '';
    if (typeof raw === 'string') return raw.trim();
    if (typeof raw !== 'object') return '';

    // Rutas típicas, de mayor a menor prioridad (zrc envuelve el body HTTP en .data)
    const rutas = [
        ['data', 'data', 'response'],   // { data: { data: { response } } }
        ['data', 'response'],           // { data: { response } }  (formato documentado)
        ['response'],                   // { response }
        ['data', 'data', 'message'],
        ['data', 'message'],
        ['data', 'data'],               // el valor directo podría ser el texto
        ['data'],
        ['message']                     // mensaje a nivel de envelope (último recurso)
    ];
    for (const ruta of rutas) {
        let valor = raw;
        for (const paso of ruta) {
            valor = (valor && typeof valor === 'object') ? valor[paso] : undefined;
            if (valor === undefined || valor === null) break;
        }
        if (typeof valor === 'string' && valor.trim() !== '') return valor.trim();
    }

    // Último recurso: concatenar los textos encontrados (profundidad máxima 4)
    const cola = [{ nodo: raw, prof: 0 }];
    const textos = [];
    while (cola.length) {
        const actual = cola.shift();
        if (!actual.nodo || typeof actual.nodo !== 'object') continue;
        for (const valor of Object.values(actual.nodo)) {
            if (typeof valor === 'string' && valor.trim() !== '') textos.push(valor.trim());
            else if (valor && typeof valor === 'object' && actual.prof < 4) cola.push({ nodo: valor, prof: actual.prof + 1 });
        }
    }
    return textos.join(' ').trim();
};

/* Flags estructurados: { valid:false }, { success:false }, { status:"INVALID" }, etc.
   Se recorre el objeto y "invalid" siempre tiene prioridad sobre "valid". */
const ESTADOS_INVALIDOS = ['invalid', 'failed', 'failure', 'rejected', 'reject', 'mismatch', 'not_valid', 'notvalid', 'unsuccessful'];
const ESTADOS_VALIDOS = ['valid', 'success', 'successful', 'approved', 'approve', 'passed', 'matched', 'match', 'ok'];

const detectarFlagEstructurado = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    // Se recorre el body HTTP (raw.data) y, si no lo hay, la respuesta completa
    const inicial = (raw.data && typeof raw.data === 'object') ? raw.data : raw;
    const cola = [{ nodo: inicial, prof: 0 }];
    let hallazgo = null;
    while (cola.length) {
        const actual = cola.shift();
        if (!actual.nodo || typeof actual.nodo !== 'object') continue;
        for (const clave of Object.keys(actual.nodo)) {
            const valor = actual.nodo[clave];
            const k = normalizarTexto(clave);
            if (typeof valor === 'boolean') {
                if (['valid', 'is_valid', 'isvalid', 'success', 'matched', 'match', 'approved'].includes(k)) {
                    if (valor === false) return 'invalid';
                    if (hallazgo === null) hallazgo = 'valid';
                }
            } else if (typeof valor === 'string' && ['status', 'result', 'state', 'verdict'].includes(k)) {
                const v = normalizarTexto(valor).trim();
                if (ESTADOS_INVALIDOS.includes(v)) return 'invalid';
                if (hallazgo === null && ESTADOS_VALIDOS.includes(v)) hallazgo = 'valid';
            } else if (valor && typeof valor === 'object' && actual.prof < 4) {
                cola.push({ nodo: valor, prof: actual.prof + 1 });
            }
        }
    }
    return hallazgo;
};

const recortarTexto = (texto, max) => (texto.length > max ? texto.slice(0, max) + '...' : texto);

/* ===========================================================================
   RESPUESTA JSON DEL AGENTE (fuente PRINCIPAL de la decisión)
   ---------------------------------------------------------------------------
   El agente de Zia Agents responde SIEMPRE con este JSON (posiblemente
   envuelto en ```json ... ``` o con texto antes/después del objeto):

     {
       "estado_definitivo": "válido|no válido",
       "documento_estudiante": "número_extraído",
       "tipo_documento": "Saber 11|Saber Pro|No reconocido",
       "coincidencia_identidad": true|false,
       "numero_registro_adjunto": "código_extraído o NO_ENCONTRADO",
       "numero_registro_diligenciado": "código del formulario o vacío",
       "coincidencia_registro": true|false,
       "validacion_codigo": "ok|invalida|no_evaluada",
       "validacion_fecha": "ok|invalida|no_evaluada",
       "errores": ["reglas incumplidas"],
       "justificacion": "Explicación concisa (máximo 2 líneas) de los hallazgos."
     }

   REPARTO DE RESPONSABILIDADES (importante):
     - El AGENTE decide solo lo que requiere leer el documento: identidad
       (documento_estudiante / coincidencia_identidad), tipo_documento y, con
       él, la correspondencia programa ↔ prueba.
     - El NÚMERO DE REGISTRO y la FECHA los decide SIEMPRE validarDatosPrueba()
       (PASO 1b), de forma determinista. El agente solo los REPORTA
       (numero_registro_adjunto, validacion_codigo, validacion_fecha, errores):
       no puede bloquear por ellos. Motivo real: el LLM afirmó «dígito 3 = 1»
       sobre un código cuyo tercer carácter era 9 y rechazó un documento
       correcto.

   REGLAS DE DECISIÓN (orden de PRECEDENCIA, implementadas en
   evaluarRespuestaJson()):
     0. documento_estudiante === "NO_ENCONTRADO" -> 'unknown' (fallo de lectura,
        permite reintentar; NO es un rechazo).
     0a. EXCEPCIÓN ACTA DE GRADOS (postgrado + fecha de graduación anterior al
        14/10/2009, ver aplicaExcepcionActaGrado()): no hay número de registro,
        así que solo se evalúa la IDENTIDAD determinista; el documento del acta
        y la fecha de graduación los valida validarDatosPrueba().
     1. IDENTIDAD por comparación determinista de dígitos (agente + extracción
        local contra el CRM): número distinto -> NO VÁLIDO con mensaje
        determinista. Si el agente dice `coincidencia_identidad: false` pero el
        texto contiene el número del CRM, se ignora el booleano; si no hay
        número legible que confirme nada -> 'unknown'.
     2. tipo_documento === "No reconocido" -> NO VÁLIDO.
     2b. tipo_documento del otro tipo de prueba que el programa -> NO VÁLIDO
        (pregrado/técnico exigen Saber 11; postgrado, Saber Pro).
     3. estado_definitivo "no válido" con identidad y tipo de documento
        confirmados -> se DELEGA en las reglas deterministas de registro/fecha
        (devuelve 'valid'; si esas reglas fallan, el widget bloquea igual).
     4. estado_definitivo "válido" + coincidencia_identidad === true -> VÁLIDO
        (la coincidencia TRUE es REQUISITO para que sea válido).
     5. estado "válido" sin coincidencia confirmada, o estado no reconocido
        -> 'unknown' (bloquea; NUNCA se asume válido).

   La "justificacion" es lo que se muestra al usuario en #mensaje-error
   cuando la validación NO permite enviar (status 'invalid' o 'unknown'); si
   viniera vacía se usa un texto genérico de respaldo. Los mensajes de las
   reglas deterministas (identidad, tipo de documento, programa ↔ prueba)
   SIEMPRE sustituyen a la justificación del LLM.

   Si el JSON viene mal formado, no trae "estado_definitivo" o la respuesta no
   es JSON, evaluarRespuestaJson() devuelve null y evaluateAgentResponse()
   continúa con el FLUJO DE RESPALDO de siempre (flags estructurados +
   PALABRAS_CLAVE_* + PATRON_NEGACION -> 'unknown' si nada interpreta).
   =========================================================================== */

// Valores del JSON comparados con normalizarTexto() (minúsculas y sin acentos)
const ESTADO_DEF_JSON_VALIDO = normalizarTexto('válido');        // -> "valido"
const ESTADO_DEF_JSON_NO_VALIDO = normalizarTexto('no válido');  // -> "no valido"
const TIPO_DOC_NO_RECONOCIDO = normalizarTexto('No reconocido'); // -> "no reconocido"
// Textos genéricos cuando el agente NO envía "justificacion" (o el JSON no viene)
const MSG_JSON_INVALIDA_GENERICA = 'El agente de validación indicó que el documento adjunto NO es válido para el número de documento del estudiante.';
const MSG_JSON_DESCONOCIDA_GENERICA = 'No se pudo determinar la validez del documento. Vuelva a seleccionar el archivo para reintentar.';
// El agente no logró LEER la identificación (típico de una imagen borrosa):
// no es prueba de invalidez, así que se trata como 'unknown' (permite reintentar).
const MSG_JSON_SIN_IDENTIFICACION = 'No se pudo leer el número de documento del adjunto. Cargue una imagen más nítida o use "Reintentar validación".';
// El agente no reconoció el documento como certificado ICFES.
const MSG_JSON_TIPO_DOC_NO_RECONOCIDO = 'El documento adjunto no corresponde a un certificado ICFES (Saber 11 o Saber Pro). Verifique el archivo.';
// Tope de caracteres de la justificación que se pinta en la UI
const MAX_CARACTERES_JUSTIFICACION = 500;

/**
 * Extrae el primer bloque {...} equilibrado que empieza en `inicio`
 * (respeta llaves dentro de cadenas y escapes de comillas).
 * @param {string} texto
 * @param {number} índice del '{' inicial
 * @returns {string|null}
 */
const extraerBloqueJsonEquilibrado = (texto, inicio) => {
    let profundidad = 0;
    let enCadena = false;
    let escape = false;
    for (let i = inicio; i < texto.length; i++) {
        const ch = texto[i];
        if (enCadena) {
            if (escape) escape = false;
            else if (ch === '\\') escape = true;
            else if (ch === '"') enCadena = false;
            continue;
        }
        if (ch === '"') enCadena = true;
        else if (ch === '{') profundidad++;
        else if (ch === '}') {
            profundidad--;
            if (profundidad === 0) return texto.slice(inicio, i + 1);
        }
    }
    // Sin cierre equilibrado (JSON truncado): hasta la última llave '}' y que
    // el caller intente parsear (si falla, se va al flujo de respaldo).
    const fin = texto.lastIndexOf('}');
    return fin > inicio ? texto.slice(inicio, fin + 1) : null;
};

/**
 * Intenta obtener el JSON del agente a partir de un string: JSON puro o JSON
 * embebido en texto (con ```json ... ``` o con texto antes/después).
 * @returns {object|null}
 */
const parsearTextoJsonAgente = (texto) => {
    // Quita los fences de bloques de código (```json / ```)
    const limpio = String(texto === null || texto === undefined ? '' : texto)
        .replace(/```[a-zA-Z]*/g, '')
        .trim();
    if (limpio === '') return null;

    // 1) El string ya es JSON puro
    try {
        const directo = JSON.parse(limpio);
        if (directo && typeof directo === 'object') return directo;
    } catch (e) {
        // no era JSON puro: se busca el objeto dentro del texto
    }

    // 2) Objeto embebido: desde el primer '{' hasta su '} equilibrado'
    let desde = 0;
    for (let intento = 0; intento < 5; intento++) {
        const inicio = limpio.indexOf('{', desde);
        if (inicio === -1) break;
        const bloque = extraerBloqueJsonEquilibrado(limpio, inicio);
        if (!bloque) break;
        try {
            const parsed = JSON.parse(bloque);
            if (parsed && typeof parsed === 'object') return parsed;
        } catch (e) {
            // bloque no válido: se intenta con el siguiente '{'
        }
        desde = inicio + 1;
    }
    return null;
};

/**
 * Localiza y parsea el JSON del agente dentro de la respuesta cruda de zrc.
 * Tolera: objeto ya parseado (zrc devolvió "data" como objeto), string JSON
 * puro, string con ```json ... ``` y string con texto antes/después del objeto.
 *
 * @param {object|string} raw respuesta cruda de triggerValidationAgent
 * @returns {object|null} objeto parseado o null (=> flujo de respaldo)
 */
export const parsearJsonAgente = (raw) => {
    if (raw === null || raw === undefined) return null;

    // a) Objeto ya parseado: se busca el nodo que contenga "estado_definitivo"
    if (typeof raw === 'object') {
        const cola = [{ nodo: raw, prof: 0 }];
        while (cola.length) {
            const actual = cola.shift();
            if (!actual.nodo || typeof actual.nodo !== 'object') continue;
            if (Object.prototype.hasOwnProperty.call(actual.nodo, 'estado_definitivo')) {
                return actual.nodo;
            }
            if (actual.prof < 5) {
                for (const valor of Object.values(actual.nodo)) {
                    if (valor && typeof valor === 'object') cola.push({ nodo: valor, prof: actual.prof + 1 });
                }
            }
        }
    }

    // b) String (directo o envuelto en el body de zrc)
    const texto = extraerTextoRespuestaAgente(raw);
    if (!texto) return null;
    return parsearTextoJsonAgente(texto);
};

/**
 * Compara el número de documento del adjunto con el del CRM SIN confiar en el
 * agente.
 *
 * El LLM puede afirmar `coincidencia_identidad: true` con números distintos
 * (caso real: CRM 7997085 vs documento 79970859) o `false` cuando el texto sí
 * contiene el número del CRM. La comparación se hace aquí, sobre dígitos.
 *
 * Números que se comparan:
 *   1) el que informó el agente (`documento_estudiante`), si tiene longitud
 *      de documento (6-11 dígitos);
 *   2) el que se extrae localmente del texto con `extraerCandidatoIdentidad()`.
 * Basta con que CUALQUIERA de los dos coincida con el CRM: un fallo de lectura
 * del LLM no debe rechazar un documento correcto.
 *
 * @param {string} documentoInformado  valor de "documento_estudiante" del JSON
 * @param {{textoDocumento?:string, documentoCrm?:string}} contexto
 * @returns {{estado:'match'|'conflict'|'unknown', candidato:string,
 *            crmDigitos:string, message?:string}}
 *   - 'match'    -> alguna lectura coincide con el CRM (identidad confirmada).
 *   - 'conflict' -> hay un número legible y NINGUNO coincide con el CRM.
 *   - 'unknown'  -> no hay CRM válido o no hay número legible que comparar.
 */
const verificarIdentidadAdjunto = (documentoInformado, contexto = {}) => {
    const crmDigitos = normalizarCandidatoIdentidad(
        (contexto.documentoCrm !== undefined && contexto.documentoCrm !== null && contexto.documentoCrm !== '')
            ? contexto.documentoCrm
            : getGlobalDoc()
    );
    if (crmDigitos.length < 6 || crmDigitos.length > 11) {
        return { estado: 'unknown', candidato: '', crmDigitos: '' };
    }

    // «NO_ENCONTRADO» no es un número: no debe entrar a la comparación (sus
    // letras se convierten en dígitos y producirían un falso conflicto).
    const esNoEncontrado = String(documentoInformado === null || documentoInformado === undefined ? '' : documentoInformado)
        .replace(/[\s_]+/g, '').toLowerCase() === 'noencontrado';
    const leido = esNoEncontrado ? '' : validarCandidatoIdentidad(documentoInformado);
    const texto = (typeof contexto.textoDocumento === 'string') ? contexto.textoDocumento : '';
    // Candidatos leídos del TEXTO: el anclado a la etiqueta de identificación y
    // el de un acta de grados («Cédula de Ciudadanía No. …» / «C.C. No. …»), que
    // extraerCandidatoIdentidad() puede leer mal. Basta con que UNO coincida.
    const locales = [];
    if (texto.trim() !== '') {
        const porEtiqueta = extraerCandidatoIdentidad(texto);
        if (porEtiqueta) locales.push(porEtiqueta);
        const porActa = extraerDatosActaGrado(texto).documento;
        if (porActa && porActa !== porEtiqueta) locales.push(porActa);
    }

    if (leido === crmDigitos || locales.includes(crmDigitos)) {
        return { estado: 'match', candidato: crmDigitos, crmDigitos: crmDigitos };
    }
    const candidato = leido || locales[0] || '';
    if (!candidato) {
        return { estado: 'unknown', candidato: '', crmDigitos: crmDigitos };
    }
    return {
        estado: 'conflict',
        candidato: candidato,
        crmDigitos: crmDigitos,
        message: 'El número de documento del adjunto (' + candidato +
            ') no coincide con el registrado en la oportunidad (' + crmDigitos + '). Verifique el archivo.'
    };
};

/** Nombre legible del tipo de programa (para mensajes de error). */
const nombrePrograma = (tipoPrograma) => {
    const p = normalizarTexto(tipoPrograma);
    if (p === 'postgrado' || p === 'posgrado') return 'postgrado';
    if (p === 'tecnico') return 'técnico';
    if (p === 'pregrado') return 'pregrado';
    return '';
};

/** Tipo de prueba que declara el campo `tipo_documento` del agente. */
const tipoPruebaPorTipoDocumento = (tipoDocumento) => {
    const t = normalizarTexto(tipoDocumento);
    if (t === normalizarTexto('Saber 11')) return TIPO_PRUEBA_SABER11;
    if (t === normalizarTexto('Saber Pro')) return TIPO_PRUEBA_SABERPRO;
    return '';
};

/**
 * Comprueba que el documento reconocido por el agente corresponda a la prueba
 * que exige el tipo de programa (Paso 0 del prompt). Es DETERMINISTA: solo
 * depende de `tipo_documento` y del tipo de programa, no de lo que el agente
 * concluya. `Saber TyT` no se clasifica (no hay regla en el instructivo), así
 * que no bloquea por sí solo.
 *
 * @param {string} tipoDocumento  "Saber 11" | "Saber Pro" | "Saber TyT" | ...
 * @param {string} tipoPrograma   "pregrado" | "postgrado" | "tecnico"
 * @returns {{status:'invalid', message:string}|null}
 */
const verificarPruebaDelDocumento = (tipoDocumento, tipoPrograma) => {
    const esperado = tipoPruebaPorPrograma(tipoPrograma);
    const leido = tipoPruebaPorTipoDocumento(tipoDocumento);
    if (!esperado || !leido || leido === esperado) return null;
    return {
        status: 'invalid',
        message: 'El adjunto corresponde a ' + nombrePrueba(leido) + ', pero el programa es de ' +
            nombrePrograma(tipoPrograma) + ' y exige ' + nombrePrueba(esperado) +
            ': adjunte el certificado correcto.'
    };
};

/**
 * Evalúa el JSON del agente contra las REGLAS DE DECISIÓN (ver cabecera de
 * esta sección). La "justificacion" se devuelve como `message` en los casos
 * bloqueantes ('invalid' y 'unknown') para que se muestre en #mensaje-error.
 *
 * @param {object} json objeto parseado que SÍ trae "estado_definitivo"
 * @returns {{status:'valid'|'invalid'|'unknown', message:string,
 *            estado:string, tipoDocumento:string|null, coincidencia:*,
 *            justificacion:string}|null}
 *          null => el JSON no sirve para decidir (usa el flujo de respaldo)
 */
export const evaluarRespuestaJson = (json, contexto = {}) => {
    if (!json || typeof json !== 'object') return null;

    const estadoCrudo = json.estado_definitivo;
    // Sin estado_definitivo -> el JSON no decide: flujo de respaldo
    if (estadoCrudo === undefined || estadoCrudo === null || String(estadoCrudo).trim() === '') return null;

    // --- campos clave del JSON -------------------------------------------
    const estado = String(estadoCrudo).trim();
    const estadoNorm = normalizarTexto(estado).replace(/[.,;:]+$/, '').trim();
    const tipoDocumento = (json.tipo_documento === undefined || json.tipo_documento === null)
        ? '' : String(json.tipo_documento).trim();
    const coincidencia = json.coincidencia_identidad;
    const documentoEstudiante = (json.documento_estudiante === undefined || json.documento_estudiante === null)
        ? '' : String(json.documento_estudiante).trim();
    const justificacion = (typeof json.justificacion === 'string') ? json.justificacion.trim() : '';

    // La justificación (o un texto genérico de respaldo) es lo que verá el
    // usuario cuando el botón de enviar quede deshabilitado.
    const mensajeInvalida = justificacion
        ? recortarTexto(justificacion, MAX_CARACTERES_JUSTIFICACION)
        : MSG_JSON_INVALIDA_GENERICA;
    const mensajeDesconocida = justificacion
        ? recortarTexto(justificacion, MAX_CARACTERES_JUSTIFICACION)
        : MSG_JSON_DESCONOCIDA_GENERICA;

    // El agente puede devolver booleanos o strings ("true"/"false"/"sí")
    const esFalse = (v) => v === false || normalizarTexto(v) === 'false' ||
        normalizarTexto(v) === 'no' || normalizarTexto(v) === '0';
    const esTrue = (v) => v === true || normalizarTexto(v) === 'true' ||
        normalizarTexto(v) === 'si' || normalizarTexto(v) === 's' || normalizarTexto(v) === '1';

    // {status, message} + campos extra (estado, tipoDocumento, coincidencia,
    // justificacion) para dejarlos en agentValidation sin romper la forma actual
    const resultado = (status, message) => ({
        status: status,
        message: message,
        estado: estado,
        tipoDocumento: tipoDocumento || null,
        coincidencia: (coincidencia === undefined ? null : coincidencia),
        justificacion: justificacion
    });

    // EXCEPCIÓN ACTA DE GRADOS (primero: el acta no es un certificado ICFES, así
    // que el agente puede devolver NO_ENCONTRADO / "No reconocido"). En postgrado
    // con fecha de graduación anterior al 14/10/2009 no hay número de registro:
    // solo se decide la IDENTIDAD de forma determinista y el acta la valida
    // validarDatosPrueba() (documento + fecha de graduación).
    if (aplicaExcepcionActaGrado(contexto.tipoPrograma, contexto.fechaAplicacion)) {
        const identidadActa = verificarIdentidadAdjunto(documentoEstudiante, contexto);
        if (identidadActa.estado === 'conflict') {
            console.error('[ZET][ActaGrado] VERIFICACIÓN DETERMINISTA: ' + identidadActa.message);
            return resultado('invalid', identidadActa.message);
        }
        if (identidadActa.estado === 'match') {
            console.log('[ZET][ActaGrado] Identidad del acta confirmada contra el CRM; ' +
                'registro y fecha los valida validarDatosPrueba().');
            return resultado('valid', '');
        }
        console.warn('[ZET][ActaGrado] No hay documento legible que confirme la identidad -> UNKNOWN.');
        return resultado('unknown', MSG_ACTA_DOC_NO_LEIDO);
    }

    // REGLA 0: el agente NO pudo LEER la identificación (OCR insuficiente).
    // No es prueba de que el documento sea inválido: se marca 'unknown' para
    // que el widget ofrezca "Reintentar validación" y el usuario pueda cargar
    // una imagen más nítida, en vez de un 'invalid' sin salida.
    if (documentoEstudiante.replace(/[\s_]+/g, '').toLowerCase() === 'noencontrado') {
        console.warn('[ZET][Agente] JSON: documento_estudiante = NO_ENCONTRADO -> UNKNOWN (posible fallo de OCR).');
        return resultado('unknown', MSG_JSON_SIN_IDENTIFICACION);
    }

    // REGLA 1: IDENTIDAD por comparación DETERMINISTA de dígitos.
    // No depende del veredicto del agente: aunque diga "válido" (coincidencia
    // falsa) o "no válido", si el número del adjunto no coincide con el del
    // CRM el mensaje que se muestra es este, no la justificación del LLM (que
    // puede afirmar coincidencias falsas o inventar valores de dígitos).
    const identidad = verificarIdentidadAdjunto(documentoEstudiante, contexto);
    if (identidad.estado === 'conflict') {
        console.error('[ZET][Agente] VERIFICACIÓN DETERMINISTA: ' + identidad.message);
        return resultado('invalid', identidad.message);
    }
    // El agente dice que NO coincide. Si la comprobación local tampoco puede
    // confirmar la coincidencia (no hay número legible), es una lectura
    // fallida: 'unknown' (reintento), nunca un rechazo definitivo. Si hay
    // documento en el CRM y el texto SÍ lo contiene, se ignora el booleano.
    if (esFalse(coincidencia) && identidad.estado !== 'match') {
        if (identidad.crmDigitos) {
            console.error('[ZET][Agente] JSON: coincidencia_identidad = false y no hay número legible que la confirme -> UNKNOWN.');
            return resultado('unknown', MSG_JSON_SIN_IDENTIFICACION);
        }
        console.error('[ZET][Agente] JSON: coincidencia_identidad = false (sin documento en el CRM para contrastar) -> NO VÁLIDO.');
        return resultado('invalid', mensajeInvalida);
    }
    if (esFalse(coincidencia)) {
        console.warn('[ZET][Agente] El agente marcó coincidencia_identidad = false, pero el número del texto SÍ coincide con el CRM: se ignora el booleano.');
    }

    // REGLA 2: el agente no reconoció el documento -> bloquea (constante
    // TIPO_DOC_NO_RECONOCIDO: si se prefiere otra conducta, cambiar aquí).
    if (tipoDocumento !== '' && normalizarTexto(tipoDocumento) === TIPO_DOC_NO_RECONOCIDO) {
        console.error('[ZET][Agente] JSON: tipo_documento "No reconocido" -> NO VÁLIDO. documento_estudiante:', documentoEstudiante);
        return resultado('invalid', MSG_JSON_TIPO_DOC_NO_RECONOCIDO);
    }

    // REGLA 2b: la prueba del documento no corresponde al tipo de programa
    // (Paso 0). Determinista: un certificado Saber Pro en pregrado se rechaza
    // aunque el agente diga "válido".
    const pruebaIncorrecta = verificarPruebaDelDocumento(tipoDocumento, contexto.tipoPrograma);
    if (pruebaIncorrecta) {
        console.error('[ZET][Agente] VERIFICACIÓN DETERMINISTA (programa ↔ prueba): ' + pruebaIncorrecta.message);
        return resultado('invalid', pruebaIncorrecta.message);
    }

    // REGLA 3: el agente dice "no válido". Lo que el LLM sí podía decidir ya se
    // comprobó arriba de forma determinista (identidad, tipo de documento y
    // correspondencia programa ↔ prueba). Los motivos que quedan son de número
    // de registro o de fecha, que validarDatosPrueba() evalúa sin LLM: se
    // delega en esas reglas devolviendo 'valid' (identidad confirmada). Así el
    // agente no puede bloquear un documento correcto por, por ejemplo, contar
    // mal un dígito del código.
    if (estadoNorm === ESTADO_DEF_JSON_NO_VALIDO) {
        const tipoReconocido = tipoDocumento !== '' && normalizarTexto(tipoDocumento) !== TIPO_DOC_NO_RECONOCIDO;
        if (identidad.estado === 'match' && tipoReconocido) {
            console.warn('[ZET][Agente] JSON: "no válido" por registro/fecha; se delega en las reglas ' +
                'deterministas de validarDatosPrueba(). Justificación del agente:', justificacion || '(vacía)');
            return resultado('valid', '');
        }
        if (identidad.crmDigitos && identidad.estado !== 'match') {
            console.error('[ZET][Agente] JSON: "no válido" sin identidad verificable -> UNKNOWN.');
            return resultado('unknown', MSG_JSON_SIN_IDENTIFICACION);
        }
        console.error('[ZET][Agente] JSON: estado_definitivo "no válido" -> NO VÁLIDO. documento_estudiante:', documentoEstudiante);
        return resultado('invalid', MSG_JSON_INVALIDA_GENERICA);
    }
    // REGLA 4: estado "válido" + coincidencia confirmada -> VÁLIDO (message '')
    if (estadoNorm === ESTADO_DEF_JSON_VALIDO) {
        if (esTrue(coincidencia)) {
            // La comparación de dígitos ya se hizo arriba con
            // verificarIdentidadDeterminista() (para CUALQUIER veredicto).
            // Aquí solo falta exigir que el agente haya informado el número
            // leído cuando el CRM es verificable: sin ese dato no hay forma de
            // confirmar la coincidencia.
            const crmDigitos = normalizarCandidatoIdentidad(
                (contexto.documentoCrm !== undefined && contexto.documentoCrm !== null && contexto.documentoCrm !== '')
                    ? contexto.documentoCrm
                    : getGlobalDoc()
            );
            const crmVerificable = crmDigitos.length >= 6 && crmDigitos.length <= 11;
            if (crmVerificable && !validarCandidatoIdentidad(documentoEstudiante)) {
                console.error('[ZET][Agente] JSON: el agente dice "válido" pero NO informó documento_estudiante; no se puede verificar -> UNKNOWN.');
                return resultado('unknown', 'El agente no informó el número de documento leído; no se puede verificar la coincidencia con la oportunidad. Reintente la validación.');
            }
            console.log('[ZET][Agente] JSON: estado_definitivo "válido" + coincidencia_identidad true -> VÁLIDO. documento_estudiante:', documentoEstudiante);
            return resultado('valid', '');
        }
        // REGLA 5: dice "válido" pero la coincidencia NO está confirmada -> bloquea
        console.warn('[ZET][Agente] JSON: estado "válido" sin coincidencia_identidad === true -> UNKNOWN. documento_estudiante:', documentoEstudiante);
        return resultado('unknown', mensajeDesconocida);
    }
    // REGLA 6: estado no reconocido (p. ej. "en revisión") -> bloquea
    console.warn('[ZET][Agente] JSON: estado_definitivo no reconocido ("' + estado + '") -> UNKNOWN. documento_estudiante:', documentoEstudiante);
    return resultado('unknown', mensajeDesconocida);
};

/**
 * Verificación INDEPENDIENTE del agente sobre el TEXTO que se le envió.
 *
 * El LLM puede afirmar `coincidencia_identidad: true` aunque los números
 * difieran (caso real: CRM 7997085 vs documento 79970859, o CRM 103707777 vs
 * documento 1026591722), y también lo contrario. Por eso se extrae el número de
 * identificación del texto con `extraerCandidatoIdentidad()` y se compara con el
 * del CRM:
 *   - conflicto determinista -> 'invalid' con mensaje determinista, aunque el
 *     agente diga "válido" o "no válido";
 *   - coincidencia o datos insuficientes -> se respeta la decisión del agente;
 *   - 'unknown' no se toca: es el flujo de reintento por fallo de OCR.
 *
 * @param {{status:string,message:string}} resultado decisión del agente
 * @param {{textoDocumento?:string, documentoCrm?:string}} contexto
 */
const aplicarVerificacionLocal = (resultado, contexto = {}) => {
    if (!resultado) return resultado;
    // Solo se revisan los veredictos que ya decidieron algo. 'unknown' se deja
    // intacto a propósito: es el flujo de "Reintentar validación" cuando el
    // documento no se pudo leer (fallo de OCR), y no debe convertirse en un
    // rechazo definitivo por un número leído a medias.
    if (resultado.status !== 'valid' && resultado.status !== 'invalid') return resultado;

    // Para el JSON estructurado ya se verificó con el número que informó el
    // agente; esta llamada cubre el flujo de respaldo (texto plano) y es
    // idempotente: si ya hay conflicto, devuelve el mismo mensaje determinista.
    const identidad = verificarIdentidadAdjunto('', contexto);
    if (identidad.estado !== 'conflict') return resultado;

    if (resultado.status === 'valid') {
        console.error('[ZET][Agente] VERIFICACIÓN LOCAL: se rechaza el "válido" del agente. ' +
            identidad.message);
    } else {
        console.warn('[ZET][Agente] VERIFICACIÓN LOCAL: se reemplaza el mensaje del agente por el ' +
            'determinista. ' + identidad.message);
    }
    return Object.assign({}, resultado, {
        status: 'invalid',
        message: identidad.message
    });
};

/**
 * Evalúa la respuesta del agente de Zia Agents.
 *
 * Precedencia (comentarios de la lógica):
 *  0. JSON estructurado del agente ({estado_definitivo, ...}) -> fuente
 *     PRINCIPAL de la decisión. Las reglas y la "justificacion" que se muestra
 *     al usuario están documentadas en evaluarRespuestaJson(). Si el JSON no
 *     existe o viene mal formado, se continúa con los pasos 1-4 de abajo.
 *  1. Flag estructurado explícito de rechazo -> INVÁLIDO (no se sobreescribe).
 *  2. Palabras clave de INVÁLIDO en el texto -> INVÁLIDO (se revisa antes que
 *     las de VÁLIDO para cubrir negaciones: "no coincide", "no es válido", ...).
 *  3. Flag estructurado de aceptación o palabras clave de VÁLIDO -> VÁLIDO.
 *     (Un {success:true} genérico de "la llamada HTTP salió bien" NO basta si el
 *     texto manifiesta lo contrario: el paso 2 tiene prioridad.)
 *  4. Nada interpretable -> 'unknown': NO se asume válido y el botón queda
 *     bloqueado.
 *
 * @param {object|string} rawResponse  respuesta cruda de zrc.triggerValidationAgent
 * @param {{textoDocumento?:string, documentoCrm?:string}} contexto
 *        textoDocumento: texto extraído que se envió al agente (verificación
 *        determinista local). Si se omite, solo se usa la respuesta del agente.
 * @returns {{status: 'valid'|'invalid'|'unknown', message: string,
 *            estado?: string, tipoDocumento?: string|null, coincidencia?: *,
 *            justificacion?: string}}
 */
export const evaluateAgentResponse = (rawResponse, contexto = {}) => {
    const resultado = evaluarRespuestaAgente(rawResponse, contexto);
    return aplicarVerificacionLocal(resultado, contexto);
};

/** Lógica interna de evaluación (sin la verificación local final). */
const evaluarRespuestaAgente = (rawResponse, contexto = {}) => {
    // 0) JSON estructurado del agente (fuente principal de la decisión)
    const json = parsearJsonAgente(rawResponse);
    if (json) {
        // Campos clave del JSON registrados en consola para depuración
        console.log('[ZET][Agente] JSON detectado. estado_definitivo:', json.estado_definitivo,
            '| tipo_documento:', json.tipo_documento,
            '| coincidencia_identidad:', json.coincidencia_identidad,
            '| documento_estudiante:', json.documento_estudiante);
        const porJson = evaluarRespuestaJson(json, contexto);
        if (porJson) {
            console.log('[ZET][Agente] Decisión por JSON ->', porJson.status,
                porJson.message ? '| mensaje: ' + porJson.message : '| sin mensaje');
            return porJson;
        }
        // JSON presente pero SIN "estado_definitivo": se usa el respaldo
        console.warn('[ZET][Agente] JSON sin "estado_definitivo"; se aplica el flujo de respaldo (flags + palabras clave).');
    }

    const texto = extraerTextoRespuestaAgente(rawResponse);
    const textoNormalizado = normalizarTexto(texto);
    const flag = detectarFlagEstructurado(rawResponse);

    // 1) Rechazo estructurado
    if (flag === 'invalid') {
        console.error('[ZET][Agente] Respuesta con flag de rechazo. Texto:', texto);
        return {
            status: 'invalid',
            message: 'El agente de validación indicó que el documento adjunto NO es válido para el número de documento del estudiante.' +
                (texto ? ' Respuesta del agente: "' + recortarTexto(texto, 300) + '"' : '')
        };
    }

    // 2) Rechazo por palabras clave INVÁLIDO o por negación detectada
    const coincideInvalido = textoNormalizado !== '' && PALABRAS_CLAVE_INVALIDO.some(p => textoNormalizado.includes(normalizarTexto(p)));
    const hayNegacion = textoNormalizado !== '' && PATRON_NEGACION.test(textoNormalizado);
    if (coincideInvalido || hayNegacion) {
        console.error('[ZET][Agente] Respuesta interpretada como INVÁLIDA:', texto);
        return {
            status: 'invalid',
            message: 'El agente de validación indicó que el documento adjunto NO es válido (no coincide con el número de documento del estudiante).' +
                (texto ? ' Respuesta del agente: "' + recortarTexto(texto, 300) + '"' : '')
        };
    }

    // 3) Aceptación
    if (flag === 'valid') {
        console.log('[ZET][Agente] Validación VÁLIDA (flag estructurado). Texto:', texto);
        return { status: 'valid', message: '' };
    }
    const coincideValido = textoNormalizado !== '' && PALABRAS_CLAVE_VALIDO.some(p => textoNormalizado.includes(normalizarTexto(p)));
    if (coincideValido) {
        console.log('[ZET][Agente] Validación VÁLIDA (texto). Texto:', texto);
        return { status: 'valid', message: '' };
    }

    // 4) Indeterminado: NO se asume que el documento sea válido
    console.warn('[ZET][Agente] No se pudo interpretar la respuesta del agente:', texto || '(sin texto)');
    return {
        status: 'unknown',
        message: 'No se pudo determinar la validez del documento. Vuelva a seleccionar el archivo para reintentar.' +
            (texto ? ' Respuesta del agente: "' + recortarTexto(texto, 300) + '"' : '')
    };
};

