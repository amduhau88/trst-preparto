/**
 * TRST — Partos · backend Apps Script
 *
 * Recibe partos desde la tablet (PWA) y los escribe en la planilla.
 * El Google Sheet ES la base de datos; acá no hay estado propio.
 *
 * Hojas:
 *   Registros       — los partos. A-S lo que se lee y se carga, T-AE tecnicas
 *   Datos Carga DC  — vista en el orden en que Nahuel carga en DairyComp
 *   Maestro         — listas de valores (editables sin redeploy)
 *   _log            — auditoria append-only + control de duplicados
 */

/* Version del codigo. Se devuelve en ?action=ping, para poder confirmar de un
 * vistazo QUE version esta realmente publicada. En Apps Script guardar no
 * publica: cada implementacion queda clavada a una foto del codigo, y sin este
 * marcador la unica forma de notar que el deploy no tomo es que los datos
 * salgan mal. Subirla en cada cambio de Codigo.gs. */
var VERSION = 'r11-calostro-ternero-2026-11-30';
// Un operario corrige solo lo cargado HOY; despues, solo un admin.
var FUERA_DE_VENTANA = 'solo se corrigen partos cargados hoy: pedile a un admin';

/* Credencial propia de la tablet. El id_token de Google dura una hora y su
   renovacion silenciosa (One Tap) falla seguido en el corral: la cola quedaba
   "Sesion vencida" cada hora. Al entrar, el backend entrega una credencial
   firmada por el (HMAC con un secreto en Script Properties) que vale 30 dias,
   y la tablet manda esa en vez del token de Google. Se renueva sola cuando le
   queda poco, asi una tablet que se usa no vuelve a pedir login nunca. */
var SESION_DIAS = 30;
var SESION_RENOVAR_DIAS = 7;
var RENOVAR_SESION_ = '';   // mail al que hay que renovarle la credencial en esta ejecucion

var SS_ID = '12da8wxy4tJVLHuJZp-MKlornbi2U11ISWEsgglencE8';
var HOJA_FORMATO = 'Registros';
/* El nombre viejo se sigue aceptando a proposito: asi el deploy y el rename de
 * la pestaña no tienen que ser simultaneos. Si se renombrara antes de publicar,
 * getSheetByName devolveria null y todo doPost tiraria excepcion. Se saca en r7. */
var HOJA_FORMATO_VIEJA = 'NUEVO FORMATO PREPARTO';
var HOJA_DC = 'Datos Carga DC';
var HOJA_MAESTRO = 'Maestro';
var HOJA_LOG = '_log';

var VACIO = '---';
var SEXO_MUERTO = ['4', '7'];
/* Opcion de texto nueva (sin codigo numerico): el aborto en preparto. Va en Maestro tal cual. */
var TIPO_ABORTO = 'Aborto en Preparto';
var CORRAL_RECHAZOS = '19 - Rechazos';
// Con aborto, una cria muerta cuyo sexo no se cargo queda asi en Sexo Cria.
var SEXO_CRIA_DESCONOCIDO = 'Desconocido';
var SEXO_MELLIZO = ['2', '8'];
// El codigo del parto ya dice el sexo, salvo el 8 (M+M o M+H), que es ambiguo:
// ahi el sexo de cada cria hay que cargarlo.
var SEXO_POR_CODIGO = { '1': 'Hembra', '2': 'Hembra', '4': 'Hembra', '6': 'Macho', '7': 'Macho' };

/* Posiciones (base 0) de la fila. UN solo lugar: antes estaban repartidas entre
 * constantes sueltas, literales dentro de EDITABLE_*, indices crudos en
 * partosDelDia_ y slices en las pruebas, y reordenar obligaba a tocar los
 * cuatro a la vez sin que nada avisara si se olvidaba uno.
 *
 * Bloques: A-I el parto y la cria, J-M el calostro DE LA MADRE (es del parto y
 * se repite igual en las dos filas de un mellizo), N-R el calostro QUE TOMO EL
 * TERNERO (es de cada cria; N la calcula el backend, r11), S-V destino
 * y notas, W-X la cria, Y-AE tecnicas. */
var COL = {
  operario: 0,          // A
  id_vaca: 1,           // B
  fecha: 2,             // C
  hora: 3,              // D
  tipo_parto: 4,        // E
  sexo: 5,              // F
  id_ternero: 6,        // G
  raza: 7,              // H
  peso: 8,              // I
  calidad_sin_mejorar: 9,  // J  \
  mejorado: 10,            // K   |  calostro de la madre: del PARTO
  calidad_mejorado: 11,    // L   |
  lts_madre: 12,           // M  /
  calostro_mejorado: 13,  // N  si lo que TOMO el ternero estaba mejorado (r11): lo calcula el backend, ver mejoradoTernero_
  origen_calostro: 14,  // O  \
  id_vaca_origen: 15,   // P   |  calostro que tomo el ternero: de la CRIA
  calidad_ternero: 16,  // Q   |
  lts_ternero: 17,      // R  /
  tambo: 18,            // S
  rodeo: 19,            // T   la carga Nahuel en 'Datos Carga DC' y se replica
  caravana_senasa: 20,  // U   6 digitos, obligatoria hacia adelante (r7)
  notas: 21,            // V
  sexo_cria: 22,        // W
  estado_cria: 23,      // X
  id_parto: 24,         // Y
  cria: 25,             // Z
  uuid: 26,             // AA
  /* Cuando el operario apreto Guardar en la tablet, NO cuando el parto llego a
   * la planilla: un parto cargado sin señal a las 3 de la mañana puede
   * sincronizar a las 9, y lo que interesa es la hora del corral. Tampoco lo
   * mueven pesar, corregir ni cambiar el sexo — esos son pasos posteriores.
   * Es distinto de Fecha Parto (C), que es cuando nacio el ternero. */
  cargado_en: 27,       // AB
  dispositivo: 28,      // AC
  anulada: 29,          // AD
  cargado_dc: 30        // AE
};
var ANCHO_FILA = 31;     // A..AE

/* Encabezado esperado de la fila 1. El backend escribe POR POSICION: si alguien
 * inserta una columna en la planilla, sigue escribiendo donde estaba y corrompe
 * en silencio. Esto es lo que deja detectarlo (?action=esquema + verificar.sh). */
var ENCABEZADOS = [
  'Operario', 'ID Vaca', 'Fecha Parto', 'Hora Nacimiento', 'Tipo Parto',
  'Sexo, Vivo, Mellizos', 'ID Ternero', 'Raza', 'Peso Ternero (Kg)',
  'Calidad Calostro Sin Mejorar', 'Mejorado', 'Calidad de Calostro Mejorado',
  'Lts Calostro Madre Produjo', 'Calostro Mejorado',
  'Origen Calostro', 'ID Vaca Origen Calostro', 'Calidad Calostro Ternero',
  'Lts Calostro para Ternero',
  'Tambo Vaca', 'Asignacion Rodeo Vaca', 'Caravana SENASA', 'Notas',
  'Sexo Cria', 'Estado Cria',
  'ID Parto', 'Cria', 'UUID', 'Fecha y Hora de Carga', 'Dispositivo', 'Anulada', 'Cargado a DC'
];

/* El encabezado de r6, tal como quedo en produccion el 27/08. La migracion a r7
 * inserta UNA columna (Caravana SENASA, antes de Notas) y no toca nada mas; se
 * compara antes de tocar. */
var ENCABEZADOS_R6 = [
  'Operario', 'ID Vaca', 'Fecha Parto', 'Hora Nacimiento', 'Tipo Parto',
  'Sexo, Vivo, Mellizos', 'ID Ternero', 'Raza', 'Peso Ternero (Kg)',
  'Calidad Calostro Sin Mejorar', 'Mejorado', 'Calidad de Calostro Mejorado',
  'Lts Calostro Madre Produjo',
  'Origen Calostro', 'ID Vaca Origen Calostro', 'Calidad Calostro Ternero',
  'Lts Calostro para Ternero',
  'Tambo Vaca', 'Asignacion Rodeo Vaca', 'Notas',
  'Sexo Cria', 'Estado Cria',
  'ID Parto', 'Cria', 'UUID', 'Fecha y Hora de Carga', 'Dispositivo', 'Anulada', 'Cargado a DC'
];

/* El encabezado de r5, tal como quedo en produccion. La migracion mapea POR
 * POSICION, asi que si la hoja real no es exactamente esta, mover las columnas
 * mezclaria los datos. Se compara antes de tocar nada. */
var ENCABEZADOS_R5 = [
  'Operario', 'ID Vaca', 'Fecha Parto', 'Hora Nacimiento', 'Tipo Parto',
  'Sexo, Vivo, Mellizos', 'ID Ternero', 'Raza', 'Peso Ternero (Kg)',
  'Calidad Calostro Sin Mejorar', 'Mejorado', 'Calidad de Calostro Mejorado',
  'Calostro Consumido al Momento', 'Lts Calostro Madre Produjo',
  'Lts Calostro para Ternero', 'ID Vaca Origen Calostro',
  'Tambo Vaca', 'Asignacion Rodeo Vaca', 'Notas Nahuel',
  'Sexo Cria', 'Estado Cria', 'ID Parto', 'Cria', 'UUID', 'Cargado en', 'Dispositivo'
];

// De G a R va todo en '---' cuando la cria nacio muerta, igual que se hacia a mano.
var BLOQUE_CRIA_DESDE = COL.id_ternero;      // G
var BLOQUE_CRIA_HASTA = COL.lts_ternero;     // R

/* '0' Brix quiere decir "no se midio / no hubo calostro". No es un numero mas:
 * si no hubo calostro, no hay nada que mejorar. */
var SIN_CALOSTRO = '0';

/* ---------- La vista 'Datos Carga DC' ---------- */

/* Las columnas en el orden en que Nahuel carga en DairyComp. Es una tabla real
 * mantenida por script, NO formulas: una celda editable dentro de un derrame
 * queda anclada a una POSICION de grilla, y cambiar el sexo de un parto inserta
 * filas en el medio de Registros. El rodeo y el tilde de todas las filas de
 * abajo pasarian a la cria equivocada, en silencio. Aca cada fila lleva su
 * clave y todo se replica por clave, nunca por posicion. */
var DC = {
  id_vaca: 0,
  fecha: 1,
  sexo_id: 2,           // inicial del sexo pegada al ID: H25045 / M25045
  tipo_parto: 3,
  calostro_madre: 4,    // el natural, tal como lo produjo la vaca
  calostro_final: 5,    // el mejorado si se mejoro
  sexo: 6,
  id_ternero: 7,
  caravana_senasa: 8,   // a la derecha de ID Ternero (r7)
  lts_ternero: 9,
  calidad_ternero: 10,
  raza: 11,
  lts_madre: 12,
  metodo: 13,
  calostro_mejorado: 14, // si lo que tomo el ternero estaba mejorado (r11), ver mejoradoTernero_
  operario: 15,
  rodeo: 16,            // lo escribe Nahuel aca
  cargado: 17,          // checkbox, lo tilda Nahuel aca
  clave: 18             // oculta: uuid|cria
};
var DC_ANCHO = 19;
var DC_METODO = 'Sonda';
var DC_ENCABEZADOS = [
  'ID Vaca', 'Fecha', 'Sexo + ID Ternero', 'Tipo Parto',
  'Calidad Calostro Madre', 'Calidad Calostro Madre (final)',
  'Sexo, Vivo, Mellizos', 'ID Ternero', 'Caravana SENASA', 'Lts Calostro para Ternero',
  'Calidad Calostro que tomo el ternero', 'Raza', 'Lts Calostro Madre Produjo',
  'Metodo', 'Calostro Mejorado (ternero)', 'Operario', 'Asignacion Rodeo', 'Cargado a DC', 'clave'
];
var DC_INICIAL = { 'Hembra': 'H', 'Macho': 'M' };

var ORIGEN_PROPIA = 'Propia madre';
var ORIGEN_OTRA = 'Otra vaca';
var ORIGENES = [ORIGEN_PROPIA, ORIGEN_OTRA];

var LOCK_MS = 30000;

/* Que se puede corregir de un parto ya escrito, y donde vive cada cosa.
 * El codigo de sexo va por su propia accion ('cambiar_sexo'), no por aca:
 * dice cuantas crias hay, asi que cambiarlo puede agregar o anular renglones,
 * y editarParto_ mantiene la garantia de no mover ninguno.
 * ID de ternero, raza, hora, tipo de parto y notas no se corrigen desde la
 * tablet: identifican al animal y los toca Nahuel en la planilla. */
var EDITABLE_CRIA = {          // por cria: cada fila lleva la suya
  peso: COL.peso,
  caravana_senasa: COL.caravana_senasa,
  origen_calostro: COL.origen_calostro,
  id_vaca_origen: COL.id_vaca_origen,
  calidad_ternero: COL.calidad_ternero,
  lts_ternero: COL.lts_ternero
};
/* Del parto: se repiten iguales en todas sus filas. Los cuatro primeros son el
 * calostro de la madre y viven DENTRO del bloque G-R, asi que en una cria
 * muerta no se pueden escribir: dejarian un valor suelto entre los '---'. */
var EDITABLE_PARTO_EN_BLOQUE = {
  calidad_sin_mejorar: COL.calidad_sin_mejorar,
  mejorado: COL.mejorado,
  calidad_mejorado: COL.calidad_mejorado,
  lts_madre: COL.lts_madre
};
var EDITABLE_PARTO = { tambo: COL.tambo };   // fuera del bloque: se corrige siempre

/* Identidad del parto y de cada cria. Solo la cambia un admin (Andres, Nahuel):
 * desde cualquier dispositivo, sobre cualquier parto, sin la ventana del dia.
 * Fecha o vaca nuevas cambian el ID Parto de todas las filas del uuid. */
var EDITABLE_ADMIN_PARTO = {
  operario: COL.operario, id_vaca: COL.id_vaca, fecha_parto: COL.fecha,
  hora_nacimiento: COL.hora, tipo_parto: COL.tipo_parto, notas: COL.notas
};
var EDITABLE_ADMIN_CRIA = { id_ternero: COL.id_ternero, raza: COL.raza };   // dentro del bloque G-R

// Identidad: solo entran cuentas de Google del dominio, emitidas para ESTA app.
var CLIENT_ID = '55795987692-qi482a0cjf657a1884dn3tl88mc0t2e9.apps.googleusercontent.com';
var DOMINIO = 'admin.com.ar';
var TOKENINFO = 'https://oauth2.googleapis.com/tokeninfo?id_token=';

/** Clave logica -> encabezado en la hoja Maestro (los nombres no coinciden con el formato). */
var MAESTRO_MAP = {
  operario: 'Operario',
  tipo_parto: 'Tipo Parto',
  sexo: 'SEXO, VIVO, MELLIZOS',
  raza: 'Raza',
  peso: 'Peso Ternero (Kg)',
  hora_nacimiento: 'Hora Nacimiento',
  calidad_sin_mejorar: 'Calidad Calostro Sin Mejorar (de madre)',
  mejorado: 'Mejorado',
  calidad_mejorado: 'Calidad de Calostro Mejorado (de madre)',
  // La calidad de lo que efectivamente tomo el ternero se valida contra la
  // misma lista que la de la madre: es el mismo dominio de valores de Brix.
  lts_madre: 'Lts Calostro Madre',
  lts_ternero: 'Lts Calostro para Ternero',
  tambo: 'Tambo Vaca',
  rodeo: 'Rodeo Vaca (Nahuel)'
};

/* ------------------------------------------------------------------ */
/* Endpoints                                                           */
/* ------------------------------------------------------------------ */

