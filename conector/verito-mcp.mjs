#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// Conector MCP de Verito · Gestión SST  (https://verito.solunetpro.com)
//
// Claude Code (o cualquier cliente MCP) ejecuta este archivo por stdio. El conector
// abre un puente local en 127.0.0.1 al que se conecta la app Verito abierta en el
// navegador (Ajustes → Claude Code). Cada herramienta se reenvía a la app, que la
// ejecuta con sus propios datos y cálculos. El puente solo escucha en este
// computador y solo acepta la app Verito: los datos no pasan por ningún servidor.
//
// Requisitos: Node.js 18 o superior. Sin dependencias.
// Instalación:  claude mcp add --scope user verito node /ruta/a/verito-mcp.mjs
// Variables opcionales: VERITO_PUERTO (por defecto 47321).
// ─────────────────────────────────────────────────────────────────────────────
import http from "node:http";
import readline from "node:readline";
import { randomUUID } from "node:crypto";

const VERSION = "1.0.0";
const PUERTO = Number(process.env.VERITO_PUERTO) || 47321;
const ORIGENES = new Set([
  "https://verito.solunetpro.com",
  "http://localhost:4173", "http://127.0.0.1:4173",
  "http://localhost:5173", "http://127.0.0.1:5173",
  ...String(process.env.VERITO_ORIGENES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);
const ESPERA_COLA = 25_000;      // la app espera pedidos hasta 25 s por consulta
const ENTREGA_MAX = 10_000;      // si nadie recoge el pedido en 10 s, Verito no está abierta
const RESPUESTA_MAX = 90_000;    // tiempo máximo para que la app responda
const VIGENCIA_APP = 45_000;     // la app se da por conectada si consultó hace menos de esto
const ARRANQUE = 20_000;         // recién abierto el puente, Verito puede tardar hasta ~15 s en volver a consultar

const NO_CONECTADA =
  "Verito no está conectada. Pídele al usuario que abra Verito en Chrome o Edge en este computador " +
  "(https://verito.solunetpro.com), vaya a Ajustes → Claude Code y active «Conectar con Claude Code». " +
  "La pestaña o la ventana de Verito debe quedar abierta mientras se usa.";

const log = (...a) => process.stderr.write(`[verito-mcp] ${a.join(" ")}\n`);

// ═════════════════════════════ Herramientas ═════════════════════════════
const empresa = { type: "string", description: "Id de la empresa (de listar_empresas) o su nombre." };
const LEER = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const ESCRIBIR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const TIPOS_EVAL = ["res0312", "pesv", "legalamb", "iso45001", "iso14001", "iso9001"];
const camposEmpresa = {
  nombre: { type: "string", description: "Razón social" }, nit: { type: "string" }, actividad: { type: "string", description: "Actividad económica" },
  ciiu: { type: "string" }, ciudad: { type: "string" }, departamento: { type: "string" }, direccion: { type: "string" },
  telefono: { type: "string" }, correo: { type: "string" }, representante: { type: "string", description: "Representante legal" },
  arl: { type: "string" }, claseRiesgo: { type: "string", enum: ["I", "II", "III", "IV", "V"], description: "Clase de riesgo ARL más alta" },
  trabajadores: { type: "integer", minimum: 0, description: "Trabajadores que cubre el SG-SST (incluye contratistas y vinculados)" },
  vehiculos: { type: "integer", minimum: 0, description: "Vehículos propios, arrendados o de terceros al servicio de la empresa" },
  conductores: { type: "integer", minimum: 0, description: "Conductores contratados" },
  misionalidad: { type: "integer", enum: [1, 2], description: "PESV: 1 si presta servicios de transporte, 2 las demás" },
  administraVias: { type: "boolean", description: "PESV: ¿administra vías o infraestructura vial?" },
  responsableSst: { type: "string", description: "Responsable del SG-SST" }, sedes: { type: "string" }, notas: { type: "string" },
  sectores: { type: "array", items: { type: "string" }, description: "Sectores (ver los válidos en el error si no coinciden)" },
  contexto: { type: "array", items: { type: "string" }, description: "Preguntas de contexto que aplican (afinan la matriz legal)" },
};

const HERRAMIENTAS = [
  {
    name: "estado_verito", title: "Estado de Verito", annotations: LEER,
    description: "Comprueba si Verito está conectada y resume lo que tiene: profesional, empresas, registros y si Claude puede crear o actualizar registros. Úsala primero si no sabes si la app está abierta.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "listar_empresas", title: "Listar empresas", annotations: LEER,
    description: "Empresas que asesora el profesional, con NIT, clase de riesgo, trabajadores, grupo de estándares de la Res. 0312, nivel del PESV, número de registros y vencidos.",
    inputSchema: { type: "object", properties: { incluir_archivadas: { type: "boolean", description: "Incluir empresas archivadas (por defecto no)." } } },
  },
  {
    name: "resumen_empresa", title: "Resumen de una empresa", annotations: LEER,
    description: "Panorama completo de una empresa: perfil, lo que le aplica, registros por módulo, resultado de cada evaluación (0312, PESV, ambiental, ISO), vencimientos, acciones abiertas y riesgos altos.",
    inputSchema: { type: "object", properties: { empresa }, required: ["empresa"] },
  },
  {
    name: "listar_modulos", title: "Listar módulos", annotations: LEER,
    description: "Módulos de registros de Verito (trabajadores, inspecciones, accidentes, IPEVR, vehículos, residuos, acciones…) con su id, código de formato y norma. Con «empresa», incluye cuántos registros tiene cada uno.",
    inputSchema: { type: "object", properties: { sistema: { type: "string", enum: ["sst", "pesv", "amb", "iso", "gen"], description: "Filtrar por sistema: sst, pesv, amb (ambiental), iso o gen (gestión)." }, empresa } },
  },
  {
    name: "describir_modulo", title: "Campos de un módulo", annotations: LEER,
    description: "Campos de un módulo (clave, etiqueta, tipo, opciones válidas y obligatorios) y el formato de cada tipo de valor. Úsala antes de crear_registro o actualizar_registro.",
    inputSchema: { type: "object", properties: { modulo: { type: "string", description: "Id del módulo (de listar_modulos), p. ej. inspecciones, accidentes, acciones." } }, required: ["modulo"] },
  },
  {
    name: "buscar_registros", title: "Buscar registros", annotations: LEER,
    description: "Busca registros por empresa, módulo, texto, rango de fechas o estado. Devuelve id, título, estado, fecha y enlace para abrirlo en Verito. Sin empresa, busca en todas las activas.",
    inputSchema: {
      type: "object",
      properties: {
        empresa, modulo: { type: "string", description: "Id del módulo." },
        texto: { type: "string", description: "Texto a buscar en cualquier campo (sin distinguir tildes ni mayúsculas)." },
        desde: { type: "string", description: "Fecha inicial AAAA-MM-DD (usa la fecha principal del módulo)." },
        hasta: { type: "string", description: "Fecha final AAAA-MM-DD." },
        estado: { type: "string", description: "Filtrar por estado visible, p. ej. Abierta, Vencida, Cerrada, Conforme." },
        limite: { type: "integer", minimum: 1, maximum: 200, description: "Máximo de resultados (por defecto 30)." },
      },
    },
  },
  {
    name: "ver_registro", title: "Ver un registro", annotations: LEER,
    description: "Contenido completo de un registro: cada campo con su clave, etiqueta y valor, resultado de la lista de verificación con sus hallazgos, asistentes y adjuntos.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Id del registro (de buscar_registros)." } }, required: ["id"] },
  },
  {
    name: "vencimientos", title: "Vencimientos y plazos", annotations: LEER,
    description: "Vencidos y próximos a vencer: SOAT, técnico-mecánica, licencias, exámenes médicos, extintores, EPP, plazos del FURAT y de investigación, acciones correctivas, documentos, comités y la licencia SST del profesional.",
    inputSchema: {
      type: "object",
      properties: {
        empresa, dias: { type: "integer", minimum: 0, maximum: 730, description: "Días hacia adelante (por defecto 30)." },
        incluir_vencidos: { type: "boolean", description: "Incluir los ya vencidos (por defecto sí)." },
      },
    },
  },
  {
    name: "ver_evaluacion", title: "Ver una evaluación", annotations: LEER,
    description: "Resultado de una evaluación de la empresa: autoevaluación de estándares mínimos (res0312), diagnóstico del PESV (pesv), cumplimiento legal ambiental (legalamb) o autodiagnósticos ISO 45001, 14001 y 9001. Incluye puntaje, valoración, avance por grupo y los ítems que no cumple o faltan por calificar.",
    inputSchema: { type: "object", properties: { empresa, tipo: { type: "string", enum: TIPOS_EVAL }, anio: { type: "integer", description: "Año (por defecto el más reciente)." } }, required: ["empresa", "tipo"] },
  },
  {
    name: "ver_indicadores", title: "Indicadores del SG-SST", annotations: LEER,
    description: "Indicadores del artículo 30 de la Res. 0312 de 2019 (frecuencia, severidad, mortalidad, prevalencia, incidencia y ausentismo) por mes y del año, e indicadores de gestión (plan anual, capacitación, inspecciones, acciones, exámenes).",
    inputSchema: { type: "object", properties: { empresa, anio: { type: "integer", description: "Año (por defecto el actual)." } }, required: ["empresa"] },
  },
  {
    name: "buscar_normas", title: "Buscar en el normograma", annotations: LEER,
    description: "Busca en el normograma de Verito (normas de SST, seguridad vial y ambientales de Colombia) con el requisito, los artículos, la evidencia y a quién aplica. Con «empresa», muestra solo las que le aplican.",
    inputSchema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Palabras clave: alturas, 1072, COPASST, RESPEL…" },
        tema: { type: "string" }, empresa,
        ambiental: { type: "boolean", description: "Buscar en las obligaciones ambientales en lugar de SST." },
        limite: { type: "integer", minimum: 1, maximum: 100, description: "Máximo de resultados (por defecto 20)." },
      },
    },
  },
  {
    name: "crear_registro", title: "Crear un registro", annotations: ESCRIBIR,
    description: "Crea un registro en un módulo de una empresa (p. ej. una inspección, una acción correctiva, una capacitación, un trabajador). Usa describir_modulo antes para conocer las claves y opciones. Si falta un obligatorio o un valor no es válido, no guarda nada y explica qué corregir. Firmas, fotos y archivos se agregan desde la app.",
    inputSchema: {
      type: "object",
      properties: { empresa, modulo: { type: "string", description: "Id del módulo." }, datos: { type: "object", description: "Valores por clave de campo, p. ej. {\"tipo\": \"Extintores\", \"fecha\": \"2026-12-03T09:00\", \"area\": \"Bodega\"}." } },
      required: ["empresa", "modulo", "datos"],
    },
  },
  {
    name: "actualizar_registro", title: "Actualizar un registro", annotations: ESCRIBIR,
    description: "Cambia campos de un registro existente (p. ej. cerrar una acción, registrar la fecha de reporte del FURAT). Solo se modifican las claves enviadas; enviar null o \"\" deja el campo vacío. No borra registros.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Id del registro." }, datos: { type: "object", description: "Valores por clave de campo." } }, required: ["id", "datos"] },
  },
  {
    name: "crear_empresa", title: "Crear una empresa", annotations: ESCRIBIR,
    description: "Crea una empresa asesorada. Con trabajadores y clase de riesgo, Verito calcula el grupo de estándares de la Res. 0312; con vehículos, conductores y misionalidad, el nivel del PESV.",
    inputSchema: { type: "object", properties: { datos: { type: "object", properties: camposEmpresa, required: ["nombre"] } }, required: ["datos"] },
  },
  {
    name: "actualizar_empresa", title: "Actualizar una empresa", annotations: ESCRIBIR,
    description: "Cambia datos del perfil de una empresa (trabajadores, clase de riesgo, ARL, flota, sectores…). Solo se modifican las claves enviadas.",
    inputSchema: { type: "object", properties: { empresa, datos: { type: "object", properties: camposEmpresa } }, required: ["empresa", "datos"] },
  },
  {
    name: "calificar_evaluacion", title: "Calificar una evaluación", annotations: ESCRIBIR,
    description: "Califica ítems de una evaluación de la empresa para un año (crea la evaluación si no existe). Valores: en res0312 C, NC, NAJ (no aplica justificado) o NAN (no aplica sin justificar); en las demás C, P (parcial), NC o NA. Devuelve el nuevo puntaje.",
    inputSchema: {
      type: "object",
      properties: {
        empresa, tipo: { type: "string", enum: TIPOS_EVAL }, anio: { type: "integer", description: "Año (por defecto el actual)." },
        calificaciones: {
          type: "array", minItems: 1,
          items: { type: "object", properties: { codigo: { type: "string", description: "Código del ítem, p. ej. 1.1.1, Paso 5, 6.1.2." }, valor: { type: "string" }, nota: { type: "string", description: "Observación o evidencia." } }, required: ["codigo", "valor"] },
        },
      },
      required: ["empresa", "tipo", "calificaciones"],
    },
  },
];
const NOMBRES = new Set(HERRAMIENTAS.map((h) => h.name));

