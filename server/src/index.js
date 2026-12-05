import Fastify from 'fastify'
import { createHash } from 'node:crypto'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import { conContexto, pool, esFallaDeInfraestructura } from './db.js'
import { validarPeriodos } from './periodos-reglas.js'
import { instalarCierreOrdenado } from './ciclo-vida.js'
import { verificarToken, AuthNoDisponible } from './auth.js'
import { crearEnviadorResend } from './correo.js'
import { crearConsultaConCache, rncValido, limpiarRnc } from './dgii.js'
import { validarParametros } from './parametros.js'
import { puedeLeer, leeCompleta, proyectarParaRol } from './lectura.js'

// Colecciones que el frontend puede sincronizar (las mismas claves que hoy
// usa localStorage, sin el prefijo `cielo-`). Todo lo demás se rechaza.
export const COLECCIONES = new Set([
  'empresa', 'empleados', 'periodos', 'prestamos', 'aumentos', 'licencias',
  'bandas-salariales', 'liquidaciones', 'saldo-isr', 'feriados',
  'disfrutes-vacaciones', 'retribuciones-complementarias',
  'conceptos-personalizados', 'agenda-custom', 'agenda-done', 'horas-extras',
])

// Matriz de roles (definida por Erick, 2026-11-26). Qué puede VER cada rol vive en lectura.js; aquí, qué
// puede ESCRIBIR. El super admin (administración del software) entra
// como 'admin' y puede todo.
//  - admin     «Gerente de nómina / administrador»: acceso completo.
//  - analista  «Analista de nómina y recursos humanos»: todo menos la configuración de la empresa, los
//              catálogos (conceptos personalizados, bandas salariales, feriados) y la administración de usuarios.
//  - auxiliar  «Auxiliar de nómina / recursos humanos»: solo captura (horas extras, licencias, vacaciones,
//              préstamos y avances). No toca períodos (no procesa, cierra, paga ni reabre), no liquida,
//              no registra aumentos ni altas/bajas de empleados.
// Los roles anteriores (gerente supervisor, rrhh, contador) siguen existiendo en la base de datos de quien ya
// estaba invitado: se tratan como «analista» (ROL_ANTERIOR) sin tocar sus datos, así el orden de despliegue
// no puede dejar a nadie sin acceso.
// Limitación: el permiso es por colección completa (el servidor guarda cada colección como un documento),
// no por campo. Por eso el auxiliar no escribe la colección de períodos: cerrar o pagar vive ahí junto a los ajustes.
const ROL_ANTERIOR = { gerente: 'analista', rrhh: 'analista', contador: 'analista' }
export const ROLES_VALIDOS = new Set(['admin', 'analista', 'auxiliar'])
export const normalizarRol = (rol) => ROL_ANTERIOR[rol] ?? rol
const SIN_CONFIGURACION = new Set(['empresa', 'conceptos-personalizados', 'bandas-salariales', 'feriados'])
export const PERMISOS_ESCRITURA = {
  admin: new Set(COLECCIONES),
  analista: new Set([...COLECCIONES].filter(c => !SIN_CONFIGURACION.has(c))),
  auxiliar: new Set(['horas-extras', 'licencias', 'disfrutes-vacaciones', 'prestamos', 'agenda-custom', 'agenda-done']),
}
export const puedeEscribir = (rol, coleccion) => PERMISOS_ESCRITURA[normalizarRol(rol)]?.has(coleccion) ?? false
// Envío de comprobantes por correo: quien gestiona la nómina.
const ROLES_ENVIO_CORREO = new Set(['admin', 'analista'])

// Limitador de ventana deslizante en memoria, por usuario VERIFICADO (la clave
// es el uid del token ya validado, no una cabecera que el cliente pueda falsear).
// Una sola instancia de la API: suficiente; con varias habría que moverlo a Redis.
function crearLimitador() {
  const cubos = new Map()
  const t = setInterval(() => {
    const ahora = Date.now()
    // La ventana más larga es de una hora (empresas, correos): no se borra antes.
    for (const [k, v] of cubos) if (!v.length || ahora - v[v.length - 1] > VENTANA_MAX_MS) cubos.delete(k)
  }, 60_000)
  t.unref()
  // `n` = unidades que consume la petición (p. ej. correos de un lote). Si el
  // lote no cabe, no se consume nada: se rechaza entero.
  return function excede(clave, max, ventanaMs, n = 1) {
    const ahora = Date.now()
    const arr = (cubos.get(clave) ?? []).filter(x => ahora - x < ventanaMs)
    const pasa = arr.length + n > max
    if (!pasa || n === 1) for (let i = 0; i < n; i++) arr.push(ahora)
    cubos.set(clave, arr)
    return pasa
  }
}