function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    var auth = autorizar_(payload);
    if (!auth.ok) return json_({ ok: false, error: auth.error, sesion: false });
    // Renovacion silenciosa: si entro con la credencial propia y le queda poco,
    // json_() le agrega una nueva a la respuesta, sea cual sea la accion.
    RENOVAR_SESION_ = (auth.via === 'sesion' &&
                       auth.hasta - Date.now() < SESION_RENOVAR_DIAS * 86400000) ? auth.email : '';

    // Consultas de solo lectura. Van por POST para que el ID token no viaje
    // en la URL, donde quedaria escrito en los logs de Google.
    if (payload.accion === 'sesion') {
      var resp = { ok: true, email: auth.email, admin: auth.admin };
      // El camino de scripts no recibe credencial: ya tiene la suya.
      if (auth.via !== 'token') {
        var ses = emitirSesion_(auth.email);
        resp.sesion_token = ses.token;
        resp.sesion_hasta = ses.hasta;
      }
      return json_(resp);
    }
    if (payload.accion === 'maestro') {
      return json_({ ok: true, listas: leerMaestro_(SpreadsheetApp.openById(SS_ID)) });
    }
    if (payload.accion === 'partos') {
      return json_({ ok: true, partos: partosDelDia_(SpreadsheetApp.openById(SS_ID), payload.fecha,
                                                     payload.todos === true) });
    }
    // Un parto completo, con las mismas claves que manda la tablet: es lo que
    // un admin abre en el formulario desde cualquier dispositivo.
    if (payload.accion === 'parto') {
      if (!payload.uuid) return json_({ ok: false, error: 'falta uuid' });
      var ssP = SpreadsheetApp.openById(SS_ID);
      if (!esquemaOk_(ssP)) return json_({ ok: false, error: SIN_MIGRAR });
      var filasP = filasActivas_(filasDeUuid_(hojaRegistros_(ssP), payload.uuid));
      if (!filasP.length) return json_({ ok: false, error: 'no existe el parto ' + payload.uuid });
      return json_({ ok: true, parto: partoDesdeFilas_(filasP, ssP.getSpreadsheetTimeZone()) });
    }
    if (payload.accion === 'calostro') {
      return json_(consultaCalostro_(SpreadsheetApp.openById(SS_ID), payload.vaca));
    }

    // Corregir un parto ya escrito. Va por su propio camino y NO por el alta:
    // ahi el uuid es la llave de idempotencia, y una correccion que entrara por
    // esa puerta seria indistinguible de un reintento de la cola de la tablet.
    if (payload.accion === 'editar') {
      return editarParto_(payload, auth);
    }

    // Cambiar el codigo de sexo es lo unico que puede cambiar CUANTAS filas
    // tiene un parto. Va por su propia puerta para que editarParto_ conserve
    // intacta su garantia de no mover nunca un renglon.
    if (payload.accion === 'cambiar_sexo') {
      return cambiarSexo_(payload, auth);
    }

    // Rechazar un parto: lo anula en la planilla. Solo admin.
    if (payload.accion === 'anular_parto') {
      return anularParto_(payload, auth);
    }

    if (!payload.uuid) return json_({ ok: false, error: 'falta uuid' });

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(LOCK_MS)) return json_({ ok: false, error: 'ocupado, reintentar' });

    try {
      var ss = SpreadsheetApp.openById(SS_ID);
      var log = ss.getSheetByName(HOJA_LOG);

      // Idempotencia: si el uuid ya entro, no se escribe de nuevo.
      // Es lo que hace segura la cola de reintentos de la tablet.
      // Un alta RECHAZADA no entro: la tablet la corrige y la reenvia con el
      // mismo uuid, y eso tiene que escribir (7/10, vaca 1576: el rechazo
      // reservaba el uuid, el reenvio volvia duplicado sin filas y la tablet
      // lo daba por subido).
      if (uuidEscrito_(log, payload.uuid)) {
        return json_({ ok: true, duplicado: true, uuid: payload.uuid });
      }

      if (!esquemaOk_(ss)) return json_({ ok: false, error: SIN_MIGRAR });

      var listas = leerMaestro_(ss);
      var errores = validar_(payload, listas);
      if (errores.length) {
        log.appendRow([payload.uuid, new Date(), JSON.stringify(payload), 0,
                       'rechazado: ' + errores.join(' | '), auth.email]);
        return json_({ ok: false, error: 'validacion', detalles: errores });
      }

      // Se reclama el uuid en _log ANTES de escribir el formato: si algo falla
      // en el medio, el dato crudo quedo guardado y el renglon es diagnosticable.
      log.appendRow([payload.uuid, new Date(), JSON.stringify(payload), 0, 'recibido', auth.email]);
      var filaLog = log.getLastRow();

      var filas = construirFilas_(ss, payload);
      var hoja = hojaRegistros_(ss);
      hoja.getRange(hoja.getLastRow() + 1, 1, filas.length, filas[0].length).setValues(filas);

      log.getRange(filaLog, 4, 1, 2).setValues([[filas.length, 'ok']]);
      // Esta vaca acaba de parir: lo que diga el cache sobre su calostro quedo viejo.
      try { CacheService.getScriptCache().remove('cal_' + str_(payload.id_vaca)); } catch (e) {}
      actualizarDC_(ss);

      return json_({
        ok: true,
        uuid: payload.uuid,
        id_parto: filas[0][COL.id_parto],
        filas_escritas: filas.length
      });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    var ss = SpreadsheetApp.openById(SS_ID);

    if (p.action === 'ping') {
      return json_({ ok: true, version: VERSION, hoja: ss.getName(),
                     ts: new Date().toISOString() });
    }

    /* El backend escribe por posicion. Si alguien inserta o mueve una columna,
       sigue escribiendo donde estaba y corrompe en silencio hasta que alguien
       lo nota a ojo. Esto lo hace detectable desde verificar.sh. */
    if (p.action === 'esquema') {
      var a0 = autorizar_(p);
      if (!a0.ok) return json_({ ok: false, error: a0.error });
      return json_(esquema_(ss));
    }

    // Camino para scripts (verificar.sh, crons). El navegador usa POST, para no
    // dejar el ID token escrito en la URL.
    if (p.action === 'maestro') {
      var a1 = autorizar_(p);
      if (!a1.ok) return json_({ ok: false, error: a1.error });
      return json_({ ok: true, listas: leerMaestro_(ss) });
    }

    if (p.action === 'partos') {
      var a2 = autorizar_(p);
      if (!a2.ok) return json_({ ok: false, error: a2.error });
      return json_({ ok: true, partos: partosDelDia_(ss, p.fecha, p.todos === '1' || p.todos === 'true') });
    }

    if (p.action === 'calostro') {
      var a3 = autorizar_(p);
      if (!a3.ok) return json_({ ok: false, error: a3.error });
      return json_(consultaCalostro_(ss, p.vaca));
    }

    return json_({ ok: false, error: 'action desconocida' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

/* ------------------------------------------------------------------ */
/* Armado de filas                                                     */
/* ------------------------------------------------------------------ */

/**
 * El calostro de la MADRE es del parto: lo produjo la vaca, no la cria. Se
 * acepta arriba (formato r6) y, si no viene, en la primera cria (formato r5),
 * para que una tablet que todavia no actualizo el service worker siga entrando.
 */
function calostroMadre_(p) {
  var arriba = p.calostro || {};
  if (arriba.calidad_sin_mejorar !== undefined || arriba.mejorado !== undefined) return arriba;
  var t = (p.terneros || []).filter(function (x) { return x && x.vive !== false; })[0];
  return (t && t.calostro) || {};
}

/**
 * Un parto -> una fila POR TERNERO. Parto simple = 1 fila. Mellizos = 2 filas
 * con el mismo ID Parto y Cria 1/2 y 2/2.
 *
 * Cada cria lleva SU sexo, SU estado y SU calostro suministrado (O-R): con el
 * codigo 8 (M+M o M+H) no habia forma de saber que fue cada una, ni de anotar
 * que a cada ternero se le dio un calostro distinto. Lo que produjo la madre
 * (J-M) es del parto y se repite igual en las dos filas.
 */
function construirFilas_(ss, p) {
  var tz = ss.getSpreadsheetTimeZone();
  var fecha = parseFecha_(p.fecha_parto);
  var aborto = esAborto_(p.tipo_parto);
  var partoMuerto = esMuerto_(p.sexo) || aborto;
  var idParto = idParto_(tz, fecha, p.id_vaca, p.uuid);
  // La marca de carga viene de la tablet, del momento en que se apreto Guardar.
  // Solo se pone la del servidor si el payload no la trae (formato muy viejo).
  var cargadoEn = p.cargado_en ? new Date(p.cargado_en) : new Date();
  var madre = calostroMadre_(p);
  var ltsMadre = ltsMadre_(p);

  // Un parto muerto (4 o 7) da una fila; con aborto, una por cria cargada (1 o 2).
  var terneros;
  if (aborto) {
    // Aborto: una fila por cria muerta que cargo la tablet (1 o 2), con su raza.
    terneros = p.terneros && p.terneros.length ? p.terneros : [null];
  } else if (partoMuerto) {
    terneros = [(p.terneros || [])[0] || null];
  } else {
    terneros = p.terneros && p.terneros.length ? p.terneros : [null];
  }

  // Un mellizo con una cria viva y otra muerta sigue como siempre: la muerta va toda en ---.
  var todasMuertas = !partoMuerto && terneros.every(function (t) { return t && t.vive === false; });

  return terneros.map(function (t, i) {
    var muerto = partoMuerto || !t || t.vive === false;
    var cal = (t && t.calostro) || {};

    // Cria muerta: el formato lleva '---' de G a R, igual que se hacia a mano.
    // La unica excepcion es la raza en un aborto, que se carga aunque la cria
    // no tenga nada mas.
    var bloque;
    if (muerto) {
      bloque = repetir_(VACIO, BLOQUE_CRIA_HASTA - BLOQUE_CRIA_DESDE + 1);
      if (aborto && t && t.raza) bloque[COL.raza - BLOQUE_CRIA_DESDE] = str_(t.raza);
      // Con el codigo 8 las dos crias pueden nacer muertas, pero el calostro sigue
      // siendo de la madre (la vaca lo produjo): se guarda en las dos filas.
      if (!partoMuerto && todasMuertas) {
        var enBloque = function (k) { return COL[k] - BLOQUE_CRIA_DESDE; };
        bloque[enBloque('calidad_sin_mejorar')] = str_(madre.calidad_sin_mejorar);
        bloque[enBloque('mejorado')] = str_(madre.mejorado);
        bloque[enBloque('calidad_mejorado')] = str_(madre.calidad_mejorado || VACIO);
        bloque[enBloque('lts_madre')] = num_(ltsMadre);
        // N (Calostro Mejorado) es lo que TOMO la cria: una muerta no tomo nada y queda en '---'.
      }
    } else {
      bloque = [
        str_(t.id_ternero), str_(t.raza), num_(t.peso),
        str_(madre.calidad_sin_mejorar), str_(madre.mejorado),
        str_(madre.calidad_mejorado || VACIO), num_(ltsMadre),
        // N: si lo que tomo el ternero estaba mejorado. Provisorio: con la propia
        // madre es su K; con otra vaca queda vacio y lo completa reconstruirDC_,
        // que corre enseguida y mira el parto de la donante (mejoradoTernero_).
        origenCalostro_(p, cal) === ORIGEN_PROPIA ? str_(madre.mejorado) : '',
        str_(origenCalostro_(p, cal)), str_(idOrigen_(p, cal)),
        str_(calidadTernero_(madre, cal)), num_(cal.lts_ternero)
      ];
    }

    return [
      str_(p.operario), str_(p.id_vaca), fecha, str_(p.hora_nacimiento),
      str_(p.tipo_parto), str_(p.sexo)
    ].concat(bloque).concat([
      // El rodeo no se carga en la tablet: la columna T queda vacia y la escribe
      // Nahuel desde 'Datos Carga DC'. Vacio se lee como "falta asignar", que es
      // el estado real; '---' no sirve porque en G-R ya significa "cria muerta"
      // y sumarle un segundo sentido lo vuelve ambiguo.
      destinoColumnas_(p.tambo).tambo, destinoColumnas_(p.tambo).rodeo,
      // Caravana SENASA (U): '---' en cria muerta como el bloque G-R; vacia si
      // el payload no la trae (partos viejos o cola anterior a la app v15).
      muerto ? VACIO : str_(t.caravana_senasa || ''),
      str_(p.notas),
      sexoCria_(p, t), muerto ? 'Muerto' : 'Vivo',
      idParto, (i + 1) + '/' + terneros.length, str_(p.uuid), cargadoEn,
      str_(p.dispositivo), '', false
    ]);
  });
}

/** El numero de cria ES la posicion dentro del parto: se cuenta, no se copia. */
function criaDe_(v, porParto, vistas) {
  var u = str_(v[23]);
  vistas[u] = (vistas[u] || 0) + 1;
  return vistas[u] + '/' + (porParto[u] || 1);
}

function rango_(n) {
  var out = [];
  for (var i = 0; i < n; i++) out.push(i);
  return out;
}

function repetir_(v, n) {
  var out = [];
  for (var i = 0; i < n; i++) out.push(v);
  return out;
}

/** De donde salio el calostro de esta cria. Sin dato, se asume la propia madre. */
function origenCalostro_(p, cal) {
  if (cal.origen) return cal.origen;
  // Formato r5: solo venia el ID de la vaca origen. Si es la misma que pario,
  // era su propia madre; si es otra, era de otra vaca.
  if (cal.id_vaca_origen && String(cal.id_vaca_origen) !== String(p.id_vaca)) return ORIGEN_OTRA;
  return ORIGEN_PROPIA;
}

/** Con 'Propia madre' el ID sale solo del parto: no se le pide al operario. */
function idOrigen_(p, cal) {
  if (origenCalostro_(p, cal) === ORIGEN_PROPIA) return p.id_vaca;
  return cal.id_vaca_origen;
}

/** Los Brix de lo que efectivamente tomo el ternero. */
function calidadTernero_(madre, cal) {
  if (cal.calidad_ternero !== undefined && cal.calidad_ternero !== '') return cal.calidad_ternero;
  // Sin dato (formato r5, o calostro de la propia madre): es lo que produjo la
  // madre, mejorado si se mejoro.
  if (String(madre.mejorado) === 'Si' && madre.calidad_mejorado &&
      String(madre.calidad_mejorado) !== VACIO) return madre.calidad_mejorado;
  return madre.calidad_sin_mejorar;
}

/* ------------------------------------------------------------------ */
/* Edicion                                                             */
/* ------------------------------------------------------------------ */

/* Como se escribe cada campo editable. Espeja lo que hace construirFilas_:
 * si el alta guarda el peso como numero, la correccion tambien, o la misma
 * columna termina con numeros y textos mezclados. */
var FORMATO_CAMPO = {
  peso: num_, lts_ternero: num_, lts_madre: num_,
  calidad_sin_mejorar: str_, mejorado: str_, calidad_mejorado: str_,
  origen_calostro: str_, id_vaca_origen: str_, calidad_ternero: str_, tambo: str_,
  // Solo admin. La fecha entra como Date real, igual que en el alta.
  operario: str_, id_vaca: str_, fecha_parto: parseFecha_, hora_nacimiento: str_,
  tipo_parto: str_, notas: str_, id_ternero: str_, raza: str_, caravana_senasa: str_
};

/** Misma formula que el alta: yyyyMMdd-vaca-4 del uuid. Se recalcula si un admin cambia fecha o vaca. */
function idParto_(tz, fecha, idVaca, uuid) {
  return Utilities.formatDate(fecha, tz, 'yyyyMMdd') + '-' + idVaca + '-' +
         String(uuid).replace(/-/g, '').substring(0, 4);
}

/**
 * Corrige un parto ya escrito, sin agregar ni borrar filas: se pisan celdas de
 * renglones que ya existen. Mellizos son dos filas con el mismo uuid y se tocan
 * las dos — el peso y el calostro son de cada cria, pero los litros que produjo
 * la madre y el tambo son del parto y van iguales en las dos.
 *
 * El renglon original de _log no se toca nunca: cada correccion suma su propio
 * renglon con el uuid, quien la hizo y que cambio. La hoja sigue siendo
 * append-only, que es lo que hace que se pueda reconstruir que paso.
 */
function editarParto_(p, auth) {
  if (!p.uuid) return json_({ ok: false, error: 'falta uuid' });

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_MS)) return json_({ ok: false, error: 'ocupado, reintentar' });

  try {
    var ss = SpreadsheetApp.openById(SS_ID);
    if (!esquemaOk_(ss)) return json_({ ok: false, error: SIN_MIGRAR });
    var hoja = hojaRegistros_(ss);
    var tz = ss.getSpreadsheetTimeZone();

    var filas = filasActivas_(filasDeUuid_(hoja, p.uuid));
    if (!filas.length) return json_({ ok: false, error: 'no existe el parto ' + p.uuid });

    // Editar todo es de las PERSONAS en ADMINS. El token de scripts es admin
    // para leer, pero corrige como un operario: verificar.sh prueba esas reglas.
    var admin = !!auth.admin && auth.via !== 'token';
    // La ventana es lo cargado HOY, no la fecha del parto: un parto de ayer
    // cargado esta manana todavia se corrige, y uno cargado ayer ya no.
    // Un admin corrige cualquier parto, de cualquier fecha.
    if (!admin && !cargadoHoy_(filas[0].datos[COL.cargado_en], tz)) {
      // Como 'validacion': reintentar no lo arregla, y la tablet lo marca
      // para revisar en vez de contarlo como servidor caido y frenar la cola.
      return json_({ ok: false, error: 'validacion', detalles: [FUERA_DE_VENTANA] });
    }

    var terneros = p.terneros || [];
    if (terneros.length && terneros.length !== filas.length) {
      return json_({ ok: false, error: 'el parto tiene ' + filas.length +
                     ' cria(s) y vinieron ' + terneros.length });
    }

    var listas = leerMaestro_(ss);
    var err = [];
    var cambios = [];

    // Un admin puede llevar el parto a cualquier fecha pasada, pero no a una
    // futura: nacer mañana no es una correccion, es un error de tipeo.
    if (admin && p.fecha_parto !== undefined && parseFecha_(p.fecha_parto)) {
      var hoyCero = new Date(); hoyCero.setHours(0, 0, 0, 0);
      if (parseFecha_(p.fecha_parto) > hoyCero) {
        err.push('fecha_parto en el futuro: ' + p.fecha_parto);
      }
    }

    filas.forEach(function (f, i) {
      var pre = filas.length > 1 ? 'cria ' + (i + 1) + ': ' : '';
      // Una cria muerta lleva '---' de G a R, igual que se hacia a mano.
      var muerta = String(f.datos[COL.estado_cria]) === 'Muerto';
      var madre = calostroMadre_(p);

      // El tambo (R) es del parto y esta fuera de ese bloque: se corrige siempre.
      // El corral de rechazos tambien se corrige con la regla del alta: solo un aborto.
      if (String(p.tambo) === CORRAL_RECHAZOS && !esAborto_(f.datos[COL.tipo_parto])) {
        err.push(pre + '"' + CORRAL_RECHAZOS + '" solo con ' + TIPO_ABORTO);
      }
      if (p.tambo === undefined || p.tambo === null) {
        // No vino destino: no se toca.
      } else if (String(p.tambo) === '') {
        anotarCambio_(cambios, err, listas, f, EDITABLE_PARTO.tambo, 'tambo', p.tambo, '');
      } else {
        // 19 - Rechazos no esta en Tambo Vaca de Maestro: lo valida la regla de aborto.
        if (String(p.tambo) !== CORRAL_RECHAZOS) enLista_(err, listas, 'tambo', p.tambo, pre);
        var dest = destinoColumnas_(p.tambo);
        if (str_(f.datos[COL.tambo]) !== dest.tambo) {
          cambios.push({ fila: f.fila, col: COL.tambo, campo: 'tambo', de: f.datos[COL.tambo], a: dest.tambo });
        }
        // Rodeo solo se toca al entrar o salir del 19 - Rechazos: lo de Nahuel queda.
        var rodeoAhora = str_(f.datos[COL.rodeo]);
        if (dest.rodeo !== rodeoAhora && (dest.rodeo === CORRAL_RECHAZOS || rodeoAhora === CORRAL_RECHAZOS)) {
          cambios.push({ fila: f.fila, col: COL.rodeo, campo: 'rodeo', de: f.datos[COL.rodeo], a: dest.rodeo,
                         clave: str_(f.datos[COL.uuid]) + '|' + str_(f.datos[COL.cria]) });
        }
      }

      // Identidad del parto: solo admin. Para un operario se ignora lo que
      // venga (la tablet manda operario e id_vaca siempre), salvo que intente
      // cambiarlo de verdad: ahi se le dice quien puede.
      Object.keys(EDITABLE_ADMIN_PARTO).forEach(function (clave) {
        if (admin) {
          anotarCambio_(cambios, err, listas, f, EDITABLE_ADMIN_PARTO[clave], clave, p[clave], '');
        } else if (clave !== 'operario' && p[clave] !== undefined && p[clave] !== null &&
                   String(p[clave]) !== String(f.datos[EDITABLE_ADMIN_PARTO[clave]]) &&
                   !(clave === 'fecha_parto' && sonMismaFecha_(p[clave], f.datos[COL.fecha], tz))) {
          err.push('solo un admin cambia ' + clave);
        }
      });

      // El calostro de la madre tambien es del parto, pero vive DENTRO del
      // bloque G-R. Escribirlo en una fila de cria muerta dejaria valores
      // sueltos en el medio de los '---'.
      var deMadre = { lts_madre: p.lts_madre };
      Object.keys(EDITABLE_PARTO_EN_BLOQUE).forEach(function (clave) {
        if (clave !== 'lts_madre') deMadre[clave] = madre[clave];
      });
      // Un parto muerto (4, 7, Gemelos) o un aborto no tiene calostro: va todo en ---.
      // Con el codigo 8 el calostro es de la madre aunque las crias esten muertas.
      var sinMadre = esMuerto_(f.datos[COL.sexo]) || esAborto_(f.datos[COL.tipo_parto]) ||
                     (muerta && !filas.every(function (x) { return String(x.datos[COL.estado_cria]) === 'Muerto'; }));
      if (sinMadre) {
        if (Object.keys(deMadre).some(function (k) { return deMadre[k] !== undefined; })) {
          err.push(pre + 'cria muerta: de G a R va todo en ' + VACIO);
        }
      } else {
        Object.keys(EDITABLE_PARTO_EN_BLOQUE).forEach(function (clave) {
          anotarCambio_(cambios, err, listas, f, EDITABLE_PARTO_EN_BLOQUE[clave],
                        clave, deMadre[clave], '');
        });

        // La columna L solo se habilita con Mejorado = Si. Se mira el resultado
        // final, no lo que vino: se puede estar cambiando uno solo de los dos.
        // Va aca, y no mas abajo, porque es del parto: abajo hay un return que
        // corta cuando esta cria no trae datos propios.
        var mejorado = resultanteParto_(f, madre, 'mejorado', COL.mejorado);
        var calidad = resultanteParto_(f, madre, 'calidad_mejorado', COL.calidad_mejorado);
        var sinMejorar = resultanteParto_(f, madre, 'calidad_sin_mejorar',
                                          COL.calidad_sin_mejorar);
        if (String(sinMejorar) === SIN_CALOSTRO && String(mejorado) === 'Si') {
          err.push(pre + 'calidad ' + SIN_CALOSTRO + ' es "sin calostro": no hay nada que mejorar');
        }
        if (String(mejorado) === 'Si' && (!calidad || String(calidad) === VACIO)) {
          err.push(pre + 'mejorado=Si pero calidad_mejorado vacia');
        }
        if (String(mejorado) !== 'Si' && calidad && String(calidad) !== VACIO) {
          err.push(pre + 'calidad_mejorado cargada con mejorado=' + mejorado);
        }
      }

      var t = terneros[i];

      // Si el estado de la cria esta mal, el codigo del parto tambien, y el
      // codigo no es editable: eso lo corrige Nahuel en la planilla.
      if (muerta) {
        if (t && tocaAlgo_(t)) err.push(pre + 'esta marcada muerta: no lleva peso ni calostro');
        return;
      }
      if (!t) return;

      // El peso solo lo corrige quien cargo el parto. Es un recordatorio de
      // quien se hizo cargo del animal, no un control de acceso: el operario se
      // elige de una lista en la tablet y nadie prueba que sea quien dice ser.
      //
      // Se mira si el peso CAMBIA, no si vino en el payload: la tablet manda el
      // parto entero al corregir cualquier cosa, y reenviar el mismo peso no es
      // pesar. Si no, corregir el calostro quedaria bloqueado para todos menos
      // uno, sin motivo.
      if (!admin && t.peso !== undefined && String(f.datos[COL.peso]) !== String(num_(t.peso)) &&
          String(p.operario) !== String(f.datos[COL.operario])) {
        err.push(pre + 'el peso lo carga ' + f.datos[COL.operario] + ', que fue quien cargo el parto');
      }

      // Caravana y raza de la cria: solo admin (para el operario se desbloquean
      // unicamente con un cambio de sexo, que va por cambiar_sexo).
      Object.keys(EDITABLE_ADMIN_CRIA).forEach(function (clave) {
        if (admin) anotarCambio_(cambios, err, listas, f, EDITABLE_ADMIN_CRIA[clave], clave, t[clave], pre);
        else if (t[clave] !== undefined && t[clave] !== null && String(t[clave]) !== String(f.datos[EDITABLE_ADMIN_CRIA[clave]])) {
          err.push(pre + 'solo un admin cambia ' + clave);
        }
      });

      var cal = t.calostro || {};
      Object.keys(EDITABLE_CRIA).forEach(function (clave) {
        var valor = clave === 'peso' ? t.peso
                  : clave === 'caravana_senasa' ? t.caravana_senasa
                  : clave === 'origen_calostro' ? cal.origen
                  : clave === 'id_vaca_origen' ? idOrigenEditado_(p, f, cal)
                  : cal[clave];
        anotarCambio_(cambios, err, listas, f, EDITABLE_CRIA[clave], clave, valor, pre);
      });
    });

    var log = ss.getSheetByName(HOJA_LOG);
    if (err.length) {
      log.appendRow([p.uuid, new Date(), JSON.stringify(p), 0,
                     'edicion rechazada: ' + err.join(' | '), auth.email]);
      return json_({ ok: false, error: 'validacion', detalles: err });
    }
    if (!cambios.length) return json_({ ok: true, uuid: p.uuid, cambios: 0 });

    // Calostro Mejorado (N) no se toca aca: lo recalcula reconstruirDC_ al final.
    // Corregir el Mejorado (K) de una vaca, o el origen de lo que tomo un ternero,
    // puede cambiar la N de terneros de OTROS partos (los que tomaron de ella).

    // Fecha o vaca nuevas: el ID Parto (Y) se recalcula en todas las filas del uuid.
    var cambiaId = cambios.some(function (c) { return c.campo === 'fecha_parto' || c.campo === 'id_vaca'; });
    if (cambiaId) {
      var fechaFinal = parseFecha_(p.fecha_parto) || filas[0].datos[COL.fecha];
      var vacaFinal = p.id_vaca !== undefined && p.id_vaca !== '' ? str_(p.id_vaca) : str_(filas[0].datos[COL.id_vaca]);
      var idNuevo = idParto_(tz, fechaFinal, vacaFinal, p.uuid);
      filas.forEach(function (f) {
        if (String(f.datos[COL.id_parto]) !== idNuevo) {
          cambios.push({ fila: f.fila, col: COL.id_parto, campo: 'id_parto', de: f.datos[COL.id_parto], a: idNuevo });
        }
      });
    }

    // Se escribe celda por celda a proposito: reescribir la fila entera pisaria
    // tambien el rodeo que Nahuel carga a mano en la columna R.
    cambios.forEach(function (c) {
      hoja.getRange(c.fila, c.col + 1, 1, 1).setValues([[c.a]]);
      // El rodeo que vale en Datos Carga DC manda sobre Registros: se actualiza tambien alli.
      if (c.campo === 'rodeo') rodeoEnVista_(ss, c.clave, c.a);
    });

    log.appendRow([p.uuid, new Date(), JSON.stringify(cambios), cambios.length,
                   'editado por ' + str_(p.operario) + (admin ? ' (admin ' + auth.email + ')' : ''), auth.email]);
    actualizarDC_(ss);

    return json_({ ok: true, uuid: p.uuid, cambios: cambios.length, detalle: cambios });
  } finally {
    lock.releaseLock();
  }
}

/** Valida un valor nuevo y, si de verdad cambia, lo anota para escribir. */
function anotarCambio_(cambios, err, listas, f, col, clave, valor, pre) {
  if (valor === undefined || valor === null) return;      // no vino: no se toca
  if (valor === '' && clave !== 'notas') {                 // las notas si se pueden vaciar
    // Reenviar vacio algo que ya estaba vacio no es borrar nada: la tablet
    // manda el parto entero, y hay campos que son opcionales desde el alta
    // (la vaca que provee el calostro, por ejemplo).
    if (String(f.datos[col]) === '') return;
    err.push(pre + clave + ' no puede quedar vacio');     // borrar si es otra cosa
    return;
  }
  enLista_(err, listas, clave, valor, pre);
  if (clave === 'caravana_senasa' && !/^\d{6}$/.test(String(valor).trim())) {
    err.push(pre + 'caravana SENASA invalida: son 6 digitos, vino "' + valor + '"');
    return;
  }

  var nuevo = (FORMATO_CAMPO[clave] || str_)(valor);
  if (clave === 'fecha_parto' && !nuevo) { err.push(pre + 'fecha_parto invalida: ' + valor); return; }
  if (String(f.datos[col]) === String(nuevo)) return;     // ya vale eso
  cambios.push({ fila: f.fila, col: col, campo: clave, de: f.datos[col], a: nuevo });
}

/** El valor que va a quedar: el que vino, o el que ya estaba si no vino. */
function resultanteParto_(f, madre, clave, col) {
  var v = madre[clave];
  return v === undefined || v === null ? f.datos[col] : v;
}

/* Con 'Propia madre' el ID de origen no lo elige el operario: es la vaca que
 * pario. Si no, quedaria libre poner cualquier numero y marcarlo como propio. */
function idOrigenEditado_(p, f, cal) {
  var origen = cal.origen === undefined ? f.datos[COL.origen_calostro] : cal.origen;
  if (String(origen) === ORIGEN_PROPIA) return p.id_vaca || f.datos[COL.id_vaca];
  return cal.id_vaca_origen;
}

/**
 * Rechazar un parto (admin): marca Anulada = Si en todas sus filas. No se borra
 * la fila: borrar es lo que deja fantasmas en las tablets (una correccion sobre
 * algo que ya no existe) y rompe la idempotencia por uuid. Anulado, el parto
 * deja de contar, de listarse y de ir a Datos Carga DC, y queda quien lo hizo.
 */
function anularParto_(p, auth) {
  if (!p.uuid) return json_({ ok: false, error: 'falta uuid' });
  if (!(auth.admin && auth.via !== 'token')) {
    return json_({ ok: false, error: 'solo un admin rechaza un parto' });
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_MS)) return json_({ ok: false, error: 'ocupado, reintentar' });
  try {
    var ss = SpreadsheetApp.openById(SS_ID);
    if (!esquemaOk_(ss)) return json_({ ok: false, error: SIN_MIGRAR });
    var hoja = hojaRegistros_(ss);
    var todas = filasDeUuid_(hoja, p.uuid);
    if (!todas.length) return json_({ ok: false, error: 'no existe el parto ' + p.uuid });
    var activas = filasActivas_(todas);
    // Ya anulado: es un reintento, no un error.
    if (!activas.length) return json_({ ok: true, uuid: p.uuid, anuladas: 0, ya_estaba: true });

    activas.forEach(function (f) { hoja.getRange(f.fila, COL.anulada + 1).setValue('Si'); });
    ss.getSheetByName(HOJA_LOG).appendRow([p.uuid, new Date(),
      JSON.stringify({ motivo: str_(p.motivo), filas: activas.map(function (f) { return f.fila; }) }),
      activas.length, 'anulado por admin', auth.email]);
    actualizarDC_(ss);
    return json_({ ok: true, uuid: p.uuid, anuladas: activas.length });
  } finally {
    lock.releaseLock();
  }
}