const INSTRUCCIONES = `Verito guarda los registros de Seguridad y Salud en el Trabajo (SG-SST, PESV, gestión ambiental e ISO) de las empresas que asesora un profesional SST en Colombia.
- Empieza con listar_empresas o resumen_empresa. Las empresas se pueden indicar por id o por nombre.
- Antes de crear o actualizar registros, usa describir_modulo para conocer las claves de los campos y sus opciones válidas.
- Fechas: AAAA-MM-DD; fecha y hora: AAAA-MM-DDTHH:MM.
- Las herramientas trabajan sobre la app Verito abierta en el navegador del usuario. Si no está conectada, pídele que la abra y active Ajustes → Claude Code.
- Desde aquí no se borran registros. Firmas, fotos y archivos se agregan en la app.
- Los registros pueden tener datos personales y de salud de trabajadores: úsalos solo para lo que pida el usuario.
- La información normativa es de referencia: recomienda verificar su vigencia en la fuente oficial.`;

// ═════════════════════════════ Puente con la app ═════════════════════════════
const cola = [];                 // pedidos sin entregar a la app
const esperando = new Set();     // consultas abiertas de la app (respuestas HTTP pendientes)
const pendientes = new Map();    // id del pedido → { resolver, timers }
let ultimoContacto = 0;
let infoApp = null;
let inicioPuente = 0;
let modo = "iniciando";          // primario (abre el puerto) | secundario (otra sesión lo tiene)