const VENTANA_MAX_MS = 3_600_000
const HISTORIAL_VERSIONES = 20
const MAX_EMPRESAS_POR_USUARIO = 3
const UID_OK = /^[A-Za-z0-9:_.@-]{1,128}$/

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function buildApp({
  projectId, origins, verify = verificarToken,
  limites = { general: 240, escritura: 40, empresas: 5, correos: 600 }, logger = true,
  // Tope de peticiones por IP y minuto (incluye las que no traen token).
  limiteIp = 600,
  // Cuotas de almacenamiento: total por empresa (colecciones vigentes) y
  // tamaño del historial de versiones por colección.
  cuotas = { empresaBytes: 100 * 1024 * 1024, historialBytes: 30 * 1024 * 1024 },
  enviarCorreo = null,
  // Dirección pública de la web: va en el enlace del correo de invitación (nunca sale del cliente).
  webUrl = 'https://cieloerp.com',
  consultarRnc = crearConsultaConCache(),
  // Correos (verificados) de los super admin de la plataforma. Vienen de la
  // variable SUPERADMIN_EMAILS del servidor, nunca del código ni de la base.
  superadmins = [],
  // Transición: mientras el frontend no tenga la pantalla "sin empresa", un
  // usuario sin empresa puede seguir creando la suya. Apagar con
  // AUTOREGISTRO_EMPRESAS=false cuando las empresas se creen solo por el super admin.
  autoregistro = true,
} = {}) {
  const SUPER = new Set(superadmins.map(e => e.trim().toLowerCase()).filter(Boolean))
  // Registro de errores de la plataforma (consola de super admin). Es de mejor
  // esfuerzo: nunca debe provocar otro error ni guarda cuerpos de petición.
  const huellaDe = (origen, mensaje, ruta) =>
    createHash('sha1').update(`${origen}|${mensaje}|${ruta}`).digest('hex').slice(0, 20)
  async function registrarError({ origen, mensaje, detalle = '', ruta = '', uid, empresaId = null }) {
    if (!uid) return
    try {
      const m = String(mensaje || 'Error sin mensaje').slice(0, 500)
      const r = String(ruta).slice(0, 200)
      await conContexto({ uid }, async (c) => {
        let emp = null
        if (empresaId && UUID.test(empresaId)) {
          const ok = await c.query('SELECT 1 FROM miembros WHERE empresa_id = $1 AND uid = $2', [empresaId, uid])
          if (ok.rowCount) emp = empresaId
        }
        await c.query(
          `INSERT INTO errores (huella, origen, mensaje, detalle, ruta, empresa_id, uid)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [huellaDe(origen, m, r), origen, m, String(detalle).slice(0, 3000), r, emp, uid])
      })
    } catch { /* el registro de errores nunca rompe la petición */ }
  }

  const app = Fastify({
    logger: logger && { redact: ['req.headers.authorization', 'req.headers.cookie'] },
    bodyLimit: 25 * 1024 * 1024,
    trustProxy: true,
    // Detrás de un balanceador (Cloudflare / DigitalOcean) el keep-alive del servidor debe ser MAYOR que el
    // del balanceador; el de Node (5 s) provoca 502 esporádicos cuando el balanceador reutiliza una conexión
    // que el servidor ya cerró.
    keepAliveTimeout: 65_000,
    requestTimeout: 120_000,
    forceCloseConnections: 'idle',
  })
  const excede = crearLimitador()

  // Cierre ordenado: durante el cierre cada respuesta lleva `Connection: close`. Sin esto, una conexión
  // keep-alive que acaba de recibir su respuesta queda abierta (hasta 65 s) y app.close() no termina.
  app.decorate('cerrando', false)
  app.addHook('onSend', async (req, reply) => { if (app.cerrando) reply.header('connection', 'close') })

  app.register(helmet, { global: true })
  // Tope por IP contra inundaciones (incluye peticiones sin token). La IP sale
  // de CF-Connecting-IP (la fija Cloudflare; X-Forwarded-For lo puede escribir
  // el cliente). Es una defensa gruesa; el límite fino es por usuario, abajo.
  // OJO: el plugin solo limita rutas declaradas DESPUÉS de cargarse; por eso
  // todas las rutas viven dentro del plugin `rutas`, registrado más abajo.
  app.register(rateLimit, {
    max: limiteIp, timeWindow: '1 minute',
    keyGenerator: (req) => String(req.headers['cf-connecting-ip'] ?? req.ip),
  })

  app.setErrorHandler((err, req, reply) => {
    // Base caída, red cortada o pool saturado: el servicio no está disponible un momento. Se responde 503
    // con Retry-After (el cliente reintenta solo) en vez de un 500 que parece un fallo de código.
    if (esFallaDeInfraestructura(err)) {
      req.log.error({ err }, 'infraestructura no disponible')
      reply.header('Retry-After', '5')
      return reply.code(503).send({ error: 'Servicio no disponible por un momento, reintenta en unos segundos', codigo: 'no_disponible' })
    }
    const code = err.statusCode ?? 500
    if (code >= 500) {
      req.log.error({ err }, 'error interno')
      void registrarError({ origen: 'api', mensaje: err.message, detalle: err.stack, ruta: `${req.method} ${req.routeOptions?.url ?? ''}`, uid: req.user?.uid })
      return reply.code(500).send({ error: 'Error interno' })
    }
    return reply.code(code).send({ error: code === 429 ? 'Demasiadas peticiones' : (err.message || 'Petición inválida') })
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'No encontrado' }))

  app.register(cors, {
    origin: origins?.length ? origins : false,
    methods: ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
  })

  app.register(async function rutas(app) {

  // La comprobación de la base se reutiliza 5 s: /health es público y no debe
  // servir para agotar las conexiones del pool.
  let salud = { hasta: 0, promesa: null }
  app.get('/health', async () => {
    if (Date.now() > salud.hasta) {
      salud = { hasta: Date.now() + 5000, promesa: pool.query('SELECT 1') }
      salud.promesa.catch(() => { salud.hasta = 0 })
    }
    await salud.promesa
    return { ok: true }
  })

  // Todas las rutas /api exigen un ID token de Firebase válido.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return
    const h = req.headers.authorization ?? ''
    const token = h.startsWith('Bearer ') ? h.slice(7) : ''
    if (!token) return reply.code(401).send({ error: 'No autenticado' })
    try {
      req.user = await verify(token, projectId)
    } catch (err) {
      // No se pudo contactar al servicio de llaves de Google: no es culpa del token, así que NO se responde
      // 401 (el cliente lo tomaría por sesión vencida); se responde 503 para que reintente.
      if (err instanceof AuthNoDisponible) {
        reply.header('Retry-After', '5')
        return reply.code(503).send({ error: 'Servicio de autenticación no disponible, reintenta en unos segundos', codigo: 'auth_no_disponible' })
      }
      return reply.code(401).send({ error: 'Token inválido' })
    }
    if (!req.user.emailVerified) {
      return reply.code(403).send({ error: 'Verifica tu correo para usar la plataforma' })
    }
    req.user.esSuperadmin = !!req.user.email && SUPER.has(req.user.email.toLowerCase())
    const uid = req.user.uid
    const escribe = req.method === 'PUT' || req.method === 'POST' || req.method === 'DELETE'
    // La ruta se compara por su patrón, no por la URL cruda (que admite ?x=1).
    const ruta = req.routeOptions?.url
    const limitado =
      excede(`g:${uid}`, limites.general, 60_000) ||
      (escribe && excede(`w:${uid}`, limites.escritura, 60_000)) ||
      (req.method === 'POST' && ruta === '/api/empresas' && excede(`e:${uid}`, limites.empresas, 3_600_000))
    if (limitado) {
      reply.header('Retry-After', '60')
      return reply.code(429).send({ error: 'Demasiadas peticiones, espera un minuto' })
    }
  })

  const ctx = (req, extra = {}) => ({
    uid: req.user.uid, email: req.user.email, superadmin: req.user.esSuperadmin, ...extra,
  })

  app.get('/api/yo', async (req) => ({
    uid: req.user.uid, email: req.user.email, esSuperadmin: req.user.esSuperadmin,
  }))

  // Empresas a las que pertenece el usuario. Antes acepta las invitaciones
  // pendientes dirigidas a su correo (ya verificado por el token).
  app.get('/api/empresas', async (req) => {
    const { uid, email } = req.user
    return conContexto(ctx(req, { superadmin: false }), async (c) => {
      if (email) {
        const pend = await c.query(
          `SELECT id, empresa_id, rol FROM invitaciones
            WHERE email = $1 AND estado = 'pendiente' AND expira_en > now()`, [email.toLowerCase()])
        for (const inv of pend.rows) {
          await c.query(
            `INSERT INTO miembros (empresa_id, uid, email, rol) VALUES ($1, $2, $3, $4)
             ON CONFLICT (empresa_id, uid) DO NOTHING`, [inv.empresa_id, uid, email, inv.rol])
          await c.query("UPDATE invitaciones SET estado = 'aceptada' WHERE id = $1", [inv.id])
        }
      }
      // Último acceso de la persona (se actualiza como mucho cada 10 minutos).
      await c.query(
        `UPDATE miembros SET ultimo_acceso = now()
          WHERE uid = $1 AND (ultimo_acceso IS NULL OR ultimo_acceso < now() - interval '10 minutes')`, [uid])
      const r = await c.query(
        `SELECT e.id, e.nombre, e.rnc, e.estado, m.rol
           FROM miembros m JOIN empresas e ON e.id = m.empresa_id
          WHERE m.uid = $1 ORDER BY e.creado_en`, [uid])
      return r.rows.map(f => ({ ...f, rol: normalizarRol(f.rol) }))
    })
  })

  // Crea una empresa y deja al creador como admin.
  app.post('/api/empresas', async (req, reply) => {
    if (!autoregistro) return reply.code(403).send({ error: 'Las empresas las crea el administrador de Cielo' })
    const { uid, email } = req.user
    const nombre = String(req.body?.nombre ?? '').slice(0, 200)
    const id = await conContexto({ uid }, async (c) => {
      const n = await c.query('SELECT count(*)::int AS n FROM empresas WHERE owner_uid = $1', [uid])
      if (n.rows[0].n >= MAX_EMPRESAS_POR_USUARIO) return null
      const e = await c.query(
        'INSERT INTO empresas (nombre, owner_uid) VALUES ($1, $2) RETURNING id', [nombre, uid])
      const empresaId = e.rows[0].id
      await c.query("SELECT set_config('app.empresa_id', $1, true)", [empresaId])
      await c.query(
        "INSERT INTO miembros (empresa_id, uid, email, rol) VALUES ($1, $2, $3, 'admin')",
        [empresaId, uid, email])
      return empresaId
    })
    if (!id) return reply.code(409).send({ error: 'Límite de empresas alcanzado' })
    return reply.code(201).send({ id, nombre, rol: 'admin' })
  })

  // Registra que un super admin entró a una empresa ajena. Las lecturas se
  // deduplican 10 minutos; toda escritura se registra siempre.
  async function registrarAcceso(c, req, empresaId) {
    const accion = `${req.method} ${req.routeOptions?.url ?? req.url}${req.params.coleccion ? ':' + req.params.coleccion : ''}`
    if (req.method === 'GET') {
      const ya = await c.query(
        `SELECT 1 FROM accesos_log WHERE empresa_id = $1 AND uid = $2 AND accion = $3
            AND creado_en > now() - interval '10 minutes' LIMIT 1`, [empresaId, req.user.uid, accion])
      if (ya.rowCount) return
    }
    await c.query(
      'INSERT INTO accesos_log (empresa_id, uid, email, accion) VALUES ($1, $2, $3, $4)',
      [empresaId, req.user.uid, req.user.email, accion])
  }

  // Resuelve la empresa de la URL y confirma que el usuario es miembro. El
  // super admin entra a cualquier empresa (con rol admin) y queda registrado.
  async function conEmpresa(req, reply, fn) {
    const empresaId = req.params.empresaId
    if (!UUID.test(empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    const { uid, esSuperadmin } = req.user
    return conContexto(ctx(req, { empresaId }), async (c) => {
      if (esSuperadmin) {
        const e = await c.query('SELECT 1 FROM empresas WHERE id = $1', [empresaId])
        if (!e.rowCount) return reply.code(404).send({ error: 'No encontrado' })
        await registrarAcceso(c, req, empresaId)
        return fn(c, 'admin')
      }
      const m = await c.query(
        `SELECT m.rol, e.estado FROM miembros m JOIN empresas e ON e.id = m.empresa_id
          WHERE m.empresa_id = $1 AND m.uid = $2`, [empresaId, uid])
      if (!m.rowCount) return reply.code(403).send({ error: 'Sin acceso a esta empresa' })
      if (m.rows[0].estado === 'suspendida') return reply.code(403).send({ error: 'Empresa suspendida — contacta a Cielo' })
      return fn(c, normalizarRol(m.rows[0].rol))
    })
  }

  // Carga masiva: todas las colecciones de la empresa en una sola petición.
  app.get('/api/empresas/:empresaId/documentos', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      const r = await c.query(
        'SELECT coleccion, datos, version FROM documentos WHERE empresa_id = $1',
        [req.params.empresaId])
      const out = {}
      for (const row of r.rows) {
        if (!puedeLeer(rol, row.coleccion)) continue
        out[row.coleccion] = { datos: proyectarParaRol(rol, row.coleccion, row.datos), version: row.version }
      }
      return out
    }))

  // Guarda una colección completa con control de concurrencia optimista:
  // `version` debe coincidir con la guardada (0 = no existe todavía), si no 409.
  app.put('/api/empresas/:empresaId/documentos/:coleccion', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      const { coleccion, empresaId } = req.params
      if (!COLECCIONES.has(coleccion)) return reply.code(400).send({ error: 'Colección no permitida' })
      if (!puedeEscribir(rol, coleccion)) return reply.code(403).send({ error: `Tu rol (${rol}) no puede modificar «${coleccion}»` })
      const { datos, version } = req.body ?? {}
      const esEstructura = datos !== null && typeof datos === 'object'   // array u objeto, no primitivos
      if (!esEstructura || !Number.isInteger(version) || version < 0) {
        return reply.code(400).send({ error: 'Cuerpo inválido' })
      }
      const uid = req.user.uid
      const json = JSON.stringify(datos)
      // Cuota por empresa: lo ya guardado en las demás colecciones + lo que llega.
      const uso = await c.query(
        `SELECT COALESCE(sum(pg_column_size(datos)), 0)::bigint AS bytes FROM documentos
          WHERE empresa_id = $1 AND coleccion <> $2`, [empresaId, coleccion])
      if (Number(uso.rows[0].bytes) + Buffer.byteLength(json) > cuotas.empresaBytes) {
        return reply.code(413).send({ error: 'La empresa alcanzó su límite de almacenamiento — contacta a Cielo' })
      }
      if (version === 0) {
        const r = await c.query(
          `INSERT INTO documentos (empresa_id, coleccion, datos, actualizado_por)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (empresa_id, coleccion) DO NOTHING RETURNING version`,
          [empresaId, coleccion, json, uid])
        if (!r.rowCount) return reply.code(409).send({ error: 'Conflicto de versión' })
        return { version: r.rows[0].version }
      }
      // 1) bloquea la fila de la versión esperada; 2) la archiva; 3) actualiza.
      // Todo en la misma transacción de conContexto: si algo falla, no queda nada a medias.
      const lock = await c.query(
        `SELECT datos FROM documentos
          WHERE empresa_id = $1 AND coleccion = $2 AND version = $3 FOR UPDATE`,
        [empresaId, coleccion, version])
      if (!lock.rowCount) return reply.code(409).send({ error: 'Conflicto de versión' })
      // Integridad de la nómina en el servidor: un período cerrado o pagado no se altera aunque
      // alguien llame a la API directamente (ver periodos-reglas.js). Solo el super admin (soporte de
      // Cielo, cada acción queda en accesos_log) puede reemplazar la colección completa: así siguen
      // funcionando «Reiniciar nómina» y las cargas de prueba de las empresas de pruebas.
      if (coleccion === 'periodos' && !req.user.esSuperadmin) {
        const violacion = validarPeriodos(lock.rows[0].datos, datos)
        if (violacion) return reply.code(422).send({ error: violacion, codigo: 'periodo_inmutable' })
      }
      await c.query(
        `INSERT INTO documentos_historial
                (empresa_id, coleccion, version, datos, actualizado_en, actualizado_por)
         SELECT empresa_id, coleccion, version, datos, actualizado_en, actualizado_por
           FROM documentos WHERE empresa_id = $1 AND coleccion = $2 AND version = $3
         ON CONFLICT DO NOTHING`,
        [empresaId, coleccion, version])
      const r = await c.query(
        `UPDATE documentos SET datos = $1, version = version + 1,
                actualizado_en = now(), actualizado_por = $2
          WHERE empresa_id = $3 AND coleccion = $4 AND version = $5
          RETURNING version`,
        [json, uid, empresaId, coleccion, version])
      const nueva = r.rows[0].version
      await c.query(
        'DELETE FROM documentos_historial WHERE empresa_id = $1 AND coleccion = $2 AND version <= $3',
        [empresaId, coleccion, nueva - HISTORIAL_VERSIONES])
      // Además del tope de versiones, el historial tiene tope de tamaño: se
      // borran las más viejas que no quepan (la más reciente se conserva siempre).
      await c.query(
        `DELETE FROM documentos_historial h USING (
           SELECT version,
                  sum(pg_column_size(datos)) OVER (ORDER BY version DESC) AS acum,
                  row_number() OVER (ORDER BY version DESC) AS n
             FROM documentos_historial WHERE empresa_id = $1 AND coleccion = $2) s
          WHERE h.empresa_id = $1 AND h.coleccion = $2 AND h.version = s.version
            AND s.n > 1 AND s.acum > $3`,
        [empresaId, coleccion, cuotas.historialBytes])
      return { version: nueva }
    }))

  // Lista las versiones guardadas de una colección (para recuperar un error).
  app.get('/api/empresas/:empresaId/documentos/:coleccion/historial', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      const { coleccion, empresaId } = req.params
      if (!COLECCIONES.has(coleccion)) return reply.code(400).send({ error: 'Colección no permitida' })
      if (!leeCompleta(rol, coleccion)) return reply.code(403).send({ error: 'Tu rol no puede ver esta información' })
      const r = await c.query(
        `SELECT version, actualizado_en, actualizado_por, pg_column_size(datos) AS bytes
           FROM documentos_historial WHERE empresa_id = $1 AND coleccion = $2
          ORDER BY version DESC`, [empresaId, coleccion])
      return r.rows
    }))

  // Devuelve el contenido de una versión anterior.
  app.get('/api/empresas/:empresaId/documentos/:coleccion/historial/:version', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      const { coleccion, empresaId, version } = req.params
      const v = Number(version)
      if (!COLECCIONES.has(coleccion) || !Number.isInteger(v)) return reply.code(400).send({ error: 'Petición inválida' })
      if (!leeCompleta(rol, coleccion)) return reply.code(403).send({ error: 'Tu rol no puede ver esta información' })
      const r = await c.query(
        `SELECT version, datos, actualizado_en, actualizado_por FROM documentos_historial
          WHERE empresa_id = $1 AND coleccion = $2 AND version = $3`, [empresaId, coleccion, v])
      return r.rowCount ? r.rows[0] : reply.code(404).send({ error: 'No encontrado' })
    }))

  // Envía comprobantes de pago por correo desde la cuenta del sistema. El
  // destinatario NUNCA viene del cliente: se toma del correo del empleado ya
  // guardado en la empresa, para que la API no sirva de relé de spam.
  const MAX_ITEMS_ENVIO = 50
  const MAX_PDF_B64 = 1_500_000
  app.post('/api/empresas/:empresaId/comprobantes/enviar', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (!ROLES_ENVIO_CORREO.has(rol)) return reply.code(403).send({ error: 'Tu rol no puede enviar comprobantes' })
      if (!enviarCorreo) return reply.code(503).send({ error: 'El envío de correo no está configurado' })
      const items = req.body?.items
      if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS_ENVIO) {
        return reply.code(400).send({ error: `Envía entre 1 y ${MAX_ITEMS_ENVIO} comprobantes por petición` })
      }
      // Cada comprobante cuenta como un correo dentro de la ventana de una hora.
      if (excede(`m:${req.user.uid}`, limites.correos ?? 600, 3_600_000, items.length)) {
        reply.header('Retry-After', '3600')
        return reply.code(429).send({ error: 'Límite de correos por hora alcanzado' })
      }
      const doc = await c.query(
        "SELECT datos FROM documentos WHERE empresa_id = $1 AND coleccion = 'empleados'", [req.params.empresaId])
      const empleados = Array.isArray(doc.rows[0]?.datos) ? doc.rows[0].datos : []
      const porId = new Map(empleados.filter(e => e && typeof e === 'object').map(e => [String(e.id), e]))
      const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/

      const resultados = []
      const cola = [...items]
      async function trabajador() {
        for (let it = cola.shift(); it; it = cola.shift()) {
          const empleadoId = String(it?.empleadoId ?? '')
          const fallo = (error) => resultados.push({ empleadoId, ok: false, error })
          const emp = porId.get(empleadoId)
          const pdf = typeof it?.pdfBase64 === 'string' ? it.pdfBase64 : ''
          if (!emp) { fallo('Empleado no encontrado'); continue }
          if (!EMAIL.test(emp.email ?? '') || emp.email.length > 254) { fallo('Empleado sin correo válido'); continue }
          if (typeof it.asunto !== 'string' || typeof it.cuerpo !== 'string' || !it.asunto.trim() || !it.cuerpo.trim()) { fallo('Asunto o cuerpo vacío'); continue }
          if (!/^[A-Za-z0-9+/=]+$/.test(pdf) || pdf.length > MAX_PDF_B64 || !pdf.startsWith('JVBER')) { fallo('PDF inválido'); continue }
          try {
            await enviarCorreo({
              to: emp.email,
              subject: it.asunto.replace(/[\r\n]+/g, ' ').slice(0, 200),
              text: it.cuerpo.slice(0, 5000),
              attachments: [{ filename: 'comprobante-de-pago.pdf', content: pdf }],
            })
            resultados.push({ empleadoId, ok: true })
          } catch (e) {
            req.log.error({ err: e, detalle: e.detalle }, 'fallo al enviar correo')
            fallo('No se pudo enviar')
          }
        }
      }
      await Promise.all(Array.from({ length: 4 }, trabajador))
      return { resultados }
    }))

  // ── Equipo de la empresa ────────────────────────────────────────────────────────────────────────
  // El administrador de la empresa (o el super admin en modo soporte) invita a sus colaboradores,
  // les cambia el rol o los quita. La invitación manda un correo con enlace; la persona queda
  // asignada cuando entra con ese correo VERIFICADO (el correo del enlace no es una credencial).
  const EMAIL_OK = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/
  const ETIQUETA = { admin: 'Gerente de nómina / Administrador', analista: 'Analista de nómina y RR. HH.', auxiliar: 'Auxiliar de nómina / RR. HH.' }
  const soloAdminEmpresa = (rol, reply) =>
    rol === 'admin' ? false : (reply.code(403).send({ error: 'Solo el administrador de la empresa gestiona el equipo' }), true)
  const registrarEquipo = (c, req, empresaId, accion) => c.query(
    'INSERT INTO accesos_log (empresa_id, uid, email, accion) VALUES ($1, $2, $3, $4)',
    [empresaId, req.user.uid, req.user.email, accion.slice(0, 300)])

  async function correoInvitacion(c, req, empresaId, email, rol, invitador) {
    if (!enviarCorreo) return false
    const e = await c.query('SELECT nombre FROM empresas WHERE id = $1', [empresaId])
    const empresa = String(e.rows[0]?.nombre || 'una empresa').replace(/[\r\n]+/g, ' ').slice(0, 120)
    const enlace = `${webUrl.replace(/\/$/, '')}/registro?correo=${encodeURIComponent(email)}`
    try {
      await enviarCorreo({
        to: email,
        subject: `Te invitaron a ${empresa} en Cielo Cloud Nómina`,
        text: [
          'Hola,', '',
          `${invitador || 'El administrador'} te invitó a ${empresa} en Cielo Cloud Nómina como ${ETIQUETA[rol] ?? rol}.`, '',
          'Para entrar:',
          `1. Abre este enlace: ${enlace}`,
          `2. Crea tu cuenta con este mismo correo (${email}) y verifícalo desde el mensaje que te llegará.`,
          '   Si ya tienes cuenta con este correo, solo inicia sesión.',
          '3. Al entrar quedas dentro de la empresa con tu rol.', '',
          'Si no esperabas esta invitación, ignora este mensaje: no se crea nada hasta que entres.',
        ].join('\n'),
      })
      return true
    } catch (err) {
      req.log.error({ err, detalle: err.detalle }, 'fallo al enviar invitación')
      return false
    }
  }

  app.get('/api/empresas/:empresaId/equipo', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (soloAdminEmpresa(rol, reply)) return
      const id = req.params.empresaId
      return {
        yo: req.user.uid,
        correoActivo: !!enviarCorreo,
        invitaciones: (await c.query(
          `SELECT id, email, rol, estado, creado_en, expira_en FROM invitaciones
            WHERE empresa_id = $1 AND estado = 'pendiente' ORDER BY creado_en DESC`, [id])).rows.map(f => ({ ...f, rol: normalizarRol(f.rol) })),
        miembros: (await c.query(
          'SELECT uid, email, rol, creado_en FROM miembros WHERE empresa_id = $1 ORDER BY creado_en', [id])).rows.map(f => ({ ...f, rol: normalizarRol(f.rol) })),
      }
    }))

  app.post('/api/empresas/:empresaId/equipo/invitaciones', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (soloAdminEmpresa(rol, reply)) return
      const id = req.params.empresaId
      const email = String(req.body?.email ?? '').trim().toLowerCase()
      const nuevoRol = rolEntrante(req.body?.rol)
      if (!EMAIL_OK.test(email) || email.length > 254) return reply.code(400).send({ error: 'Correo inválido' })
      if (!nuevoRol) return reply.code(400).send({ error: 'Rol inválido' })
      if (excede(`i:${req.user.uid}`, limites.invitaciones ?? 30, 3_600_000)) {
        reply.header('Retry-After', '3600')
        return reply.code(429).send({ error: 'Límite de invitaciones por hora alcanzado' })
      }
      const ya = await c.query('SELECT 1 FROM miembros WHERE empresa_id = $1 AND lower(email) = $2', [id, email])
      if (ya.rowCount) return reply.code(409).send({ error: 'Esa persona ya es parte de la empresa' })
      const pend = await c.query("SELECT count(*)::int AS n FROM invitaciones WHERE empresa_id = $1 AND estado = 'pendiente'", [id])
      if (pend.rows[0].n >= 100) return reply.code(409).send({ error: 'Hay demasiadas invitaciones pendientes: revoca las que no uses' })
      let fila
      try {
        fila = (await c.query(
          `INSERT INTO invitaciones (empresa_id, email, rol, creado_por) VALUES ($1, $2, $3, $4)
           RETURNING id, email, rol, estado, expira_en`, [id, email, nuevoRol, req.user.uid])).rows[0]
      } catch (e) {
        if (unico(e)) return reply.code(409).send({ error: 'Ya hay una invitación pendiente para ese correo' })
        throw e
      }
      await registrarEquipo(c, req, id, `INVITAR ${email} (${nuevoRol})`)
      const enviado = await correoInvitacion(c, req, id, email, nuevoRol, req.user.email)
      // Sin `.send()` aquí: la respuesta debe salir DESPUÉS del COMMIT de la transacción.
      reply.code(201)
      return { ...fila, enviado }
    }))

  app.post('/api/empresas/:empresaId/equipo/invitaciones/:id/reenviar', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (soloAdminEmpresa(rol, reply)) return
      if (!UUID.test(req.params.id)) return reply.code(400).send({ error: 'Id inválido' })
      if (excede(`i:${req.user.uid}`, limites.invitaciones ?? 30, 3_600_000)) {
        reply.header('Retry-After', '3600')
        return reply.code(429).send({ error: 'Límite de invitaciones por hora alcanzado' })
      }
      const r = await c.query(
        "SELECT email, rol FROM invitaciones WHERE id = $1 AND empresa_id = $2 AND estado = 'pendiente'",
        [req.params.id, req.params.empresaId])
      if (!r.rowCount) return reply.code(404).send({ error: 'No encontrado' })
      const enviado = await correoInvitacion(c, req, req.params.empresaId, r.rows[0].email, normalizarRol(r.rows[0].rol), req.user.email)
      return { ok: true, enviado }
    }))

  app.post('/api/empresas/:empresaId/equipo/invitaciones/:id/revocar', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (soloAdminEmpresa(rol, reply)) return
      if (!UUID.test(req.params.id)) return reply.code(400).send({ error: 'Id inválido' })
      const r = await c.query(
        "UPDATE invitaciones SET estado = 'revocada' WHERE id = $1 AND empresa_id = $2 AND estado = 'pendiente' RETURNING email",
        [req.params.id, req.params.empresaId])
      if (!r.rowCount) return reply.code(404).send({ error: 'No encontrado' })
      await registrarEquipo(c, req, req.params.empresaId, `REVOCAR INVITACIÓN ${r.rows[0].email}`)
      return { ok: true }
    }))

  // Nunca se puede dejar la empresa sin administrador, ni el administrador quitarse o cambiarse a sí mismo.
  async function cuidarAdministrador(c, req, reply, empresaId, uid) {
    if (uid === req.user.uid) { reply.code(409).send({ error: 'No puedes cambiar ni quitar tu propio acceso' }); return true }
    const m = await c.query('SELECT rol FROM miembros WHERE empresa_id = $1 AND uid = $2', [empresaId, uid])
    if (!m.rowCount) { reply.code(404).send({ error: 'No encontrado' }); return true }
    if (normalizarRol(m.rows[0].rol) === 'admin') {
      const n = await c.query("SELECT count(*)::int AS n FROM miembros WHERE empresa_id = $1 AND rol = 'admin'", [empresaId])
      if (n.rows[0].n <= 1) { reply.code(409).send({ error: 'La empresa debe conservar al menos un administrador' }); return true }
    }
    return false
  }

  app.put('/api/empresas/:empresaId/equipo/miembros/:uid', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (soloAdminEmpresa(rol, reply)) return
      if (!UID_OK.test(req.params.uid)) return reply.code(400).send({ error: 'Id inválido' })
      const nuevoRol = rolEntrante(req.body?.rol)
      if (!nuevoRol) return reply.code(400).send({ error: 'Rol inválido' })
      const id = req.params.empresaId
      if (await cuidarAdministrador(c, req, reply, id, req.params.uid)) return reply
      const r = await c.query(
        'UPDATE miembros SET rol = $3 WHERE empresa_id = $1 AND uid = $2 RETURNING uid, email, rol', [id, req.params.uid, nuevoRol])
      await registrarEquipo(c, req, id, `CAMBIAR ROL ${r.rows[0].email ?? req.params.uid} -> ${nuevoRol}`)
      return r.rows[0]
    }))

  app.delete('/api/empresas/:empresaId/equipo/miembros/:uid', (req, reply) =>
    conEmpresa(req, reply, async (c, rol) => {
      if (soloAdminEmpresa(rol, reply)) return
      if (!UID_OK.test(req.params.uid)) return reply.code(400).send({ error: 'Id inválido' })
      const id = req.params.empresaId
      if (await cuidarAdministrador(c, req, reply, id, req.params.uid)) return reply
      const r = await c.query('DELETE FROM miembros WHERE empresa_id = $1 AND uid = $2 RETURNING email', [id, req.params.uid])
      const email = r.rows[0].email
      if (email) {
        await c.query(
          "UPDATE invitaciones SET estado = 'revocada' WHERE empresa_id = $1 AND email = $2 AND estado = 'pendiente'",
          [id, email.toLowerCase()])
      }
      await registrarEquipo(c, req, id, `QUITAR MIEMBRO ${email ?? req.params.uid}`)
      return { ok: true }
    }))

  // Parámetros legales globales. Los lee cualquier usuario autenticado (el
  // motor de cálculo del navegador los necesita); solo el super admin los cambia.
  // Sin ninguna versión guardada devuelve datos null: se usan los de fábrica.
  app.get('/api/parametros-legales', async (req) => {
    const r = await conContexto(ctx(req), (c) => c.query(
      'SELECT version, datos, motivo, email, creado_en FROM parametros_legales ORDER BY version DESC LIMIT 1'))
    return r.rows[0] ?? { version: 0, datos: null }
  })

  // Validación de RNC contra la DGII. Cualquier usuario autenticado (también en
  // el asistente de su primera empresa); límite propio por usuario.
  app.get('/api/dgii/rnc/:rnc', async (req, reply) => {
    const rnc = limpiarRnc(req.params.rnc)
    if (!rncValido(rnc)) return reply.code(400).send({ error: 'RNC inválido: revisa los dígitos (9 para empresa, 11 para cédula)' })
    if (excede(`d:${req.user.uid}`, limites.dgii ?? 20, 60_000)) {
      reply.header('Retry-After', '60')
      return reply.code(429).send({ error: 'Demasiadas consultas, espera un minuto' })
    }
    try {
      return await consultarRnc(rnc)
    } catch (e) {
      req.log.warn({ err: e }, 'consulta DGII fallida')
      return reply.code(502).send({ error: 'No se pudo consultar la DGII en este momento' })
    }
  })

  // ── Administración de la plataforma (solo super admin) ────────────────────
  const soloSuper = (req, reply) => {
    if (req.user.esSuperadmin) return false
    reply.code(404).send({ error: 'No encontrado' })   // no revela que la ruta existe
    return true
  }
  const normRnc = (v) => String(v ?? '').replace(/[\s-]/g, '')
  const RNC_OK = /^([0-9]{9}|[0-9]{11})$/
  const rolEntrante = (r) => { const n = normalizarRol(r); return typeof r === 'string' && ROLES_VALIDOS.has(n) ? n : null }
  const unico = (err) => err?.code === '23505'

  app.get('/api/admin/empresas', async (req, reply) => {
    if (soloSuper(req, reply)) return
    const q = String(req.query?.q ?? '').trim().slice(0, 100).replace(/[\\%_]/g, m => '\\' + m)
    // Solo conteos y fechas (nunca el contenido de los documentos).
    return conContexto(ctx(req), async (c) => (await c.query(
      `SELECT e.id, e.nombre, e.rnc, e.estado, e.creado_en,
              (SELECT count(*)::int FROM miembros m WHERE m.empresa_id = e.id) AS miembros,
              (SELECT m.email FROM miembros m WHERE m.empresa_id = e.id
                ORDER BY (m.rol = 'admin') DESC, m.creado_en LIMIT 1) AS contacto,
              (SELECT CASE WHEN jsonb_typeof(d.datos) = 'array' THEN jsonb_array_length(d.datos) END
                 FROM documentos d WHERE d.empresa_id = e.id AND d.coleccion = 'empleados') AS empleados,
              (SELECT CASE WHEN jsonb_typeof(d.datos) = 'array' THEN jsonb_array_length(d.datos) END
                 FROM documentos d WHERE d.empresa_id = e.id AND d.coleccion = 'periodos') AS periodos,
              (SELECT max(d.actualizado_en) FROM documentos d WHERE d.empresa_id = e.id) AS ultima_actividad
         FROM empresas e
        WHERE $1 = '' OR e.nombre ILIKE '%' || $1 || '%' OR e.rnc LIKE $1 || '%'
        ORDER BY e.creado_en DESC LIMIT 200`, [q])).rows)
  })

  app.post('/api/admin/empresas', async (req, reply) => {
    if (soloSuper(req, reply)) return
    const nombre = String(req.body?.nombre ?? '').trim().slice(0, 200)
    const rnc = normRnc(req.body?.rnc)
    if (!nombre) return reply.code(400).send({ error: 'Falta el nombre' })
    if (!RNC_OK.test(rnc)) return reply.code(400).send({ error: 'RNC inválido (9 dígitos; 11 si es cédula)' })
    try {
      const r = await conContexto(ctx(req), (c) => c.query(
        'INSERT INTO empresas (nombre, rnc, owner_uid) VALUES ($1, $2, $3) RETURNING id, nombre, rnc, estado',
        [nombre, rnc, req.user.uid]))
      return reply.code(201).send(r.rows[0])
    } catch (e) {
      if (unico(e)) return reply.code(409).send({ error: 'Ya existe una empresa con ese RNC' })
      throw e
    }
  })

  app.put('/api/admin/empresas/:empresaId', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    const { estado, nombre } = req.body ?? {}
    const rnc = req.body?.rnc === undefined ? undefined : normRnc(req.body.rnc)
    if (estado !== undefined && !['activa', 'suspendida'].includes(estado)) return reply.code(400).send({ error: 'Estado inválido' })
    if (rnc !== undefined && !RNC_OK.test(rnc)) return reply.code(400).send({ error: 'RNC inválido (9 dígitos; 11 si es cédula)' })
    if (nombre !== undefined && !String(nombre).trim()) return reply.code(400).send({ error: 'Nombre vacío' })
    try {
      const r = await conContexto(ctx(req), (c) => c.query(
        `UPDATE empresas SET estado = COALESCE($2, estado), nombre = COALESCE($3, nombre), rnc = COALESCE($4, rnc)
          WHERE id = $1 RETURNING id, nombre, rnc, estado`,
        [req.params.empresaId, estado ?? null, nombre === undefined ? null : String(nombre).trim().slice(0, 200), rnc ?? null]))
      return r.rowCount ? r.rows[0] : reply.code(404).send({ error: 'No encontrado' })
    } catch (e) {
      if (unico(e)) return reply.code(409).send({ error: 'Ya existe una empresa con ese RNC' })
      throw e
    }
  })

  app.get('/api/admin/empresas/:empresaId/invitaciones', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    return conContexto(ctx(req, { empresaId: req.params.empresaId }), async (c) => ({
      invitaciones: (await c.query(
        `SELECT id, email, rol, estado, creado_en, expira_en FROM invitaciones
          WHERE empresa_id = $1 ORDER BY creado_en DESC`, [req.params.empresaId])).rows.map(f => ({ ...f, rol: normalizarRol(f.rol) })),
      miembros: (await c.query(
        'SELECT uid, email, rol, creado_en FROM miembros WHERE empresa_id = $1 ORDER BY creado_en', [req.params.empresaId])).rows.map(f => ({ ...f, rol: normalizarRol(f.rol) })),
    }))
  })

  app.post('/api/admin/empresas/:empresaId/invitaciones', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    const email = String(req.body?.email ?? '').trim().toLowerCase()
    const rol = rolEntrante(req.body?.rol)
    if (!/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email) || email.length > 254) return reply.code(400).send({ error: 'Correo inválido' })
    if (!rol) return reply.code(400).send({ error: 'Rol inválido' })
    try {
      const r = await conContexto(ctx(req, { empresaId: req.params.empresaId }), async (c) => {
        const e = await c.query('SELECT 1 FROM empresas WHERE id = $1', [req.params.empresaId])
        if (!e.rowCount) return null
        return c.query(
          `INSERT INTO invitaciones (empresa_id, email, rol, creado_por) VALUES ($1, $2, $3, $4)
           RETURNING id, email, rol, estado, expira_en`, [req.params.empresaId, email, rol, req.user.uid])
      })
      return r ? reply.code(201).send(r.rows[0]) : reply.code(404).send({ error: 'No encontrado' })
    } catch (e) {
      if (unico(e)) return reply.code(409).send({ error: 'Ya hay una invitación pendiente para ese correo' })
      throw e
    }
  })

  app.post('/api/admin/empresas/:empresaId/invitaciones/:id/revocar', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId) || !UUID.test(req.params.id)) return reply.code(400).send({ error: 'Id inválido' })
    const r = await conContexto(ctx(req, { empresaId: req.params.empresaId }), (c) => c.query(
      "UPDATE invitaciones SET estado = 'revocada' WHERE id = $1 AND empresa_id = $2 AND estado = 'pendiente' RETURNING id",
      [req.params.id, req.params.empresaId]))
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'No encontrado' })
  })

  // Quitar a una persona de una empresa o cambiarle el rol. Queda registrado.
  // Las invitaciones pendientes de ese correo se revocan para que no vuelva a entrar.
  const miembroInvalido = (req) => !UUID.test(req.params.empresaId) || !UID_OK.test(req.params.uid)

  app.delete('/api/admin/empresas/:empresaId/miembros/:uid', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (miembroInvalido(req)) return reply.code(400).send({ error: 'Id inválido' })
    const { empresaId, uid } = req.params
    const ok = await conContexto(ctx(req, { empresaId }), async (c) => {
      const r = await c.query(
        'DELETE FROM miembros WHERE empresa_id = $1 AND uid = $2 RETURNING email', [empresaId, uid])
      if (!r.rowCount) return false
      const email = r.rows[0].email
      if (email) {
        await c.query(
          "UPDATE invitaciones SET estado = 'revocada' WHERE empresa_id = $1 AND email = $2 AND estado = 'pendiente'",
          [empresaId, email.toLowerCase()])
      }
      await c.query(
        'INSERT INTO accesos_log (empresa_id, uid, email, accion) VALUES ($1, $2, $3, $4)',
        [empresaId, req.user.uid, req.user.email, `QUITAR MIEMBRO ${email ?? uid}`.slice(0, 300)])
      return true
    })
    return ok ? { ok: true } : reply.code(404).send({ error: 'No encontrado' })
  })

  app.put('/api/admin/empresas/:empresaId/miembros/:uid', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (miembroInvalido(req)) return reply.code(400).send({ error: 'Id inválido' })
    const rol = rolEntrante(req.body?.rol)
    if (!rol) return reply.code(400).send({ error: 'Rol inválido' })
    const { empresaId, uid } = req.params
    const fila = await conContexto(ctx(req, { empresaId }), async (c) => {
      const r = await c.query(
        'UPDATE miembros SET rol = $3 WHERE empresa_id = $1 AND uid = $2 RETURNING uid, email, rol', [empresaId, uid, rol])
      if (!r.rowCount) return null
      await c.query(
        'INSERT INTO accesos_log (empresa_id, uid, email, accion) VALUES ($1, $2, $3, $4)',
        [empresaId, req.user.uid, req.user.email, `CAMBIAR ROL ${r.rows[0].email ?? uid} -> ${rol}`.slice(0, 300)])
      return r.rows[0]
    })
    return fila ?? reply.code(404).send({ error: 'No encontrado' })
  })

  app.get('/api/admin/parametros-legales/historial', async (req, reply) => {
    if (soloSuper(req, reply)) return
    return conContexto(ctx(req), async (c) => (await c.query(
      'SELECT version, datos, motivo, email, creado_en FROM parametros_legales ORDER BY version DESC LIMIT 30')).rows)
  })

  // Cada guardado es una versión nueva (nunca se reescribe una anterior). El
  // motivo es obligatorio: queda como constancia de por qué cambió la regla.
  app.put('/api/admin/parametros-legales', async (req, reply) => {
    if (soloSuper(req, reply)) return
    const v = validarParametros(req.body?.datos)
    if (!v.ok) return reply.code(400).send({ error: v.error })
    const motivo = String(req.body?.motivo ?? '').trim()
    if (motivo.length < 5 || motivo.length > 300) return reply.code(400).send({ error: 'Indica el motivo del cambio (5 a 300 caracteres)' })
    try {
      const r = await conContexto(ctx(req), (c) => c.query(
        `INSERT INTO parametros_legales (version, datos, motivo, uid, email)
         SELECT COALESCE(max(version), 0) + 1, $1::jsonb, $2, $3, $4 FROM parametros_legales
         RETURNING version, datos, motivo, email, creado_en`,
        [JSON.stringify(v.datos), motivo, req.user.uid, req.user.email]))
      return reply.code(201).send(r.rows[0])
    } catch (e) {
      // Dos super admins guardaron a la vez: la versión ya existe.
      if (unico(e)) return reply.code(409).send({ error: 'Otro administrador guardó cambios al mismo tiempo: recarga e inténtalo de nuevo' })
      throw e
    }
  })

  app.get('/api/admin/accesos', async (req, reply) => {
    if (soloSuper(req, reply)) return
    const empresaId = req.query?.empresaId
    if (empresaId !== undefined && !UUID.test(empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    return conContexto(ctx(req), async (c) => (await c.query(
      `SELECT l.id, l.empresa_id, e.nombre AS empresa, e.rnc, l.email, l.accion, l.creado_en
         FROM accesos_log l JOIN empresas e ON e.id = l.empresa_id
        WHERE $1::uuid IS NULL OR l.empresa_id = $1::uuid
        ORDER BY l.creado_en DESC LIMIT 200`, [empresaId ?? null])).rows)
  })

  // Resumen de uso de la plataforma: solo agregados, sin datos de empleados.
  app.get('/api/admin/resumen', async (req, reply) => {
    if (soloSuper(req, reply)) return
    return conContexto(ctx(req), async (c) => {
      const e = (await c.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE estado = 'activa')::int AS activas,
                count(*) FILTER (WHERE estado = 'suspendida')::int AS suspendidas,
                count(*) FILTER (WHERE creado_en > now() - interval '30 days')::int AS nuevas_30d,
                count(*) FILTER (WHERE rnc IS NULL)::int AS sin_rnc
           FROM empresas`)).rows[0]
      const usuarios = (await c.query('SELECT count(DISTINCT uid)::int AS n FROM miembros')).rows[0].n
      const act = (await c.query(
        `SELECT count(DISTINCT empresa_id) FILTER (WHERE actualizado_en > now() - interval '7 days')::int AS d7,
                count(DISTINCT empresa_id) FILTER (WHERE actualizado_en > now() - interval '30 days')::int AS d30
           FROM documentos`)).rows[0]
      const empleados = (await c.query(
        `SELECT coalesce(sum(CASE WHEN jsonb_typeof(datos) = 'array' THEN jsonb_array_length(datos) END), 0)::int AS n
           FROM documentos WHERE coleccion = 'empleados'`)).rows[0].n
      const altas = (await c.query(
        `SELECT to_char(date_trunc('month', creado_en), 'YYYY-MM') AS mes, count(*)::int AS n
           FROM empresas WHERE creado_en > now() - interval '12 months' GROUP BY 1 ORDER BY 1`)).rows
      return { empresas: e, usuarios, empleados, activas7d: act.d7, activas30d: act.d30, altasPorMes: altas }
    })
  })

  // Todas las personas con acceso a alguna empresa (correo, rol, empresa).
  app.get('/api/admin/usuarios', async (req, reply) => {
    if (soloSuper(req, reply)) return
    return conContexto(ctx(req), async (c) => (await c.query(
      `SELECT m.uid, m.email, m.rol, m.creado_en, m.ultimo_acceso, e.id AS empresa_id, e.nombre AS empresa, e.rnc, e.estado,
              (SELECT max(d.actualizado_en) FROM documentos d WHERE d.empresa_id = e.id) AS ultima_actividad
         FROM miembros m JOIN empresas e ON e.id = m.empresa_id
        ORDER BY m.creado_en DESC LIMIT 500`)).rows.map(f => ({ ...f, rol: normalizarRol(f.rol) })))
  })

  // ── Cobros y renovaciones (registro manual por el super admin) ─────────────
  const CICLOS = new Set(['mensual', 'anual'])
  const METODOS = new Set(['transferencia', 'efectivo', 'tarjeta', 'cheque', 'otro'])
  const FECHA_OK = /^\d{4}-\d{2}-\d{2}$/
  const fechaValida = (f) => FECHA_OK.test(f) && !Number.isNaN(Date.parse(`${f}T00:00:00Z`))
  const dinero = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 100) / 100 : null }

  app.get('/api/admin/cobros', async (req, reply) => {
    if (soloSuper(req, reply)) return
    return conContexto(ctx(req), async (c) => {
      const empresas = (await c.query(
        `SELECT e.id, e.nombre, e.rnc, e.estado AS estado_empresa,
                s.plan, s.monto::float8 AS monto, s.ciclo, to_char(s.fecha_renovacion, 'YYYY-MM-DD') AS fecha_renovacion,
                s.notas,
                CASE WHEN s.empresa_id IS NULL THEN 'sin_plan'
                     WHEN s.fecha_renovacion IS NULL THEN 'sin_fecha'
                     WHEN s.fecha_renovacion < current_date THEN 'vencido'
                     WHEN s.fecha_renovacion <= current_date + 7 THEN 'por_vencer'
                     ELSE 'al_dia' END AS estado_cobro,
                (SELECT to_char(max(p.fecha_pago), 'YYYY-MM-DD') FROM pagos p WHERE p.empresa_id = e.id AND NOT p.anulado) AS ultimo_pago
           FROM empresas e LEFT JOIN suscripciones s ON s.empresa_id = e.id
          WHERE e.estado = 'activa'
          ORDER BY s.fecha_renovacion NULLS LAST, e.nombre LIMIT 500`)).rows
      const mrr = (await c.query(
        `SELECT coalesce(sum(CASE ciclo WHEN 'mensual' THEN monto ELSE monto / 12 END), 0)::float8 AS n
           FROM suscripciones s JOIN empresas e ON e.id = s.empresa_id WHERE e.estado = 'activa'`)).rows[0].n
      const porMes = (await c.query(
        `SELECT to_char(date_trunc('month', fecha_pago), 'YYYY-MM') AS mes, sum(monto)::float8 AS total
           FROM pagos WHERE NOT anulado AND fecha_pago > current_date - interval '12 months'
          GROUP BY 1 ORDER BY 1`)).rows
      const cobrado30 = (await c.query(
        `SELECT coalesce(sum(monto), 0)::float8 AS n FROM pagos
          WHERE NOT anulado AND fecha_pago > current_date - interval '30 days'`)).rows[0].n
      const porCobrar = (await c.query(
        `SELECT coalesce(sum(s.monto), 0)::float8 AS n
           FROM suscripciones s JOIN empresas e ON e.id = s.empresa_id
          WHERE e.estado = 'activa' AND s.fecha_renovacion < current_date`)).rows[0].n
      return { empresas, mrr, cobrado30, porCobrar, cobradoPorMes: porMes }
    })
  })

  app.put('/api/admin/empresas/:empresaId/suscripcion', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    const b = req.body ?? {}
    const plan = String(b.plan ?? '').trim().slice(0, 80)
    const monto = dinero(b.monto)
    const ciclo = b.ciclo
    const fecha = b.fecha_renovacion || null
    const notas = String(b.notas ?? '').slice(0, 500)
    if (monto === null) return reply.code(400).send({ error: 'Monto inválido' })
    if (!CICLOS.has(ciclo)) return reply.code(400).send({ error: 'Ciclo inválido' })
    if (fecha !== null && !fechaValida(fecha)) return reply.code(400).send({ error: 'Fecha de renovación inválida' })
    const r = await conContexto(ctx(req), async (c) => {
      const e = await c.query('SELECT 1 FROM empresas WHERE id = $1', [req.params.empresaId])
      if (!e.rowCount) return null
      return c.query(
        `INSERT INTO suscripciones (empresa_id, plan, monto, ciclo, fecha_renovacion, notas)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (empresa_id) DO UPDATE SET plan = $2, monto = $3, ciclo = $4,
           fecha_renovacion = $5, notas = $6, actualizado_en = now()
         RETURNING empresa_id`, [req.params.empresaId, plan, monto, ciclo, fecha, notas])
    })
    return r ? { ok: true } : reply.code(404).send({ error: 'No encontrado' })
  })

  app.get('/api/admin/empresas/:empresaId/pagos', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    return conContexto(ctx(req), async (c) => (await c.query(
      `SELECT id, monto::float8 AS monto, to_char(fecha_pago, 'YYYY-MM-DD') AS fecha_pago, metodo, referencia, nota, anulado, creado_en
         FROM pagos WHERE empresa_id = $1 ORDER BY fecha_pago DESC, creado_en DESC LIMIT 200`, [req.params.empresaId])).rows)
  })

  // Registra un pago y (por defecto) corre la renovación un ciclo.
  app.post('/api/admin/empresas/:empresaId/pagos', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.empresaId)) return reply.code(400).send({ error: 'empresaId inválido' })
    const b = req.body ?? {}
    const monto = dinero(b.monto)
    if (!monto) return reply.code(400).send({ error: 'Monto inválido' })
    if (!fechaValida(b.fecha_pago)) return reply.code(400).send({ error: 'Fecha de pago inválida' })
    const metodo = METODOS.has(b.metodo) ? b.metodo : 'transferencia'
    const referencia = String(b.referencia ?? '').trim().slice(0, 120)
    const nota = String(b.nota ?? '').trim().slice(0, 300)
    const renovar = b.renovar !== false
    const r = await conContexto(ctx(req), async (c) => {
      const e = await c.query('SELECT 1 FROM empresas WHERE id = $1', [req.params.empresaId])
      if (!e.rowCount) return null
      const p = await c.query(
        `INSERT INTO pagos (empresa_id, monto, fecha_pago, metodo, referencia, nota, registrado_por)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [req.params.empresaId, monto, b.fecha_pago, metodo, referencia, nota, req.user.email ?? req.user.uid])
      let nueva = null
      if (renovar) {
        const u = await c.query(
          `UPDATE suscripciones
              SET fecha_renovacion = (coalesce(fecha_renovacion, $2::date)
                    + CASE ciclo WHEN 'mensual' THEN interval '1 month' ELSE interval '1 year' END)::date,
                  actualizado_en = now()
            WHERE empresa_id = $1 RETURNING to_char(fecha_renovacion, 'YYYY-MM-DD') AS f`,
          [req.params.empresaId, b.fecha_pago])
        nueva = u.rows[0]?.f ?? null
      }
      return { id: p.rows[0].id, renovacion: nueva }
    })
    return r ? reply.code(201).send(r) : reply.code(404).send({ error: 'No encontrado' })
  })

  // Anula un pago (no se borra: queda el rastro). No mueve la renovación.
  app.post('/api/admin/pagos/:id/anular', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!UUID.test(req.params.id)) return reply.code(400).send({ error: 'Id inválido' })
    const r = await conContexto(ctx(req), (c) => c.query(
      'UPDATE pagos SET anulado = true WHERE id = $1 AND NOT anulado RETURNING id', [req.params.id]))
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'No encontrado' })
  })

  // ── Registro de errores ────────────────────────────────────────────────────
  // Cualquier sesión verificada reporta (límite por usuario); solo el super
  // admin los ve. No se aceptan cuerpos de petición ni datos de empleados.
  app.post('/api/errores', async (req, reply) => {
    if (excede(`x:${req.user.uid}`, limites.errores ?? 30, 3_600_000)) return reply.code(429).send({ error: 'Demasiados reportes' })
    const b = req.body ?? {}
    await registrarError({
      origen: 'web', mensaje: String(b.mensaje ?? ''), detalle: String(b.detalle ?? ''),
      ruta: String(b.ruta ?? ''), uid: req.user.uid, empresaId: b.empresaId,
    })
    return reply.code(204).send()
  })

  app.get('/api/admin/errores', async (req, reply) => {
    if (soloSuper(req, reply)) return
    const verResueltos = req.query?.resueltos === '1'
    return conContexto(ctx(req), async (c) => {
      await c.query("DELETE FROM errores WHERE creado_en < now() - interval '90 days'")
      return (await c.query(
        `SELECT huella, max(origen) AS origen, max(mensaje) AS mensaje, max(ruta) AS ruta,
                count(*)::int AS veces, count(DISTINCT empresa_id)::int AS empresas, count(DISTINCT uid)::int AS usuarios,
                min(creado_en) AS primera, max(creado_en) AS ultima,
                (array_agg(detalle ORDER BY creado_en DESC))[1] AS detalle,
                bool_and(resuelto) AS resuelto
           FROM errores GROUP BY huella
         HAVING bool_and(resuelto) = $1
          ORDER BY max(creado_en) DESC LIMIT 200`, [verResueltos])).rows
    })
  })

  app.post('/api/admin/errores/:huella/resolver', async (req, reply) => {
    if (soloSuper(req, reply)) return
    if (!/^[0-9a-f]{20}$/.test(req.params.huella)) return reply.code(400).send({ error: 'Id inválido' })
    const resuelto = req.body?.resuelto !== false
    await conContexto(ctx(req), (c) => c.query('UPDATE errores SET resuelto = $2 WHERE huella = $1', [req.params.huella, resuelto]))
    return { ok: true }
  })

  })   // fin del plugin `rutas`

  return app
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const projectId = process.env.FIREBASE_PROJECT_ID
  if (!projectId) throw new Error('Falta FIREBASE_PROJECT_ID')
  const origins = (process.env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const enviarCorreo = crearEnviadorResend({ apiKey: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM })
  const webUrl = process.env.APP_URL || 'https://cieloerp.com'
  const superadmins = (process.env.SUPERADMIN_EMAILS ?? '').split(',')
  const autoregistro = (process.env.AUTOREGISTRO_EMPRESAS ?? 'true') !== 'false'
  const app = buildApp({ projectId, origins, enviarCorreo, webUrl, superadmins, autoregistro })
  instalarCierreOrdenado({ app, pool })
  await app.listen({ port: Number(process.env.PORT ?? 8080), host: '0.0.0.0' })
}