function tocaAlgo_(t) {
  if (t.peso !== undefined || t.caravana_senasa !== undefined) return true;
  var cal = t.calostro || {};
  return Object.keys(cal).some(function (k) { return cal[k] !== undefined; });
}

/**
 * Cambiar el codigo de sexo de un parto ya escrito.
 *
 * Es la unica operacion que cambia CUANTAS filas tiene un parto, y por eso no
 * entra por 'editar': ahi la garantia es que nunca se agrega ni se mueve un
 * renglon, y vale la pena conservarla entera.
 *
 * El payload describe el ESTADO FINAL completo del parto, no un diff: aplicarlo
 * dos veces converge al mismo resultado. Y trae su propio op_uuid, porque la
 * cola de la tablet reintenta a ciegas ante un error de red y un reintento que
 * agregue otra cria seria un desastre silencioso.
 *
 * Una cria que sobra NO se borra: se anula. Borrar es irreversible y esto se
 * hace con el animal delante. La fila queda con G-R en '---' y Anulada = Si,
 * fuera de la vista de DairyComp, y su contenido anterior entero en _log.
 * Si el parto vuelve a ser doble, esa misma fila se reutiliza.
 */
function cambiarSexo_(p, auth) {
  if (!p.uuid) return json_({ ok: false, error: 'falta uuid' });
  if (!p.op_uuid) return json_({ ok: false, error: 'falta op_uuid' });

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_MS)) return json_({ ok: false, error: 'ocupado, reintentar' });

  try {
    var ss = SpreadsheetApp.openById(SS_ID);
    if (!esquemaOk_(ss)) return json_({ ok: false, error: SIN_MIGRAR });
    var hoja = hojaRegistros_(ss);
    var log = ss.getSheetByName(HOJA_LOG);
    var tz = ss.getSpreadsheetTimeZone();

    if (buscarUuid_(log, p.op_uuid)) {
      return json_({ ok: true, duplicado: true, uuid: p.uuid });
    }

    var filas = filasDeUuid_(hoja, p.uuid).sort(function (a, b) { return a.fila - b.fila; });
    if (!filas.length) return json_({ ok: false, error: 'no existe el parto ' + p.uuid });

    var admin = !!auth.admin && auth.via !== 'token';
    if (!admin && !cargadoHoy_(filas[0].datos[COL.cargado_en], tz)) {
      // Como 'validacion': reintentar no lo arregla, y la tablet lo marca
      // para revisar en vez de contarlo como servidor caido y frenar la cola.
      return json_({ ok: false, error: 'validacion', detalles: [FUERA_DE_VENTANA] });
    }
    // La identidad solo la cambia un admin; para los demas sale de la fila.
    var idDe = function (clave, col, fmt) {
      return (admin && p[clave] !== undefined && p[clave] !== '') ? (fmt || str_)(p[clave]) : (fmt || str_)(base[col]);
    };

    /* El parto entero, como va a quedar. Lo que este cambio no decide sale de
       la fila que ya existe, y asi se valida con las MISMAS reglas del alta en
       vez de con una copia que se desincroniza. */
    var base = filas[0].datos;
    var completo = {
      uuid: p.uuid,
      operario: str_(p.operario) || str_(base[COL.operario]),
      id_vaca: idDe('id_vaca', COL.id_vaca),
      fecha_parto: (admin && parseFecha_(p.fecha_parto)) ? str_(p.fecha_parto)
                   : Utilities.formatDate(base[COL.fecha], tz, 'yyyy-MM-dd'),
      hora_nacimiento: idDe('hora_nacimiento', COL.hora),
      tipo_parto: idDe('tipo_parto', COL.tipo_parto),
      sexo: str_(p.sexo),
      lts_madre: p.lts_madre !== undefined ? p.lts_madre : base[COL.lts_madre],
      calostro: p.calostro || {
        calidad_sin_mejorar: str_(base[COL.calidad_sin_mejorar]),
        mejorado: str_(base[COL.mejorado]),
        calidad_mejorado: str_(base[COL.calidad_mejorado])
      },
      terneros: p.terneros || [],
      tambo: p.tambo !== undefined ? str_(p.tambo) : tamboDe_(base),
      notas: (admin && p.notas !== undefined) ? str_(p.notas) : str_(base[COL.notas]),
      cargado_en: base[COL.cargado_en],
      dispositivo: str_(base[COL.dispositivo])
    };

    var listas = leerMaestro_(ss);
    var err = validar_(completo, listas);
    if (err.length) {
      log.appendRow([p.op_uuid, new Date(), JSON.stringify(p), 0,
                     'cambio de sexo rechazado: ' + err.join(' | '), auth.email]);
      return json_({ ok: false, error: 'validacion', detalles: err });
    }

    var nuevas = construirFilas_(ss, completo);

    // Se reclama el op_uuid ANTES de tocar la hoja: si algo falla en el medio,
    // el reintento lo ve reclamado y no vuelve a agregar filas.
    log.appendRow([p.op_uuid, new Date(), JSON.stringify(p), 0, 'recibido', auth.email]);
    var filaLog = log.getLastRow();

    var activas = filas.filter(function (f) { return !esAnulada_(f); });
    var dormidas = filas.filter(esAnulada_);
    var destino = activas.slice();
    var revividas = 0, agregadas = 0;

    // Primero se reutiliza lo que ya existe anulado: mejor que insertar de nuevo.
    while (destino.length < nuevas.length && dormidas.length) {
      destino.push(dormidas.shift());
      revividas++;
    }
    var ultima = filas[filas.length - 1].fila;
    while (destino.length < nuevas.length) {
      // Insertar corre hacia abajo lo que sigue, con su rodeo incluido: Sheets
      // mueve los valores junto con la fila, no se corrompe nada.
      hoja.insertRowAfter(ultima);
      ultima++;
      destino.push({ fila: ultima, datos: repetir_('', ANCHO_FILA), nueva: true });
      agregadas++;
    }
    var sobran = destino.splice(nuevas.length);

    destino.forEach(function (d, i) {
      var fila = nuevas[i].slice();
      if (!d.nueva) {
        // El rodeo lo carga Nahuel y el tilde de DC tambien: no los decide esto.
        fila[COL.rodeo] = d.datos[COL.rodeo];
        fila[COL.cargado_dc] = d.datos[COL.cargado_dc];
      }
      fila[COL.anulada] = '';
      hoja.getRange(d.fila, 1, 1, ANCHO_FILA).setValues([fila]);
    });

    sobran.forEach(function (d) {
      log.appendRow([p.uuid, new Date(), JSON.stringify(d.datos), -1,
                     'cria anulada por cambio de sexo', auth.email]);
      var fila = d.datos.slice();
      for (var c = BLOQUE_CRIA_DESDE; c <= BLOQUE_CRIA_HASTA; c++) fila[c] = VACIO;
      fila[COL.cria] = 'anulada';
      fila[COL.anulada] = 'Si';
      hoja.getRange(d.fila, 1, 1, ANCHO_FILA).setValues([fila]);
    });

    log.getRange(filaLog, 4, 1, 2).setValues([[destino.length,
      'sexo cambiado a "' + str_(p.sexo) + '" por ' + str_(p.operario)]]);
    try { CacheService.getScriptCache().remove('cal_' + str_(completo.id_vaca)); } catch (e) {}
    actualizarDC_(ss);

    return json_({ ok: true, uuid: p.uuid, sexo: str_(p.sexo), filas: destino.length,
                   agregadas: agregadas, revividas: revividas, anuladas: sobran.length });
  } finally {
    lock.releaseLock();
  }
}