const json = (res, code, obj) => {
  if (res.writableEnded) return;
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
};
const hostValido = (req) => [`127.0.0.1:${PUERTO}`, `localhost:${PUERTO}`].includes(String(req.headers.host ?? "").toLowerCase());

function leerCuerpo(req, max = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const partes = [];
    req.on("data", (c) => { n += c.length; if (n > max) { reject(new Error("cuerpo demasiado grande")); req.destroy(); } else partes.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(partes).toString("utf8") || "{}")); } catch { reject(new Error("JSON inválido")); } });
    req.on("error", reject);
  });
}

function entregar() {
  while (cola.length && esperando.size) {
    const res = esperando.values().next().value;
    esperando.delete(res);
    clearTimeout(res._espera);
    const pedidos = cola.splice(0);
    for (const p of pedidos) { const pd = pendientes.get(p.id); if (pd) clearTimeout(pd.entrega); }
    json(res, 200, { conector: VERSION, pedidos });
  }
}

const appConectada = () => esperando.size > 0 || Date.now() - ultimoContacto < VIGENCIA_APP;

function pedirALaApp(herramienta, args) {
  // Recién abierto el puente se espera a que Verito vuelva a consultar; después, sin app se responde de una vez.
  const restanteArranque = ARRANQUE - (Date.now() - inicioPuente);
  const conectada = appConectada();
  if (!conectada && restanteArranque <= 0) return Promise.resolve({ ok: false, error: NO_CONECTADA });
  const maxEntrega = conectada ? ENTREGA_MAX : Math.max(ENTREGA_MAX, restanteArranque);
  const id = randomUUID();
  return new Promise((resolver) => {
    const fin = (r) => {
      const p = pendientes.get(id);
      if (!p) return;
      pendientes.delete(id);
      clearTimeout(p.entrega); clearTimeout(p.limite);
      const i = cola.findIndex((x) => x.id === id);
      if (i >= 0) cola.splice(i, 1);
      resolver(r);
    };
    pendientes.set(id, {
      resolver: fin,
      entrega: setTimeout(() => fin({ ok: false, error: NO_CONECTADA }), maxEntrega),
      limite: setTimeout(() => fin({ ok: false, error: "Verito no respondió a tiempo. Revisa que siga abierta (que la pestaña no esté suspendida) e intenta de nuevo." }), RESPUESTA_MAX),
    });
    cola.push({ id, herramienta, args: args ?? {} });
    entregar();
  });
}