var esAnulada_ = function (f) { return String(f.datos[COL.anulada]) === 'Si'; };

/** Dos fechas (texto o Date) son el mismo dia calendario. */
function sonMismaFecha_(a, b, tz) {
  var da = a instanceof Date ? a : parseFecha_(a);
  var db = b instanceof Date ? b : parseFecha_(b);
  if (!da || !db) return false;
  return Utilities.formatDate(da, tz, 'yyyy-MM-dd') === Utilities.formatDate(db, tz, 'yyyy-MM-dd');
}

/**
 * Reconstruye el parto con las claves del payload de la tablet a partir de
 * sus filas activas (una por cria). Es el inverso de construirFilas_.
 */
function partoDesdeFilas_(filas, tz) {
  var ordenadas = filas.slice().sort(function (a, b) { return a.fila - b.fila; });
  var base = ordenadas[0].datos;
  // Un aborto con sexo muerto trae sus crias (con la raza): no es parto sin crias.
  var partoMuerto = esMuerto_(base[COL.sexo]) && !esAborto_(base[COL.tipo_parto]);
  var vacio = function (v) { return v === '' || v === null || v === undefined || String(v) === VACIO; };
  var terneros = partoMuerto ? [] : ordenadas.map(function (f) {
    var d = f.datos;
    var muerta = String(d[COL.estado_cria]) === 'Muerto';
    if (muerta) return {
      id_ternero: '', raza: vacio(d[COL.raza]) ? '' : str_(d[COL.raza]),
      sexo: vacio(d[COL.sexo_cria]) || str_(d[COL.sexo_cria]) === SEXO_CRIA_DESCONOCIDO ? '' : str_(d[COL.sexo_cria]),
      vive: false
    };
    return {
      id_ternero: str_(d[COL.id_ternero]), raza: str_(d[COL.raza]),
      caravana_senasa: vacio(d[COL.caravana_senasa]) ? '' : str_(d[COL.caravana_senasa]),
      peso: vacio(d[COL.peso]) ? undefined : num_(d[COL.peso]),
      vive: true,
      calostro: {
        origen: str_(d[COL.origen_calostro]), id_vaca_origen: str_(d[COL.id_vaca_origen]),
        calidad_ternero: str_(d[COL.calidad_ternero]),
        lts_ternero: vacio(d[COL.lts_ternero]) ? '' : String(num_(d[COL.lts_ternero]))
      }
    };
  });
  var viva = ordenadas.filter(function (f) { return String(f.datos[COL.estado_cria]) !== 'Muerto'; })[0];
  var m = viva ? viva.datos : base;
  return {
    uuid: str_(base[COL.uuid]),
    operario: str_(base[COL.operario]), id_vaca: str_(base[COL.id_vaca]),
    fecha_parto: base[COL.fecha] instanceof Date ? Utilities.formatDate(base[COL.fecha], tz, 'yyyy-MM-dd') : str_(base[COL.fecha]),
    hora_nacimiento: str_(base[COL.hora]), tipo_parto: str_(base[COL.tipo_parto]), sexo: str_(base[COL.sexo]),
    lts_madre: vacio(m[COL.lts_madre]) ? '' : String(num_(m[COL.lts_madre])),
    calostro: {
      calidad_sin_mejorar: vacio(m[COL.calidad_sin_mejorar]) ? '' : str_(m[COL.calidad_sin_mejorar]),
      mejorado: vacio(m[COL.mejorado]) ? 'No' : str_(m[COL.mejorado]),
      calidad_mejorado: vacio(m[COL.calidad_mejorado]) ? VACIO : str_(m[COL.calidad_mejorado])
    },
    terneros: terneros,
    tambo: tamboDe_(base), rodeo: str_(base[COL.rodeo]), notas: str_(base[COL.notas]),
    cargado_en: base[COL.cargado_en] instanceof Date ? base[COL.cargado_en].toISOString() : str_(base[COL.cargado_en]),
    dispositivo: str_(base[COL.dispositivo]),
    id_parto: str_(base[COL.id_parto])
  };
}
var filasActivas_ = function (filas) { return filas.filter(function (f) { return !esAnulada_(f); }); };

/** Todas las filas de un parto, por uuid (columna X). Mellizos devuelven dos. */
function filasDeUuid_(hoja, uuid) {
  if (hoja.getLastRow() < 2) return [];
  var datos = hoja.getRange(2, 1, hoja.getLastRow() - 1, ANCHO_FILA).getValues();
  var out = [];
  for (var i = 0; i < datos.length; i++) {
    if (String(datos[i][COL.uuid]) === String(uuid)) out.push({ fila: i + 2, datos: datos[i] });
  }
  return out;
}

function cargadoHoy_(v, tz) {
  if (!(v instanceof Date)) return false;
  return Utilities.formatDate(v, tz, 'yyyy-MM-dd') ===
         Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
}

/** Los litros de la madre son del parto. Se acepta arriba o dentro de calostro. */
function ltsMadre_(p) {
  if (p.lts_madre !== undefined && p.lts_madre !== '') return p.lts_madre;
  return (p.calostro || {}).lts_madre;
}

/** El sexo de la cria: el que se cargo, o el que ya implica el codigo del parto. */
function sexoCria_(p, t) {
  // Con aborto el sexo de la cria es opcional: lo que cargo la tablet, o Desconocido.
  if (esAborto_(p.tipo_parto)) return t && t.sexo ? String(t.sexo) : SEXO_CRIA_DESCONOCIDO;
  if (t && t.sexo) return String(t.sexo);
  return SEXO_POR_CODIGO[String(p.sexo).charAt(0)] || '';
}

/* ------------------------------------------------------------------ */
/* Validacion                                                          */
/* ------------------------------------------------------------------ */

/**
 * Valida contra Maestro. Una lista vacia en Maestro = sin restriccion,
 * asi la planilla se puede completar de a poco sin romper la app.
 */
function validar_(p, listas) {
  var err = [];
  var aborto = esAborto_(p.tipo_parto);

  // Con aborto el sexo es opcional: el aborto puede no traer sexo ('---').
  ['operario', 'id_vaca', 'fecha_parto', 'tipo_parto'].concat(aborto ? [] : ['sexo']).forEach(function (campo) {
    if (!p[campo]) err.push('falta ' + campo);
  });
  if (err.length) return err;

  if (!parseFecha_(p.fecha_parto)) err.push('fecha_parto invalida: ' + p.fecha_parto);

  enLista_(err, listas, 'operario', p.operario);
  enLista_(err, listas, 'tipo_parto', p.tipo_parto);
  if (!aborto || (p.sexo && p.sexo !== VACIO)) enLista_(err, listas, 'sexo', p.sexo);
  enLista_(err, listas, 'hora_nacimiento', p.hora_nacimiento);
  if (String(p.tambo) !== CORRAL_RECHAZOS) enLista_(err, listas, 'tambo', p.tambo);
  // El rodeo ya no viaja desde la tablet: no se valida ni se escribe.

  // El corral de rechazos existe solo para el aborto: en un parto normal no
  // tiene sentido, y en la planilla quedaria una vaca de rechazo con un ternero.
  if (String(p.tambo) === CORRAL_RECHAZOS && !aborto) {
    err.push('"' + CORRAL_RECHAZOS + '" solo se elige con ' + TIPO_ABORTO);
  }
  if (aborto) {
    // Aborto: una o dos crias muertas. Cada una lleva raza (obligatoria) y sexo
    // (opcional, Macho o Hembra). El sexo general del parto no se pide.
    var crias = p.terneros || [];
    if (crias.length < 1 || crias.length > 2) {
      err.push('con ' + TIPO_ABORTO + ' cargá 1 o 2 crías (vinieron ' + crias.length + ')');
    }
    crias.forEach(function (t, i) {
      var pre = 'cria ' + (i + 1) + ': ';
      if (!t || !String(t.raza || '').trim()) err.push(pre + 'falta la raza');
      else enLista_(err, listas, 'raza', t.raza, pre);
      if (t && t.sexo && ['Macho', 'Hembra'].indexOf(String(t.sexo)) === -1) {
        err.push(pre + 'sexo invalido: "' + t.sexo + '"');
      }
    });
    return err;
  }

  if (esMuerto_(p.sexo)) return err;

  var terneros = p.terneros || [];
  if (!terneros.length) err.push('cria viva sin datos de ternero');
  // Un codigo de sexo simple no puede traer dos crias.
  if (!esMellizo_(p.sexo) && terneros.length > 1) {
    err.push('sexo "' + p.sexo + '" no es de parto doble pero vinieron ' +
             terneros.length + ' terneros');
  }
  /* El calostro DE LA MADRE es del parto: lo produjo la vaca, no la cria.
     Antes se validaba una vez por cria y en un mellizo se podian cargar dos
     calidades distintas para la misma vaca. */
  var madre = calostroMadre_(p);
  enLista_(err, listas, 'lts_madre', ltsMadre_(p));
  enLista_(err, listas, 'calidad_sin_mejorar', madre.calidad_sin_mejorar);
  enLista_(err, listas, 'mejorado', madre.mejorado);
  if (String(madre.calidad_sin_mejorar) === SIN_CALOSTRO && String(madre.mejorado) === 'Si') {
    err.push('calidad ' + SIN_CALOSTRO + ' es "sin calostro": no hay nada que mejorar');
  }
  if (String(madre.mejorado) === 'Si') {
    enLista_(err, listas, 'calidad_mejorado', madre.calidad_mejorado);
    if (!madre.calidad_mejorado || String(madre.calidad_mejorado) === VACIO) {
      err.push('mejorado=Si pero calidad_mejorado vacia');
    }
  } else if (madre.calidad_mejorado && String(madre.calidad_mejorado) !== VACIO) {
    err.push('calidad_mejorado cargada con mejorado=' + madre.mejorado);
  }

  var ambiguo = String(p.sexo).charAt(0) === '8';   // 8 = M+M o M+H: hay que decir cual

  terneros.forEach(function (t, i) {
    var pre = 'ternero ' + (i + 1) + ': ';
    if (ambiguo && !t.sexo) err.push(pre + 'falta el sexo (el codigo 8 no lo dice)');
    if (t.sexo && ['Macho', 'Hembra'].indexOf(String(t.sexo)) === -1) {
      err.push(pre + 'sexo invalido: "' + t.sexo + '"');
    }
    if (t.vive === false) return;                   // cria muerta: va toda en '---'

    /* Caravana SENASA: 6 digitos exactos. Obligatoria desde la app que la pide
       (formato >= 2). Un payload sin 'formato' es una cola vieja: entra sin
       caravana, porque perder un parto del corral es peor que una celda vacia. */
    var caravana = String(t.caravana_senasa === undefined || t.caravana_senasa === null ? '' : t.caravana_senasa).trim();
    if (Number(p.formato) >= 2 && !caravana) err.push(pre + 'falta la caravana SENASA (6 digitos)');
    if (caravana && !/^\d{6}$/.test(caravana)) err.push(pre + 'caravana SENASA invalida: son 6 digitos, vino "' + caravana + '"');

    enLista_(err, listas, 'raza', t.raza, pre);
    // El peso se carga en un segundo paso, cuando el ternero se pesa de verdad.
    // Vacio es un estado legitimo del alta ("falta pesar"); enLista_ deja pasar
    // lo vacio, y lo que si se exige es que un peso presente sea de la lista.
    // La accion 'pesar' es la que lo vuelve obligatorio.
    enLista_(err, listas, 'peso', t.peso, pre);

    /* Lo que tomo ESTE ternero: puede ser de su propia madre o de otra vaca,
       y en ese caso con una calidad distinta a la que produjo la madre. */
    var cal = t.calostro || {};
    enLista_(err, listas, 'lts_ternero', cal.lts_ternero, pre);
    enLista_(err, listas, 'calidad_sin_mejorar', cal.calidad_ternero, pre);

    if (cal.origen !== undefined && ORIGENES.indexOf(String(cal.origen)) === -1) {
      err.push(pre + 'origen de calostro invalido: "' + cal.origen + '"');
    }
    // Con 'Otra vaca' hace falta decir cual: si no, no hay como rastrear de
    // donde salio ese calostro.
    if (String(cal.origen) === ORIGEN_OTRA && !String(cal.id_vaca_origen || '').trim()) {
      err.push(pre + 'falta el ID de la vaca que dio el calostro');
    }
  });

  // El codigo del parto y el sexo de las crias tienen que decir lo mismo.
  // El 2 es hembra+hembra; el 8 es M+M o M+H, o sea que NO puede ser dos hembras.
  if (terneros.length > 1) {
    var codigo = String(p.sexo).charAt(0);
    var sexos = terneros.map(function (t) { return sexoCria_(p, t); });
    if (codigo === '2' && sexos.some(function (x) { return x !== 'Hembra'; })) {
      err.push('el codigo "2 Hembras Gemelas Vivas" no admite machos: usar el 8');
    }
    if (codigo === '8' && sexos.every(function (x) { return x === 'Hembra'; })) {
      err.push('dos hembras corresponden al codigo "2 Hembras Gemelas Vivas", no al 8');
    }
  }

  // Dos crias muertas: solo el codigo 8 lo admite (cada cria dice su sexo, M+M o M+H).
  // Con los codigos de vivas (1, 2, 6) el codigo ya dice que habia una viva.
  if (terneros.length && !ambiguo && terneros.every(function (t) { return t.vive === false; })) {
    err.push('todas las crias marcadas muertas: usar el codigo de parto correspondiente');
  }

  return err;
}

function enLista_(err, listas, clave, valor, prefijo) {
  var lista = listas[clave];
  if (!lista || !lista.length) return;              // Maestro vacio: no se exige nada
  if (valor === undefined || valor === null || valor === '') return;
  if (lista.indexOf(String(valor)) === -1) {
    err.push((prefijo || '') + clave + ' fuera de lista: "' + valor + '"');
  }
}

/* ------------------------------------------------------------------ */
/* Lectura de la planilla                                              */
/* ------------------------------------------------------------------ */

/** Devuelve {clave: [valores]} leyendo Maestro por nombre de encabezado. */
function leerMaestro_(ss) {
  var hoja = ss.getSheetByName(HOJA_MAESTRO);
  var datos = hoja.getDataRange().getValues();
  var encabezados = datos[0].map(normalizar_);

  var listas = {};
  Object.keys(MAESTRO_MAP).forEach(function (clave) {
    var col = encabezados.indexOf(normalizar_(MAESTRO_MAP[clave]));
    if (col === -1) { listas[clave] = []; return; }

    var vals = [];
    for (var i = 1; i < datos.length; i++) {
      var v = datos[i][col];
      if (v === '' || v === null) continue;
      if (v instanceof Date) v = Utilities.formatDate(v, ss.getSpreadsheetTimeZone(), 'HH:mm');
      vals.push(String(v).trim());
    }
    // Maestro guarda "Si/No" en una sola celda; la app necesita las dos opciones.
    if (vals.length === 1 && vals[0] === 'Si/No') vals = ['Si', 'No'];
    listas[clave] = vals;
  });
  return listas;
}

function partosDelDia_(ss, fechaISO, todos) {
  var hoja = hojaRegistros_(ss);
  // Sin migrar, leer por posicion devolveria datos de otras columnas.
  if (!hoja || hoja.getLastRow() < 2 || !esquemaOk_(ss)) return [];

  var tz = ss.getSpreadsheetTimeZone();
  var buscada = fechaISO || Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  var datos = hoja.getRange(2, 1, hoja.getLastRow() - 1, ANCHO_FILA).getValues();

  var filas = datos.map(function (f, i) {
    return { f: f, fila: i + 2 };                 // +2: la 1 es el encabezado
  }).filter(function (r) {
    var d = r.f[COL.fecha];
    if (!(d instanceof Date)) return false;
    // "Todos": la pestaña Partos cargados muestra el historico completo.
    return todos || Utilities.formatDate(d, tz, 'yyyy-MM-dd') === buscada;
  });
  if (todos) {
    // Del mas nuevo al mas viejo, y dentro del dia en el orden de la planilla.
    filas.sort(function (a, b) {
      return (b.f[COL.fecha] - a.f[COL.fecha]) || (a.fila - b.fila);
    });
  }
  return filas.map(function (r) {
    var f = r.f;
    return {
      fila: r.fila,
      operario: f[COL.operario], id_vaca: f[COL.id_vaca],
      fecha: Utilities.formatDate(f[COL.fecha], tz, 'yyyy-MM-dd'), hora: f[COL.hora],
      tipo_parto: f[COL.tipo_parto], sexo: f[COL.sexo],
      id_ternero: f[COL.id_ternero], raza: f[COL.raza], peso: f[COL.peso],
      caravana_senasa: f[COL.caravana_senasa],
      calidad_sin_mejorar: f[COL.calidad_sin_mejorar], mejorado: f[COL.mejorado],
      calidad_mejorado: f[COL.calidad_mejorado], lts_madre: f[COL.lts_madre],
      origen_calostro: f[COL.origen_calostro], id_vaca_origen: f[COL.id_vaca_origen],
      calidad_ternero: f[COL.calidad_ternero], lts_ternero: f[COL.lts_ternero],
      tambo: f[COL.tambo], rodeo: f[COL.rodeo], notas: f[COL.notas],
      sexo_cria: f[COL.sexo_cria], estado_cria: f[COL.estado_cria],
      id_parto: f[COL.id_parto], cria: f[COL.cria], uuid: f[COL.uuid],
      // La lista de la tablet muestra cuando se cargo, no solo la hora de
      // nacimiento: son dos cosas distintas y se confundian.
      cargado_en: f[COL.cargado_en] instanceof Date
        ? Utilities.formatDate(f[COL.cargado_en], tz, 'yyyy-MM-dd HH:mm') : '',
      dispositivo: f[COL.dispositivo],
      anulada: String(f[COL.anulada]) === 'Si',
      cargado_dc: f[COL.cargado_dc] === true
    };
  }).filter(function (x) { return !x.anulada; });
}

/**
 * La hoja de registros, con el nombre nuevo o el viejo. Tener los dos es lo que
 * permite deployar y renombrar la pestaña en momentos distintos: si se
 * renombrara antes de publicar, getSheetByName daria null y todo doPost
 * explotaria. Se saca en r7, cuando el rename ya este hecho.
 */
function hojaRegistros_(ss) {
  return ss.getSheetByName(HOJA_FORMATO) || ss.getSheetByName(HOJA_FORMATO_VIEJA);
}

/* Mensaje unico, para reconocerlo de un vistazo en _log y en la tablet. */
var SIN_MIGRAR = 'la planilla todavia no esta migrada a r7: correr revisarMigracionR7() y migrarR7()';

/**
 * ¿La hoja tiene el layout que este codigo espera?
 *
 * Es lo que permite deployar SIN frenar a los operarios. Entre el deploy y la
 * migracion, escribir seria escribir en la columna equivocada; devolver un
 * error de servidor —no de validacion— hace que la tablet deje el parto en la
 * cola y lo reintente sola. Apenas la planilla queda migrada, la cola se drena
 * sin que nadie toque nada.
 */
function esquemaOk_(ss) {
  try { return esquema_(ss).ok === true; } catch (err) { return false; }
}

/** Compara la fila 1 de la hoja contra el encabezado que espera el codigo. */
function esquema_(ss) {
  var hoja = hojaRegistros_(ss);
  if (!hoja) return { ok: false, error: 'no existe la hoja de registros' };
  var real = hoja.getRange(1, 1, 1, ENCABEZADOS.length).getValues()[0].map(str_);
  var mal = [];
  ENCABEZADOS.forEach(function (esperado, i) {
    if (normalizar_(real[i]) !== normalizar_(esperado)) {
      mal.push((i + 1) + ': esperaba "' + esperado + '" y hay "' + real[i] + '"');
    }
  });
  return { ok: !mal.length, version: VERSION, hoja: hoja.getName(),
           columnas: ENCABEZADOS.length, encabezados: real, diferencias: mal };
}

/**
 * Reconstruye 'Datos Carga DC' desde 'Registros'.
 *
 * Lo que Nahuel escribe en la vista —el rodeo y el tilde— se conserva POR
 * CLAVE, no por posicion, y de paso se replica a Registros: asi, si el trigger
 * de onEdit se perdio una edicion, la reconstruccion la recupera en vez de
 * pisarla.
 *
 * Las crias anuladas no entran. Las muertas SI: la vaca vuelve igual a un
 * rodeo, y si no aparecieran no habria donde asignarselo.
 */
function reconstruirDC_(ss) {
  var hoja = hojaRegistros_(ss);
  var dc = ss.getSheetByName(HOJA_DC);
  if (!hoja || !dc) return 0;
  // Antes de migrar, la vista se armaria con las columnas corridas. Mejor
  // vacia: asi se puede crear la pestaña con la app en marcha, sin apuro.
  if (!esquemaOk_(ss)) return -1;

  // Lo que ya escribio Nahuel, indexado por clave. Una fila con otra forma no
  // se lee: ahi manda Registros.
  var previo = {};
  var descartadas = 0;
  if (dc.getLastRow() > 1) {
    dc.getRange(2, 1, dc.getLastRow() - 1, DC_ANCHO).getValues().forEach(function (f) {
      if (!filaDCok_(f)) { if (str_(f[DC.id_vaca]) !== '') descartadas++; return; }
      previo[str_(f[DC.clave])] = { rodeo: f[DC.rodeo], cargado: f[DC.cargado] === true };
    });
  }
  if (descartadas) {
    Logger.log(descartadas + ' filas de ' + HOJA_DC + ' no tienen la forma de ' + VERSION +
               ': su rodeo y su tilde salen de Registros.');
  }

  var datos = hoja.getLastRow() > 1
    ? hoja.getRange(2, 1, hoja.getLastRow() - 1, ANCHO_FILA).getValues() : [];
  // Partos donde hay al menos una cria viva: su calostro de la madre se ve en todas las filas.
  var conViva = {};
  datos.forEach(function (f) {
    if (String(f[COL.estado_cria]) !== 'Muerto') conViva[str_(f[COL.uuid])] = true;
  });

  var salida = [];
  var replicar = [];
  var tz = ss.getSpreadsheetTimeZone();

  // Calostro Mejorado (N) de cada cria: lo que TOMO el ternero, que casi siempre
  // es de otra vaca. Se recalcula entero en cada reconstruccion: asi una donante
  // cargada despues que el ternero, o un Mejorado corregido, llega a todos los
  // terneros que tomaron de ella. Las anuladas conservan lo que tenian.
  var indiceCalostro = indiceCalostro_(datos, tz);
  var nuevaN = datos.map(function (f) {
    return String(f[COL.anulada]) === 'Si' ? f[COL.calostro_mejorado]
                                            : mejoradoTernero_(f, indiceCalostro, tz);
  });

  datos.forEach(function (f, i) {
    if (String(f[COL.anulada]) === 'Si') return;

    var clave = str_(f[COL.uuid]) + '|' + str_(f[COL.cria]);
    var vista = previo[clave];

    /* Un valor NUNCA se pisa con un vacio. Si Nahuel escribio el rodeo en la
       vista, ese manda; si lo escribio directo en Registros, la vista lo toma.
       Borrar un rodeo desde la vista lo baja igual, porque de eso ya se
       encargo el trigger de onEdit antes de llegar aca. */
    var rodeo = (vista && str_(vista.rodeo) !== '') ? vista.rodeo : f[COL.rodeo];
    // El tilde solo vive en la vista, asi que ahi manda siempre: destildar es
    // una accion tan valida como tildar.
    var cargado = vista ? vista.cargado : f[COL.cargado_dc] === true;

    if (str_(rodeo) !== str_(f[COL.rodeo]) || cargado !== (f[COL.cargado_dc] === true)) {
      replicar.push({ fila: i + 2, rodeo: rodeo, cargado: cargado });
    }

    var muerta = String(f[COL.estado_cria]) === 'Muerto' || str_(f[COL.id_ternero]) === VACIO;
    var id = str_(f[COL.id_ternero]);
    var inicial = DC_INICIAL[str_(f[COL.sexo_cria])] || '';
    var limpio = function (v) { return muerta || str_(v) === VACIO ? '' : v; };
    // El calostro de la madre es del parto: en un codigo 8 con crias muertas se ve igual.
    // Sin calostro: parto muerto o aborto, o una cria muerta de un parto que tiene otra viva.
    var conMadre = !(esMuerto_(f[COL.sexo]) || esAborto_(f[COL.tipo_parto]) ||
                     (muerta && conViva[str_(f[COL.uuid])] === true));
    var limpioMadre = function (v) { return conMadre ? (str_(v) === VACIO ? '' : v) : limpio(v); };
    // En un aborto la raza (si se cargo) es lo unico de la cria que sobrevive a '---'.
    var razaDC = esAborto_(f[COL.tipo_parto]) ? (str_(f[COL.raza]) === VACIO ? '' : f[COL.raza])
                                              : limpio(f[COL.raza]);

    salida.push([
      f[COL.id_vaca],
      f[COL.fecha] instanceof Date ? Utilities.formatDate(f[COL.fecha], tz, 'dd/MM/yyyy') : '',
      inicial + (id === VACIO ? '' : id),
      f[COL.tipo_parto],
      limpioMadre(f[COL.calidad_sin_mejorar]),
      limpioMadre(calostroFinal_(f)),
      f[COL.sexo],
      limpio(id),
      limpio(f[COL.caravana_senasa]),
      limpio(f[COL.lts_ternero]),
      limpio(f[COL.calidad_ternero]),
      razaDC,
      limpioMadre(f[COL.lts_madre]),
      DC_METODO,
      limpio(nuevaN[i]),   // lo que tomo el ternero: una cria muerta no tomo nada
      f[COL.operario],
      rodeo,
      cargado,
      clave
    ]);
  });

  // Se limpia solo el cuerpo: la fila 1 lleva los encabezados y el checkbox.
  if (dc.getLastRow() > 1) {
    dc.getRange(2, 1, dc.getLastRow() - 1, DC_ANCHO).clearContent();
  }
  if (salida.length) dc.getRange(2, 1, salida.length, DC_ANCHO).setValues(salida);
  // El encabezado lo escribe el mismo codigo que escribe los datos: asi no
  // pueden quedar de layouts distintos (paso con r10, 12/10/2026).
  dc.getRange(1, 1, 1, DC_ANCHO).setValues([DC_ENCABEZADOS]);

  replicar.forEach(function (r) {
    hoja.getRange(r.fila, COL.rodeo + 1).setValue(r.rodeo);
    hoja.getRange(r.fila, COL.cargado_dc + 1).setValue(r.cargado);
  });

  // N se escribe de una sola vez y solo si algo cambio. Las filas son las que se
  // leyeron en esta misma ejecucion (igual que replicar): nadie inserta renglones
  // en el medio mientras tanto.
  var cambiaN = nuevaN.some(function (v, i) { return str_(v) !== str_(datos[i][COL.calostro_mejorado]); });
  if (cambiaN) {
    hoja.getRange(2, COL.calostro_mejorado + 1, nuevaN.length, 1)
        .setValues(nuevaN.map(function (v) { return [v]; }));
  }

  return salida.length;
}

/* Un ternero puede tomar calostro de una vaca que pario al dia siguiente: nace a
   las 23:30 y toma a la 1 de la mañana de una que pario a las 0:30. */
var CALOSTRO_TOLERANCIA_DIAS = 1;

/** El dia (entero) de una fecha de la planilla, en la zona de la planilla. */
function diaN_(v, tz) {
  if (!(v instanceof Date)) return null;
  var s = Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  return Math.round(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000);
}

/**
 * Por vaca, sus partos con calostro medido: [{ dia, mejorado }]. Es el mismo
 * criterio que consultaCalostro_: una fila de cria muerta va en '---' y no dice
 * nada del calostro de la madre.
 */
function indiceCalostro_(datos, tz) {
  var idx = {};
  datos.forEach(function (f) {
    if (String(f[COL.anulada]) === 'Si') return;
    var natural = str_(f[COL.calidad_sin_mejorar]);
    var dia = diaN_(f[COL.fecha], tz);
    if (!natural || natural === VACIO || dia === null) return;
    var vaca = str_(f[COL.id_vaca]).trim();
    (idx[vaca] = idx[vaca] || []).push({ dia: dia, mejorado: str_(f[COL.mejorado]) });
  });
  return idx;
}

/**
 * Calostro Mejorado (N): si lo que TOMO este ternero estaba mejorado.
 *   - cria muerta (o aborto): '---', no tomo nada
 *   - Propia madre: el Mejorado (K) de su propio parto
 *   - Otra vaca: el Mejorado del ultimo parto de la donante con calostro medido
 *     hasta un dia despues del nacimiento del ternero
 *   - donante que no esta en la planilla (pario antes de la app, freezer): vacio
 */