async function manejar(req, res) {
  try {
    if (!hostValido(req)) return json(res, 403, { error: "host no permitido" });
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${PUERTO}`);
    const origen = req.headers.origin;

    // ── Rutas de la app Verito (desde el navegador) ──
    if (url.pathname === "/verito/cola" || url.pathname === "/verito/respuesta") {
      if (!origen || !ORIGENES.has(origen)) return json(res, 403, { error: "origen no permitido" });
      res.setHeader("Access-Control-Allow-Origin", origen);
      res.setHeader("Vary", "Origin");
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Private-Network": "true", "Access-Control-Max-Age": "600" });
        return res.end();
      }
      ultimoContacto = Date.now();
      if (url.pathname === "/verito/cola" && req.method === "GET") {
        infoApp = { version: url.searchParams.get("app"), cambios: url.searchParams.get("cambios") === "1", origen };
        if (cola.length) { esperando.add(res); return entregar(); }
        res._espera = setTimeout(() => { esperando.delete(res); json(res, 200, { conector: VERSION, pedidos: [] }); }, ESPERA_COLA);
        esperando.add(res);
        res.on("close", () => { if (esperando.delete(res)) clearTimeout(res._espera); });
        return;
      }
      if (url.pathname === "/verito/respuesta" && req.method === "POST") {
        const r = await leerCuerpo(req);
        pendientes.get(r?.id)?.resolver(r);
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: "método no permitido" });
    }

    // ── Rutas para otras sesiones del conector en este computador (nunca desde un navegador) ──
    if (origen || req.headers["sec-fetch-site"]) return json(res, 403, { error: "origen no permitido" });
    if (url.pathname === "/verito/reenviar" && req.method === "POST") {
      const r = await leerCuerpo(req);
      if (!NOMBRES.has(r?.herramienta)) return json(res, 400, { ok: false, error: "herramienta desconocida" });
      return json(res, 200, await pedirALaApp(r.herramienta, r.args));
    }
    if (url.pathname === "/verito/estado" && req.method === "GET") return json(res, 200, { verito: true, conector: VERSION, app: appConectada() ? infoApp : null });
    return json(res, 404, { error: "no encontrado" });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e?.message ?? e) });
  }
}

function abrirPuente() {
  return new Promise((resolve) => {
    const s = http.createServer(manejar);
    s.once("error", (e) => {
      if (e.code !== "EADDRINUSE") log("no se pudo abrir el puente:", e.message);
      modo = "secundario";
      resolve(false);
    });
    s.listen(PUERTO, "127.0.0.1", () => { modo = "primario"; inicioPuente = Date.now(); log(`puente listo en http://127.0.0.1:${PUERTO}`); resolve(true); });
  });
}

/** POST local a la sesión que tiene el puerto (sin cabecera Origin). */
function postLocal(ruta, cuerpo) {
  return new Promise((resolve, reject) => {
    const datos = Buffer.from(JSON.stringify(cuerpo));
    const req = http.request({ host: "127.0.0.1", port: PUERTO, path: ruta, method: "POST", headers: { "content-type": "application/json", "content-length": datos.length } }, (res) => {
      const partes = [];
      res.on("data", (c) => partes.push(c));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, cuerpo: JSON.parse(Buffer.concat(partes).toString("utf8")) }); }
        catch { resolve({ status: res.statusCode, cuerpo: null }); }
      });
    });
    req.setTimeout(RESPUESTA_MAX + 5_000, () => req.destroy(new Error("tiempo agotado")));
    req.on("error", reject);
    req.end(datos);
  });
}

async function llamar(herramienta, args) {
  if (modo === "primario") return pedirALaApp(herramienta, args);
  try {
    const r = await postLocal("/verito/reenviar", { herramienta, args });
    if (r.cuerpo && typeof r.cuerpo.ok === "boolean") return r.cuerpo;
    return { ok: false, error: `El puerto ${PUERTO} lo está usando otro programa. Cierra ese programa o define otro puerto con la variable VERITO_PUERTO.` };
  } catch {
    // La sesión que tenía el puente se cerró: esta lo toma
    if (await abrirPuente()) return pedirALaApp(herramienta, args);
    return { ok: false, error: `No se pudo abrir el puente en el puerto ${PUERTO}.` };
  }
}