function mejoradoTernero_(f, idx, tz) {
  if (String(f[COL.estado_cria]) === 'Muerto' || str_(f[COL.id_ternero]) === VACIO) return VACIO;
  if (str_(f[COL.origen_calostro]) !== ORIGEN_OTRA) return str_(f[COL.mejorado]);

  var dia = diaN_(f[COL.fecha], tz);
  var partos = idx[str_(f[COL.id_vaca_origen]).trim()] || [];
  var mejor = null;
  partos.forEach(function (x) {
    if (dia !== null && x.dia > dia + CALOSTRO_TOLERANCIA_DIAS) return;
    if (!mejor || x.dia >= mejor.dia) mejor = x;
  });
  return mejor ? mejor.mejorado : '';
}

/* Una fila de la vista se cree solo si tiene la forma del layout de ESTE codigo:
   la clave uuid|n/m en su columna y el tilde como booleano. Si la escribio un
   codigo con otro layout, o alguien inserto una columna, el rodeo y el tilde
   estan corridos: leerlos pondria TRUE/FALSE como rodeo en Registros. */
function filaDCok_(f) {
  return /^[^|]+\|\d+\/\d+$/.test(str_(f[DC.clave])) &&
         typeof f[DC.cargado] === 'boolean' && typeof f[DC.rodeo] !== 'boolean';
}

/** Los Brix con los que quedo el calostro de la madre: el mejorado si se mejoro. */
function calostroFinal_(f) {
  var mejor = str_(f[COL.calidad_mejorado]);
  return (String(f[COL.mejorado]) === 'Si' && mejor && mejor !== VACIO)
    ? mejor : f[COL.calidad_sin_mejorar];
}

/* Para correr en el editor, una sola vez, DESPUES de guardar el codigo nuevo y ANTES
   de la nueva version de la implementacion: inserta la columna O (Calostro Mejorado)
   en Datos Carga DC, corriendo Operario, Asignacion Rodeo, Cargado a DC y clave. */
function insertarCalostroEnDC() {
  var dc = SpreadsheetApp.openById(SS_ID).getSheetByName(HOJA_DC);
  if (!dc) throw new Error('no existe la pestaña ' + HOJA_DC);
  if (/^Calostro Mejorado/.test(String(dc.getRange(1, DC.calostro_mejorado + 1).getValue()))) {
    Logger.log('Ya estaba: la columna O de ' + HOJA_DC + ' es Calostro Mejorado. No se toca nada.');
    return;
  }
  dc.insertColumnBefore(DC.calostro_mejorado + 1);
  dc.getRange(1, DC.calostro_mejorado + 1).setValue('Calostro Mejorado').setFontWeight('bold');
  Logger.log('Insertada la columna ' + (DC.calostro_mejorado + 1) + ' en ' + HOJA_DC + '. Ahora: nueva version y reconstruirDCporReloj().');
}

/** Se llama despues de escribir; que falle no puede tumbar la carga del parto. */
function actualizarDC_(ss) {
  try { reconstruirDC_(ss); } catch (err) { /* la vista se recupera con el reloj */ }
}

/** El trigger de tiempo. Existe por si alguna reconstruccion fallo.
 *  Toma el mismo lock que las altas y correcciones: la reconstruccion reescribe
 *  la columna N de Registros por posicion (r11), y un cambio de sexo en el medio
 *  inserta renglones. Si el lock esta ocupado, la rehace la escritura que lo tiene. */
function reconstruirDCporReloj() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_MS)) { Logger.log('Ocupado: la reconstruye la escritura en curso.'); return; }
  try {
    var n = reconstruirDC_(SpreadsheetApp.openById(SS_ID));
    Logger.log(HOJA_DC + ' reconstruida: ' + n + ' filas.');
  } finally {
    lock.releaseLock();
  }
}

/**
 * Nahuel escribe el rodeo o tilda "Cargado a DC" en la vista, y eso baja a
 * Registros. Se ubica por la clave uuid|cria, NUNCA por numero de fila:
 * cambiar el sexo de un parto inserta renglones en el medio.
 *
 * Es un onEdit simple, asi que no se dispara con las escrituras del propio
 * script: no hay bucle con la reconstruccion.
 */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    var vista = e.range.getSheet();
    if (vista.getName() !== HOJA_DC) return;

    var desde = e.range.getColumn();
    var hasta = desde + e.range.getNumColumns() - 1;
    if (hasta < DC.rodeo + 1 || desde > DC.cargado + 1) return;

    var ss = vista.getParent();
    var hoja = hojaRegistros_(ss);
    if (!hoja) return;
    /* Los triggers simples corren con el codigo GUARDADO, no con el publicado:
       apenas se pega r6 en el editor, este ya esta vivo aunque el deploy siga
       siendo el viejo. Sobre la planilla sin migrar escribiria el rodeo en la
       columna de las notas. */
    if (!esquemaOk_(ss)) return;

    for (var i = 0; i < e.range.getNumRows(); i++) {
      var fila = e.range.getRow() + i;
      if (fila < 2) continue;
      var f = vista.getRange(fila, 1, 1, DC_ANCHO).getValues()[0];
      if (!filaDCok_(f)) continue;
      var destino = filaPorClave_(hoja, str_(f[DC.clave]));
      if (!destino) continue;
      hoja.getRange(destino, COL.rodeo + 1).setValue(f[DC.rodeo]);
      hoja.getRange(destino, COL.cargado_dc + 1).setValue(f[DC.cargado] === true);
    }
  } catch (err) {
    // Un trigger simple no puede romperle la edicion al usuario.
  }
}

/** La fila de Registros que corresponde a una clave uuid|cria. */
function filaPorClave_(hoja, clave) {
  var partes = String(clave).split('|');
  var filas = filasDeUuid_(hoja, partes[0]);
  for (var i = 0; i < filas.length; i++) {
    if (str_(filas[i].datos[COL.cria]) === partes[1]) return filas[i].fila;
  }
  return 0;
}

/**
 * Con que calostro cuenta una vaca. Lo usa la tablet cuando el ternero toma
 * calostro de OTRA madre: se carga el numero de esa vaca y la app muestra los
 * Brix que quedaron registrados cuando ella pario, en vez de pedirselos de
 * memoria al operario.
 *
 * Devuelve el ultimo parto de esa vaca con calostro medido. Las filas de cria
 * muerta van todas en '---' y no dicen nada del calostro, asi que se saltean.
 *
 * Sin datos NO es un error: puede ser una vaca que pario antes de que existiera
 * la app, o calostro del freezer. La tablet habilita el campo para cargarlo a
 * mano y el parto se guarda igual.
 */
function consultaCalostro_(ss, vaca) {
  var id = str_(vaca).trim();
  if (!id) return { ok: false, error: 'falta el numero de vaca' };

  var cache = CacheService.getScriptCache();
  var clave = 'cal_' + id;
  var guardado = cache.get(clave);
  if (guardado) return JSON.parse(guardado);

  var r = { ok: true, vaca: id, encontrada: false };
  var hoja = hojaRegistros_(ss);

  if (hoja && hoja.getLastRow() > 1 && esquemaOk_(ss)) {
    // TextFinder sobre una sola columna: evita traer la hoja entera por consulta.
    var hits = hoja.getRange(2, COL.id_vaca + 1, hoja.getLastRow() - 1, 1)
                   .createTextFinder(id).matchEntireCell(true).findAll();
    for (var i = hits.length - 1; i >= 0; i--) {     // de la mas reciente hacia atras
      var f = hoja.getRange(hits[i].getRow(), 1, 1, ANCHO_FILA).getValues()[0];
      var natural = str_(f[COL.calidad_sin_mejorar]);
      if (!natural || natural === VACIO) continue;   // cria muerta: no dice nada

      var mejorado = str_(f[COL.mejorado]);
      var mejor = str_(f[COL.calidad_mejorado]);
      r.encontrada = true;
      r.brix_natural = natural;
      r.mejorado = mejorado;
      r.brix_mejorado = mejor === VACIO ? '' : mejor;
      // Lo que hay para dar es el mejorado si se mejoro; si no, el natural.
      r.brix_final = (mejorado === 'Si' && mejor && mejor !== VACIO) ? mejor : natural;
      r.fecha = f[COL.fecha] instanceof Date
        ? Utilities.formatDate(f[COL.fecha], ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd') : '';
      r.lts_madre = f[COL.lts_madre];
      break;
    }
  }

  cache.put(clave, JSON.stringify(r), 300);
  return r;
}

/** Busca el uuid en la columna A de _log. TextFinder evita traer toda la hoja. */
/**
 * Si el alta de este uuid ya llego a la planilla. Cuenta cualquier renglon de
 * _log que no sea un rechazo ('recibido' incluido: escritura a medias, no se
 * repite); un uuid con solo rechazos todavia no escribio nada.
 */
function uuidEscrito_(log, uuid) {
  if (log.getLastRow() < 2) return false;
  var hits = log.getRange(2, 1, log.getLastRow() - 1, 1)
                .createTextFinder(uuid).matchEntireCell(true).findAll();
  for (var i = 0; i < hits.length; i++) {
    var res = String(log.getRange(hits[i].getRow(), 5).getValue());
    if (res.indexOf('rechazado') !== 0) return true;
  }
  return false;
}

function buscarUuid_(log, uuid) {
  if (log.getLastRow() < 2) return false;
  var hit = log.getRange(2, 1, log.getLastRow() - 1, 1)
               .createTextFinder(uuid).matchEntireCell(true).findNext();
  return hit !== null;
}

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

function json_(obj) {
  if (RENOVAR_SESION_ && obj && obj.ok && !obj.sesion_token) {
    var ses = emitirSesion_(RENOVAR_SESION_);
    obj.sesion_token = ses.token;
    obj.sesion_hasta = ses.hasta;
  }
  return ContentService.createTextOutput(JSON.stringify(obj))
                       .setMimeType(ContentService.MimeType.JSON);
}

function tokenValido_(token) {
  var esperado = PropertiesService.getScriptProperties().getProperty('TOKEN');
  return !!esperado && token === esperado;
}

/* ------------------------------------------------------------------ */
/* Credencial propia (30 dias)                                         */
/* ------------------------------------------------------------------ */

/**
 * Secreto con el que se firman las credenciales. Vive en Script Properties,
 * nunca en el repo. Se crea solo la primera vez que hace falta; rotarlo
 * (rotarSecretoSesion) invalida todas las credenciales emitidas: todas las
 * tablets vuelven a pedir login una vez.
 */
function secretoSesion_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('SESION_SECRETO');
  if (s) return s;
  var lock = LockService.getScriptLock();
  lock.tryLock(LOCK_MS);
  try {
    s = props.getProperty('SESION_SECRETO');
    if (!s) {
      s = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
      props.setProperty('SESION_SECRETO', s);
    }
  } finally {
    lock.releaseLock();
  }
  return s;
}

/** cuerpo.firma — cuerpo = base64({e: mail, x: vencimiento ms}), firma = HMAC-SHA256(cuerpo, secreto). */
function emitirSesion_(email) {
  var x = Date.now() + SESION_DIAS * 86400000;
  var cuerpo = Utilities.base64EncodeWebSafe(JSON.stringify({ e: String(email).toLowerCase(), x: x }));
  var firma = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(cuerpo, secretoSesion_()));
  return { token: cuerpo + '.' + firma, hasta: new Date(x).toISOString() };
}

function verificarSesion_(token) {
  var partes = String(token || '').split('.');
  if (partes.length !== 2 || !partes[0] || !partes[1]) return { ok: false, error: 'sesion invalida' };
  var firma = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(partes[0], secretoSesion_()));
  if (firma !== partes[1]) return { ok: false, error: 'sesion invalida' };
  var d;
  try { d = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(partes[0])).getDataAsString()); }
  catch (err) { return { ok: false, error: 'sesion invalida' }; }
  if (!(Number(d.x) > Date.now())) return { ok: false, error: 'sesion vencida' };
  var email = String(d.e || '').toLowerCase();
  if (email.split('@')[1] !== DOMINIO) return { ok: false, error: 'la cuenta no es de ' + DOMINIO };
  return { ok: true, email: email, hasta: Number(d.x) };
}

/**
 * Invalida TODAS las credenciales emitidas (p. ej. si una tablet se perdio).
 * Correrla desde el editor. Cada tablet vuelve a pedir login una sola vez;
 * los partos en cola no se pierden.
 */
function rotarSecretoSesion() {
  var s = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('SESION_SECRETO', s);
  Logger.log('Secreto de sesion rotado: todas las tablets tienen que volver a entrar.');
}

/* ------------------------------------------------------------------ */
/* Identidad                                                           */
/* ------------------------------------------------------------------ */

/**
 * Dos caminos de entrada, ninguno opcional:
 *   - navegador (tablet): ID token de Google, dominio DOMINIO
 *   - scripts (verificar.sh, crons): token compartido de Script Properties
 * Sin uno de los dos, no se escribe nada.
 */
function autorizar_(datos) {
  datos = datos || {};

  if (datos.token && tokenValido_(datos.token)) {
    return { ok: true, email: 'script', admin: true, via: 'token' };
  }

  // Credencial propia de 30 dias. Si no sirve (vencida, secreto rotado) y vino
  // ademas un id_token de Google vigente, se entra por ese: la tablet manda
  // los dos y el login normal vuelve a dar una credencial nueva.
  var ses = datos.sesion_token ? verificarSesion_(datos.sesion_token) : { ok: false };
  if (ses.ok) {
    return { ok: true, email: ses.email, admin: esAdmin_(ses.email), via: 'sesion', hasta: ses.hasta };
  }
  if (!datos.id_token) {
    return { ok: false, error: datos.token ? 'token invalido'
                              : datos.sesion_token ? (ses.error || 'sesion invalida') : 'falta sesion' };
  }

  var info = verificarIdToken_(datos.id_token);
  if (!info.ok) return info;
  return { ok: true, email: info.email, admin: esAdmin_(info.email), via: 'google' };
}

/**
 * Valida el ID token contra Google: firma, para quien fue emitido (aud) y de
 * que dominio es la cuenta (hd). Las tres tienen que dar; con dos no alcanza.
 */
function verificarIdToken_(idToken) {
  var cache = CacheService.getScriptCache();
  var clave = 'idt_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken));

  var guardado = cache.get(clave);
  if (guardado) return JSON.parse(guardado);

  var res;
  try {
    res = UrlFetchApp.fetch(TOKENINFO + encodeURIComponent(idToken), { muteHttpExceptions: true });
  } catch (err) {
    return { ok: false, error: 'no se pudo validar la sesion' };
  }
  if (res.getResponseCode() !== 200) return { ok: false, error: 'sesion invalida' };

  var d;
  try { d = JSON.parse(res.getContentText()); }
  catch (err) { return { ok: false, error: 'respuesta ilegible de Google' }; }

  if (d.aud !== CLIENT_ID) return { ok: false, error: 'token emitido para otra aplicacion' };
  if (d.hd !== DOMINIO) return { ok: false, error: 'la cuenta no es de ' + DOMINIO };
  if (String(d.email_verified) !== 'true') return { ok: false, error: 'mail sin verificar' };

  var restanMs = Number(d.exp) * 1000 - Date.now();
  if (!(restanMs > 0)) return { ok: false, error: 'sesion vencida' };

  var r = { ok: true, email: String(d.email).toLowerCase() };
  // Cachear evita una llamada a Google por cada parto al drenar una cola larga.
  cache.put(clave, JSON.stringify(r), Math.max(1, Math.min(300, Math.floor(restanMs / 1000))));
  return r;
}

/** Quienes ven la pestaña Ajustes. Se configura en Script Properties. */
function esAdmin_(email) {
  var lista = PropertiesService.getScriptProperties().getProperty('ADMINS') || '';
  return lista.split(',')
              .map(function (x) { return x.trim().toLowerCase(); })
              .filter(String)
              .indexOf(String(email).toLowerCase()) !== -1;
}

/** Acepta 'YYYY-MM-DD' o 'DD/MM/YYYY'. Devuelve Date local o null. */
function parseFecha_(v) {
  if (!v) return null;
  var s = String(v).trim();
  var anio, mes, dia;

  var g = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (g) {
    anio = +g[1]; mes = +g[2]; dia = +g[3];
  } else {
    g = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!g) return null;
    dia = +g[1]; mes = +g[2]; anio = +g[3];
  }

  var fecha = new Date(anio, mes - 1, dia);
  // Date normaliza en silencio: new Date(2026, 12, 45) devuelve 14/02/2027.
  // Sin este control, una fecha basura entraria a la planilla como fecha valida.
  if (fecha.getFullYear() !== anio || fecha.getMonth() !== mes - 1 || fecha.getDate() !== dia) {
    return null;
  }
  return fecha;
}

function esMuerto_(sexo) {
  return SEXO_MUERTO.indexOf(String(sexo).charAt(0)) !== -1;
}

function esMellizo_(sexo) {
  return SEXO_MELLIZO.indexOf(String(sexo).charAt(0)) !== -1;
}