// ═════════════════════════════ Protocolo MCP (stdio) ═════════════════════════════
const enviar = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const resultado = (id, result) => enviar({ jsonrpc: "2.0", id, result });
const error = (id, code, message) => enviar({ jsonrpc: "2.0", id, error: { code, message } });

async function atender(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return; // respuestas o basura
  const { id, method, params } = msg;
  const esPeticion = id !== undefined && id !== null;
  switch (method) {
    case "initialize": {
      const pedida = params?.protocolVersion;
      return resultado(id, {
        protocolVersion: typeof pedida === "string" && /^\d{4}-\d{2}-\d{2}$/.test(pedida) ? pedida : "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "verito", title: "Verito · Gestión SST", version: VERSION },
        instructions: INSTRUCCIONES,
      });
    }
    case "ping":
      return esPeticion && resultado(id, {});
    case "tools/list":
      return resultado(id, { tools: HERRAMIENTAS });
    case "tools/call": {
      const nombre = params?.name;
      if (!NOMBRES.has(nombre)) return error(id, -32602, `Herramienta desconocida: ${nombre}`);
      const r = await llamar(nombre, params?.arguments ?? {});
      if (nombre === "estado_verito" && !r.ok && r.error === NO_CONECTADA)
        return resultado(id, { content: [{ type: "text", text: JSON.stringify({ conectada: false, conector: VERSION, puerto: PUERTO, que_hacer: NO_CONECTADA }, null, 1) }] });
      if (!r.ok) return resultado(id, { content: [{ type: "text", text: String(r.error ?? "Error desconocido en Verito.") }], isError: true });
      const texto = typeof r.resultado === "string" ? r.resultado : JSON.stringify(r.resultado, null, 1);
      return resultado(id, { content: [{ type: "text", text: texto }] });
    }
    default:
      if (esPeticion && !method.startsWith("notifications/")) return error(id, -32601, `Método no soportado: ${method}`);
  }
}

process.stdout.on("error", () => process.exit(0));
await abrirPuente();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (linea) => {
  if (!linea.trim()) return;
  let msg;
  try { msg = JSON.parse(linea); } catch { return error(null, -32700, "JSON inválido"); }
  for (const m of Array.isArray(msg) ? msg : [msg]) {
    atender(m).catch((e) => { log("error:", e?.stack ?? e); if (m?.id !== undefined) error(m.id, -32603, String(e?.message ?? e)); });
  }
});
rl.on("close", () => process.exit(0));