/* El destino va a Tambo Vaca, salvo 19 - Rechazos: no es un tambo, va en Asignacion Rodeo. */
function destinoColumnas_(destino) {
  var t = str_(destino);
  return t === CORRAL_RECHAZOS ? { tambo: '', rodeo: CORRAL_RECHAZOS } : { tambo: t, rodeo: '' };
}

/* Datos Carga DC: el rodeo de la fila (por clave uuid|cria) se pisa con el de la vista. */
function rodeoEnVista_(ss, clave, valor) {
  var dc = ss.getSheetByName(HOJA_DC);
  if (!dc || dc.getLastRow() < 2) return;
  var claves = dc.getRange(2, DC.clave + 1, dc.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < claves.length; i++) {
    if (str_(claves[i][0]) === clave) { dc.getRange(i + 2, DC.rodeo + 1).setValue(valor); return; }
  }
}

/* El destino tal como lo ve la tablet: el 19 - Rechazos esta en Rodeo, no en Tambo. */
function tamboDe_(datos) {
  return str_(datos[COL.rodeo]) === CORRAL_RECHAZOS ? CORRAL_RECHAZOS : str_(datos[COL.tambo]);
}

function esAborto_(tipo) {
  return String(tipo) === TIPO_ABORTO;
}

function normalizar_(s) {
  return String(s).replace(/\s+/g, ' ').trim().toLowerCase();
}

function str_(v) {
  return (v === undefined || v === null) ? '' : String(v);
}

function num_(v) {
  return (v === undefined || v === null || v === '') ? '' : Number(v);
}

/* ------------------------------------------------------------------ */
/* Setup — se corren a mano una sola vez desde el editor               */
/* ------------------------------------------------------------------ */

/**
 * Diagnostico: verifica que el script pueda hablar con Google.
 * Correrla desde el editor y mirar el Registro de ejecucion.
 *
 * Si pide autorizacion al ejecutarla, es exactamente lo que faltaba:
 * el permiso script.external_request no estaba concedido y sin el
 * NINGUN inicio de sesion puede validarse.
 */
function diagnostico() {
  var props = PropertiesService.getScriptProperties();
  Logger.log('TOKEN configurado : ' + (props.getProperty('TOKEN') ? 'si' : 'NO'));
  Logger.log('ADMINS            : ' + (props.getProperty('ADMINS') || '(vacio)'));
  Logger.log('SESION_SECRETO    : ' + (props.getProperty('SESION_SECRETO') ? 'si' : 'NO (se crea solo en el primer login)'));
  Logger.log('CLIENT_ID         : ' + CLIENT_ID);

  try {
    var res = UrlFetchApp.fetch(TOKENINFO + 'token-de-prueba', { muteHttpExceptions: true });
    Logger.log('Llamada a Google  : OK (codigo ' + res.getResponseCode() + ')');
    Logger.log('>> El permiso esta bien. Un 400 aca es lo esperado: Google');
    Logger.log('>> rechaza el token de mentira, que es justo lo que queriamos probar.');
  } catch (err) {
    Logger.log('Llamada a Google  : FALLO -> ' + err);
    Logger.log('>> Falta el permiso script.external_request en appsscript.json,');
    Logger.log('>> o no se autorizo. Sin eso no se puede validar ninguna sesion.');
  }

  try {
    Logger.log('Planilla          : ' + SpreadsheetApp.openById(SS_ID).getName());
  } catch (err) {
    Logger.log('Planilla          : FALLO -> ' + err);
  }
}

/**
 * Crea y configura la pestaña 'Datos Carga DC'. Se corre A MANO desde el editor,
 * una sola vez, igual que generarToken().
 *
 * Deja editables SOLO las dos columnas que carga Nahuel (rodeo y el tilde);
 * el resto sale de Registros y no tiene sentido tocarlo aca.
 */
function configurarDC() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var dc = ss.getSheetByName(HOJA_DC) || ss.insertSheet(HOJA_DC);

  dc.getRange(1, 1, 1, DC_ANCHO).setValues([DC_ENCABEZADOS]).setFontWeight('bold');
  dc.setFrozenRows(1);

  var n = Math.max(dc.getMaxRows() - 1, 1);
  dc.getRange(2, DC.cargado + 1, n, 1)
    .setDataValidation(SpreadsheetApp.newDataValidation().requireCheckbox().build());
  dc.hideColumns(DC.clave + 1);
  dc.hideColumns(DC.metodo + 1);   // Sonda: siempre es lo mismo, no lo mira nadie
  dc.getRange(2, DC.id_vaca + 1, n, 1).setNumberFormat('@');
  dc.getRange(2, DC.id_ternero + 1, n, 1).setNumberFormat('@');
  dc.getRange(2, DC.caravana_senasa + 1, n, 1).setNumberFormat('@');

  // Se protege todo salvo las dos columnas que se editan aca.
  try {
    dc.getProtections(SpreadsheetApp.ProtectionType.SHEET)
      .forEach(function (p) { p.remove(); });
    var prot = dc.protect().setDescription('Vista derivada de Registros');
    prot.setUnprotectedRanges([dc.getRange(2, DC.rodeo + 1, n, 2)]);
    prot.setWarningOnly(true);
  } catch (err) {
    Logger.log('No se pudo proteger la hoja: ' + err);
  }

  /* La vista se llena ANTES de tocar los triggers. Crear el reloj necesita el
     permiso script.scriptapp, que este proyecto no tiene: agregarlo obliga a
     reautorizar, y con el web app ya publicado eso puede cortarle la
     sincronizacion a las tablets. No vale la pena por un reloj que es solo una
     red de seguridad — la vista se rehace igual con cada parto que entra. */
  var n = reconstruirDC_(ss);
  if (n < 0) {
    Logger.log('Pestaña lista. La vista se va a llenar sola en cuanto corras');
    Logger.log('migrarR6(): antes de eso, las columnas todavia estan corridas.');
  } else {
    Logger.log('Filas escritas en la vista: ' + n);
  }

  crearRelojDC_();
}

/**
 * El reloj de reconstruccion. Es opcional: la vista se rehace con cada parto
 * que entra y con cada correccion, asi que esto solo cubre el caso de que
 * alguna de esas pasadas haya fallado.
 */
function crearRelojDC_() {
  try {
    var yaEsta = ScriptApp.getProjectTriggers().some(function (t) {
      return t.getHandlerFunction() === 'reconstruirDCporReloj';
    });
    if (yaEsta) { Logger.log('El reloj de reconstruccion ya estaba creado.'); return; }
    ScriptApp.newTrigger('reconstruirDCporReloj').timeBased().everyMinutes(10).create();
    Logger.log('Reloj de reconstruccion creado (cada 10 min).');
  } catch (err) {
    Logger.log('');
    Logger.log('No se pudo crear el reloj automatico, y no es grave: la vista se');
    Logger.log('rehace igual con cada parto y con cada correccion.');
    Logger.log('Para crearlo a mano, sin tocar permisos ni volver a publicar:');
    Logger.log('  Editor -> icono del reloj (Activadores) -> Añadir activador');
    Logger.log('  Funcion: reconstruirDCporReloj');
    Logger.log('  Origen: Basado en el tiempo · Temporizador por minutos · Cada 10 minutos');
    Logger.log('(' + err + ')');
  }
}

/**
 * Migracion r5 -> r6 del layout de 'Registros'. Se corre A MANO desde el editor,
 * una sola vez, con la app en pausa.
 *
 * Que cambia: desaparece 'Calostro Consumido al Momento'; el calostro de la
 * madre y el que tomo el ternero quedan en bloques separados; y se suman
 * Origen Calostro, Calidad Calostro Ternero, Anulada y Cargado a DC.
 *
 * Es idempotente: si el encabezado ya es el nuevo, no hace nada. Y antes de
 * tocar la hoja deja una copia intacta, porque esto reescribe filas de
 * produccion que incluyen el rodeo que Nahuel cargo a mano.
 */
/* Las filas que deja verificar.sh: notas "PRUEBA <caso> · <corrida>". Ningun
 * parto real tiene notas asi, y el patron es exacto a proposito — esto borra
 * renglones de la base de datos. */
var PATRON_PRUEBA = /^PRUEBA .+ · \d+$/;

/** Ensayo: lista las filas de prueba sin borrar nada. */
function verPruebas() {
  var filas = filasDePrueba_();
  if (!filas.length) { Logger.log('No hay filas de prueba en la planilla.'); return; }
  Logger.log(filas.length + ' fila(s) de prueba:');
  filas.forEach(function (f) {
    Logger.log('  renglon ' + f.fila + ' · vaca ' + str_(f.datos[COL.id_vaca]) +
               ' · ' + str_(f.datos[COL.notas]));
  });
  Logger.log('Para borrarlas: correr borrarPruebas().');
}

/**
 * Borra las filas que dejo verificar.sh. Los renglones de _log NO se tocan:
 * esa hoja es append-only y es lo que deja reconstruir que paso.
 */
function borrarPruebas() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var hoja = hojaRegistros_(ss);
  var filas = filasDePrueba_();
  if (!filas.length) { Logger.log('No hay filas de prueba que borrar.'); return; }

  // De abajo hacia arriba: borrar de arriba correria los numeros de las de abajo.
  filas.sort(function (a, b) { return b.fila - a.fila; })
       .forEach(function (f) { hoja.deleteRow(f.fila); });

  Logger.log('Borradas ' + filas.length + ' fila(s) de prueba.');
  actualizarDC_(ss);
  Logger.log('Vista Datos Carga DC reconstruida.');
}

function filasDePrueba_() {
  var hoja = hojaRegistros_(SpreadsheetApp.openById(SS_ID));
  if (!hoja || hoja.getLastRow() < 2) return [];
  var datos = hoja.getRange(2, 1, hoja.getLastRow() - 1, ANCHO_FILA).getValues();
  var out = [];
  datos.forEach(function (d, i) {
    if (PATRON_PRUEBA.test(str_(d[COL.notas]).trim())) out.push({ fila: i + 2, datos: d });
  });
  return out;
}

/**
 * Muestra QUE hay realmente en la hoja: el encabezado columna por columna y las
 * primeras filas. Solo lee. Es lo primero que hay que mirar cuando la revision
 * de la migracion se queja de algo.
 */
function verEncabezado() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var hoja = hojaRegistros_(ss);
  if (!hoja) { Logger.log('No encuentro la hoja de registros.'); return; }

  var ancho = Math.max(hoja.getLastColumn(), 26);
  Logger.log('Hoja "' + hoja.getName() + '": ' + hoja.getLastRow() + ' filas, ' +
             hoja.getLastColumn() + ' columnas con contenido.');

  var enc = hoja.getRange(1, 1, 1, ancho).getValues()[0];
  Logger.log('--- ENCABEZADO (fila 1) ---');
  enc.forEach(function (v, i) {
    Logger.log('  ' + (i + 1) + ' ' + letraCol_(i) + ': ' + JSON.stringify(str_(v)));
  });

  var n = Math.min(3, Math.max(hoja.getLastRow() - 1, 0));
  for (var f = 0; f < n; f++) {
    var fila = hoja.getRange(2 + f, 1, 1, ancho).getValues()[0];
    Logger.log('--- FILA DE DATOS ' + (f + 1) + ' (renglon ' + (2 + f) + ') ---');
    fila.forEach(function (v, i) {
      var t = v instanceof Date ? 'Date ' + Utilities.formatDate(v,
        ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm') : JSON.stringify(str_(v));
      Logger.log('  ' + (i + 1) + ' ' + letraCol_(i) + ': ' + t);
    });
  }
}

function letraCol_(i) {
  return i < 26 ? String.fromCharCode(65 + i)
                : String.fromCharCode(64 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
}

/**
 * Inserta «Calostro Mejorado» en N (columna 14) de una hoja con el layout de
 * antes de r10. Es una copia de K (Mejorado): '---' donde la cria esta muerta.
 * estadoIdx es la posicion (base 0) de Estado Cria en esa hoja, que cambia de
 * una version a otra. Va SIEMPRE antes de insertar la caravana de r7.
 */
function insertarCalostroMejorado_(hoja, estadoIdx) {
  var n = hoja.getLastRow() - 1;
  var valores = n > 0 ? hoja.getRange(2, 1, n, hoja.getLastColumn()).getValues().map(function (f) {
    return [String(f[estadoIdx]) === 'Muerto' ? VACIO : str_(f[10])];
  }) : [];
  var col = COL.calostro_mejorado + 1;
  hoja.insertColumnBefore(col);
  hoja.getRange(1, col).setValue('Calostro Mejorado').setFontWeight('bold');
  if (valores.length) hoja.getRange(2, col, valores.length, 1).setValues(valores);
}

/**
 * r10: inserta «Calostro Mejorado» entre M (Lts Calostro Madre) y N (Origen
 * Calostro). La columna nueva es una copia de «Mejorado» (K), para leerla junto
 * al calostro del ternero. Sin cambiar nada de lo que ya hay.
 *
 * Por defecto NO escribe: devuelve el plan. Para aplicarlo, migrarCalostroMejoradoR10(true).
 * Antes de tocar nada copia la hoja a 'Registros_backup_r9'. Despues hay que
 * publicar el Codigo.gs de r10 SIN demora: entre la insercion y el deploy, el
 * codigo viejo escribiria por posicion sobre columnas corridas.
 */
function migrarCalostroMejoradoR10(aplicar) {
  var res = migrarCalostroMejoradoR10_(aplicar);
  // El editor solo muestra el registro (Logger): el plan tiene que salir ahi.
  res.log.forEach(function (l) { Logger.log(l); });
  return res;
}

/* Para el editor: el desplegable de Apps Script no pasa argumentos. */
function migrarCalostroR10Plan() { return migrarCalostroMejoradoR10(false); }   // solo muestra el plan
function migrarCalostroR10Aplicar() { return migrarCalostroMejoradoR10(true); }  // inserta la columna N (con backup)

function migrarCalostroMejoradoR10_(aplicar) {
  var ss = SpreadsheetApp.openById(SS_ID);
  var hoja = hojaRegistros_(ss);
  var log = [];
  var di = function (m) { log.push(m); };
  if (!hoja) { di('No existe la hoja de registros.'); return { ok: false, log: log }; }

  var ANCHO_R9 = 30;
  var N_NUEVA = COL.calostro_mejorado + 1;   // columna 14 (N) en 1-based

  if (hoja.getLastColumn() !== ANCHO_R9) {
    di('La hoja tiene ' + hoja.getLastColumn() + ' columnas y r9 tiene ' + ANCHO_R9 + '. No se migra.');
    return { ok: false, log: log };
  }
  var real = hoja.getRange(1, 1, 1, ANCHO_R9).getValues()[0].map(str_);
  if (normalizar_(real[13]) !== normalizar_('Origen Calostro') || normalizar_(real[10]) !== normalizar_('Mejorado')) {
    di('El encabezado no es el de r9 (K=Mejorado, N=Origen Calostro). No se migra.');
    return { ok: false, log: log };
  }
  if (ss.getSheetByName('Registros_backup_r9')) {
    di('Ya existe la hoja Registros_backup_r9. La borro o la renombras antes de volver a correr.');
    return { ok: false, log: log };
  }

  var filasN = hoja.getLastRow() - 1;
  di('Filas con datos: ' + filasN + '. Columna nueva en N (' + N_NUEVA + '): copia de K, "---" en crias muertas.');
  di('Encabezado nuevo: "Calostro Mejorado" en N; el resto se corre una columna.');
  if (!aplicar) {
    di('DRY-RUN: no se escribio nada. Para aplicar: migrarCalostroMejoradoR10(true)');
    return { ok: true, aplicado: false, log: log };
  }

  hoja.copyTo(ss).setName('Registros_backup_r9');
  insertarCalostroMejorado_(hoja, 22);   // Estado Cria (W) en r9
  di('Aplicado. Backup en Registros_backup_r9. Ahora: publicar el Codigo.gs de r10 y correr actualizarDC_.');
  return { ok: true, aplicado: true, log: log };
}

/**
 * Oculta la columna Metodo de 'Datos Carga DC' en la hoja que ya existe.
 * configurarDC la oculta al crearla; esto es para la hoja actual. Se corre a mano, una vez.
 */
function ocultarMetodoDC() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var dc = ss.getSheetByName(HOJA_DC);
  if (!dc) throw new Error('no existe la pestaña ' + HOJA_DC);
  dc.hideColumns(DC.metodo + 1);
  Logger.log('Oculta la columna ' + (DC.metodo + 1) + ' (' + DC_ENCABEZADOS[DC.metodo] + ')');
}

/**
 * Ensayo de la migracion: NO escribe nada. Dice exactamente que va a pasar.
 * Correrla ANTES de migrarR6(), mirar el Registro de ejecucion, y recien
 * entonces migrar.
 */
/* ------------------------------------------------------------------ */
/* Migracion r6 -> r7: una columna nueva, Caravana SENASA               */
/* ------------------------------------------------------------------ */

function planMigracionR7_(ss) {
  var log = [];
  var ok = true;
  var di = function (m) { log.push(m); };
  var hoja = hojaRegistros_(ss);
  if (!hoja) { di('No existe la hoja de registros.'); return { ok: false, log: log }; }

  var real = hoja.getRange(1, 1, 1, ENCABEZADOS_R6.length).getValues()[0].map(str_);
  if (normalizar_(real[19]) === normalizar_('Caravana SENASA')) {
    di('La hoja YA tiene "Caravana SENASA" en T: no hay nada que migrar.');
    return { ok: false, log: log };
  }
  var mal = [];
  ENCABEZADOS_R6.forEach(function (esperado, i) {
    if (normalizar_(real[i]) !== normalizar_(esperado)) mal.push((i + 1) + ': "' + real[i] + '" (esperaba "' + esperado + '")');
  });
  if (mal.length) {
    ok = false;
    di('El encabezado de Registros NO es el de r6. Diferencias:');
    mal.forEach(di);
  } else {
    di('Encabezado de Registros: es el de r6, columna por columna.');
  }
  if (ss.getSheetByName('Registros_backup_r6')) {
    ok = false;
    di('Ya existe "Registros_backup_r6": borralo o renombralo antes de migrar.');
  }
  var dc = ss.getSheetByName(HOJA_DC);
  if (!dc) {
    di('No existe "' + HOJA_DC + '": se migra solo Registros; despues correr configurarDC().');
  } else {
    var h = dc.getRange(1, 1, 1, 9).getValues()[0].map(str_);
    if (normalizar_(h[7]) !== normalizar_('ID Ternero')) { ok = false; di('En ' + HOJA_DC + ' la columna H no es "ID Ternero": "' + h[7] + '"'); }
    if (normalizar_(h[8]) === normalizar_('Caravana SENASA')) { ok = false; di(HOJA_DC + ' ya tiene la columna Caravana SENASA.'); }
  }
  di('Filas con datos en Registros: ' + Math.max(hoja.getLastRow() - 1, 0));
  di('Se va a insertar "Caravana SENASA" como columna T (antes de Notas) en Registros' +
     (dc ? ' y como columna I (despues de ID Ternero) en ' + HOJA_DC : '') + '. El historico queda vacio.');
  di('Se guarda una copia intacta en "Registros_backup_r6" antes de tocar nada.');
  return { ok: ok, log: log };
}

/** Ensayo: dice que haria migrarR7() sin escribir nada. Correrla desde el editor. */
function revisarMigracionR7() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var plan = planMigracionR7_(ss);
  plan.log.forEach(function (l) { Logger.log(l); });
  Logger.log(plan.ok ? '>> LISTO para correr migrarR7().' : '>> NO migrar todavia: ver arriba.');
  return plan.ok;
}

/**
 * Inserta la columna Caravana SENASA en Registros (T) y en Datos Carga DC (I).
 * Mientras esto no corra, el backend r7 se niega a escribir (SIN_MIGRAR) y las
 * tablets encolan: se puede correr con la app en marcha.
 */
function migrarR7() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var plan = planMigracionR7_(ss);
  plan.log.forEach(function (l) { Logger.log(l); });
  if (!plan.ok) { Logger.log('>> No se migro nada.'); return; }

  var hoja = hojaRegistros_(ss);
  hoja.copyTo(ss).setName('Registros_backup_r6');
  Logger.log('Respaldo guardado en Registros_backup_r6');

  // Calostro Mejorado (r10) va ANTES que la caravana: con las dos, el layout
  // queda igual al actual. Estado Cria en r6 es la columna 22 (indice 21).
  insertarCalostroMejorado_(hoja, 21);

  var colT = COL.caravana_senasa + 1;                         // 21, 1-based
  hoja.insertColumnBefore(colT);
  hoja.getRange(1, colT).setValue('Caravana SENASA').setFontWeight('bold');
  // Texto ANTES de que entre el primer valor: Sheets le comeria el 0 inicial.
  hoja.getRange(2, colT, Math.max(hoja.getMaxRows() - 1, 1), 1).setNumberFormat('@');

  var dc = ss.getSheetByName(HOJA_DC);
  if (dc) {
    var colI = DC.caravana_senasa + 1;                        // 9, 1-based
    dc.insertColumnBefore(colI);
    dc.getRange(1, colI).setValue('Caravana SENASA').setFontWeight('bold');
    dc.getRange(2, colI, Math.max(dc.getMaxRows() - 1, 1), 1).setNumberFormat('@');
    var n = reconstruirDC_(ss);
    Logger.log('Vista ' + HOJA_DC + ' reconstruida: ' + n + ' filas.');
  }

  var e = esquema_(ss);
  Logger.log(e.ok ? 'Migrado a r7: ' + e.columnas + ' columnas, esquema OK. Las tablets drenan solas.'
                  : 'ATENCION: el esquema no cierra despues de migrar: ' + JSON.stringify(e.diferencias));
}

function revisarMigracionR6() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var plan = planMigracionR6_(ss);
  plan.log.forEach(function (l) { Logger.log(l); });
  Logger.log(plan.ok ? '>> LISTO para correr migrarR6().'
                     : '>> NO migrar todavia: ver arriba.');
  return plan.ok;
}

/** Lo que la migracion encontraria. Solo lee. */
function planMigracionR6_(ss) {
  var out = { ok: false, log: [] };
  var di = function (t) { out.log.push(t); };

  var hoja = hojaRegistros_(ss);
  if (!hoja) { di('No encuentro la hoja de registros.'); return out; }
  di('Hoja: "' + hoja.getName() + '"');

  if (esquema_(ss).ok) {
    di('Ya esta migrada: el encabezado coincide con r6. No hay nada que hacer.');
    return out;
  }

  /* Lo que se valida son los DATOS, no el texto del encabezado.
   *
   * El codigo r5 nunca escribio la fila 1: solo apendeaba filas de datos. Asi
   * que ese texto es lo que alguien tipeo a mano —con saltos de linea, con "(de
   * madre)", con un "parto" encima del rotulo de Operario— y no prueba nada
   * sobre donde estan las columnas. Lo que si esta garantizado es la forma de
   * los datos, porque los escribio el codigo por posicion.
   *
   * Y es justamente lo que se rompe si alguien inserto una columna: las fechas
   * dejan de caer en C, los uuid dejan de caer en X. */
  var ultima = hoja.getLastRow();
  if (ultima < 2) {
    di('La hoja no tiene datos. Migrar es solo escribir el encabezado nuevo.');
    out.ok = true;
    return out;
  }

  var ancho = hoja.getLastColumn();
  if (ancho > 26) {
    di('La hoja tiene ' + ancho + ' columnas con contenido y r5 usaba 26.');
    di('Correr verEncabezado() y mirar que hay de la 27 en adelante antes de migrar.');
    return out;
  }

  var filas = hoja.getRange(2, 1, ultima - 1, 26).getValues();
  var siNo = function (v) { return ['Si', 'No', VACIO, ''].indexOf(str_(v).trim()) !== -1; };
  var forma = [
    { col: 3,  que: 'Fecha Parto (C) tiene que ser una fecha',
      ok: function (v) { return v[2] instanceof Date; } },
    { col: 11, que: 'Mejorado (K) tiene que ser Si / No / ---',
      ok: function (v) { return siNo(v[10]); } },
    { col: 13, que: 'Consumido (M) tiene que ser Si / No / ---',
      ok: function (v) { return siNo(v[12]); } },
    { col: 22, que: 'ID Parto (V) tiene que ser aaaammdd-vaca-xxxx',
      ok: function (v) { return /^\d{8}-.+-.+$/.test(str_(v[21])); } },
    /* Cria (W) tambien se acepta como fecha: r5 no la formateaba como texto y
       Sheets convirtio cada "1/1" en el 1 de enero. Es reparable —el numero de
       cria se deduce de agrupar por uuid— asi que no bloquea. */
    { col: 23, que: 'Cria (W) tiene que ser n/m o una fecha mal interpretada',
      ok: function (v) { return /^\d+\/\d+$/.test(str_(v[22])) || v[22] instanceof Date; } },
    { col: 24, que: 'UUID (X) no puede estar vacio',
      ok: function (v) { return str_(v[23]).length > 0; } },
    { col: 25, que: 'Cargado en (Y) tiene que ser una fecha',
      ok: function (v) { return v[24] instanceof Date; } }
  ];

  var roto = false;
  forma.forEach(function (chk) {
    var malas = [];
    filas.forEach(function (v, i) {
      if (!chk.ok(v)) malas.push(i + 2);
    });
    if (malas.length) {
      roto = true;
      di('columna ' + chk.col + ' NO cierra: ' + chk.que);
      di('  ' + malas.length + ' fila(s), por ejemplo el renglon ' + malas[0] +
         ' con: ' + JSON.stringify(str_(filas[malas[0] - 2][chk.col - 1])));
    }
  });
  if (roto) {
    di('Los datos no estan en las posiciones de r5. Correr verEncabezado() y');
    di('revisar si alguien inserto o movio una columna. NO migrar asi.');
    return out;
  }
  di('Datos en las posiciones de r5: fechas, uuid, ID Parto y Cria donde tienen que estar.');

  // El texto del encabezado es informativo: la migracion lo reescribe entero.
  var real = hoja.getRange(1, 1, 1, 26).getValues()[0].map(str_);
  var distintos = [];
  ENCABEZADOS_R5.forEach(function (esp, i) {
    if (normalizar_(real[i]) !== normalizar_(esp)) {
      distintos.push('  col ' + (i + 1) + ': "' + real[i].replace(/\n/g, ' ') + '"');
    }
  });
  if (distintos.length) {
    di('Nota: ' + distintos.length + ' encabezado(s) estan escritos distinto. No importa');
    di('—la migracion los reescribe— pero quedan listados por las dudas:');
    distintos.forEach(di);
  }

  var conRodeo = 0, muertas = 0, mejorados = 0, deOtraVaca = 0;
  filas.forEach(function (v) {
    if (str_(v[17]).trim() && str_(v[17]) !== VACIO) conRodeo++;
    if (str_(v[6]) === VACIO) muertas++;
    if (String(v[10]) === 'Si') mejorados++;
    var org = str_(v[15]);
    if (org && org !== VACIO && org !== str_(v[1])) deOtraVaca++;
  });

  var criaRota = filas.filter(function (v) { return v[22] instanceof Date; }).length;

  di('Filas de datos: ' + filas.length);
  di('  con rodeo cargado a mano: ' + conRodeo + '  <- esto es lo que NO se puede perder');
  if (criaRota) {
    di('  con la columna Cria convertida en fecha: ' + criaRota + '  <- se repara al migrar');
    di('    (r5 no la formateaba como texto y Sheets leyo "1/1" como 1 de enero)');
  }
  di('  de cria muerta: ' + muertas);
  di('  con calostro mejorado: ' + mejorados);
  di('  que tomaron calostro de otra vaca: ' + deOtraVaca);
  var respaldo = ss.getSheetByName('Registros_backup_r5');
  if (respaldo) {
    di('Ya existe "Registros_backup_r5": borralo o renombralo antes de migrar.');
    return out;
  }
  di('Se va a guardar una copia intacta en "Registros_backup_r5" antes de tocar nada.');
  out.ok = true;
  return out;
}

function migrarR6() {
  var ss = SpreadsheetApp.openById(SS_ID);
  var plan = planMigracionR6_(ss);
  plan.log.forEach(function (l) { Logger.log(l); });
  if (!plan.ok) { Logger.log('>> No se migro nada.'); return; }

  var hoja = hojaRegistros_(ss);
  var respaldo = 'Registros_backup_r5';
  hoja.copyTo(ss).setName(respaldo);
  Logger.log('Respaldo guardado en ' + respaldo);

  var ultima = hoja.getLastRow();
  var viejo = ultima > 1 ? hoja.getRange(2, 1, ultima - 1, 26).getValues() : [];

  /* Cria se recalcula desde cero, agrupando por uuid, en vez de copiar lo que
     haya en la columna. Es lo que arregla las que quedaron convertidas en
     fecha, y de paso no depende de un valor que ya se demostro fragil: el
     numero de cria ES la posicion dentro del parto. */
  var porParto = {};
  viejo.forEach(function (v) {
    var u = str_(v[23]);
    if (!porParto[u]) porParto[u] = 0;
    porParto[u]++;
  });
  var vistas = {};

  /* Mapa de la fila vieja (A..Z) a la nueva. Los indices de la izquierda son
     los del layout r5: 12 era 'consumido' y se descarta. */
  var filas = viejo.map(function (v) {
    var muerta = String(v[6]) === VACIO;                 // G en '---': cria muerta
    var idOrigenViejo = str_(v[15]);                     // P vieja
    var origen = muerta ? VACIO
      : (idOrigenViejo && idOrigenViejo !== VACIO && idOrigenViejo !== str_(v[1]))
        ? ORIGEN_OTRA : ORIGEN_PROPIA;
    // Lo que tomo el ternero no existia como dato: se reconstruye con lo que
    // produjo la madre, mejorado si se mejoro. Es lo unico que se sabe.
    var calTernero = muerta ? VACIO
      : (String(v[10]) === 'Si' && v[11] && String(v[11]) !== VACIO ? v[11] : v[9]);
    var idOrigen = muerta ? VACIO
      : (origen === ORIGEN_PROPIA ? str_(v[1]) : idOrigenViejo);

    return [
      v[0], v[1], v[2], v[3], v[4], v[5],               // A-F igual
      v[6], v[7], v[8],                                 // G-I igual
      v[9], v[10], v[11],                               // J-L calostro madre, igual
      v[13],                                            // N vieja -> M: lts madre
      muerta ? VACIO : str_(v[10]),                     // N nueva: copia de Mejorado (K)
      origen, idOrigen, calTernero, v[14],              // O-R: lo del ternero
      v[16], v[17], '', v[18],                          // Q,R,S viejas -> R,S,(T caravana vacia),U
      v[19], v[20],                                     // T,U viejas -> V,W
      v[21], criaDe_(v, porParto, vistas), v[23], v[24], v[25],
      '', false                                         // AB Anulada, AC Cargado a DC
    ];
  });

  hoja.clear();
  // Los formatos van ANTES de los datos: si no, "1/1" vuelve a convertirse en
  // el 1 de enero, que es exactamente lo que estamos arreglando.
  aplicarFormatos_(hoja);
  hoja.getRange(1, 1, 1, ENCABEZADOS.length).setValues([ENCABEZADOS]).setFontWeight('bold');
  if (filas.length) {
    hoja.getRange(2, 1, filas.length, ANCHO_FILA).setValues(filas);
  }
  hoja.setFrozenRows(1);
  if (hoja.getName() !== HOJA_FORMATO) hoja.setName(HOJA_FORMATO);

  Logger.log('Migradas ' + filas.length + ' filas a r6. Hoja: ' + hoja.getName());
  Logger.log('La columna Cria quedo como texto (1/1, 1/2, 2/2), no como fecha.');
  Logger.log('Revisa que la columna S (Rodeo) conserve lo que cargo Nahuel.');
  Logger.log('Despues: correr configurarDC() si todavia no existe la vista.');
}

/**
 * Genera el token compartido y lo guarda en Script Properties.
 * Copiar el valor que imprime y cargarlo en la tablet. No se guarda en el repo.
 */
function generarToken() {
  var token = Utilities.getUuid().replace(/-/g, '') +
              Utilities.getUuid().replace(/-/g, '').substring(0, 8);
  PropertiesService.getScriptProperties().setProperty('TOKEN', token);
  Logger.log('TOKEN = ' + token);
  return token;
}

/**
 * Formatos de columna: IDs y hora como texto, fechas como fecha.
 *
 * Hay que aplicarlos ANTES de escribir los valores. Si no, Sheets interpreta
 * lo que le mandes segun el formato que haya: es lo que le paso a la columna
 * Cria en r5, que no estaba en esta lista y convirtio cada "1/1" en el 1 de
 * enero. Un dato que se pierde en la escritura no se recupera cambiando el
 * formato despues.
 */
function aplicarFormatos_(hoja) {
  var n = hoja.getMaxRows() - 1;
  var texto = ['id_vaca', 'hora', 'id_ternero', 'id_vaca_origen', 'caravana_senasa', 'id_parto', 'cria', 'uuid'];
  texto.forEach(function (k) { hoja.getRange(2, COL[k] + 1, n, 1).setNumberFormat('@'); });
  hoja.getRange(2, COL.fecha + 1, n, 1).setNumberFormat('dd/MM/yyyy');
  hoja.getRange(2, COL.cargado_en + 1, n, 1).setNumberFormat('dd/MM/yyyy HH:mm');
}

function configurarFormatos() {
  var hoja = hojaRegistros_(SpreadsheetApp.openById(SS_ID));
  aplicarFormatos_(hoja);
  hoja.getRange(1, 1, 1, ENCABEZADOS.length).setValues([ENCABEZADOS]).setFontWeight('bold');
  hoja.setFrozenRows(1);
}
