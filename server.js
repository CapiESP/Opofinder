'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// --- Configuración ---
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
const DB_PATH = path.join(DATA_DIR, 'opofinder.db');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@opofinder.local').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'opofinder2026';
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 días

fs.mkdirSync(DATA_DIR, { recursive: true });

// Secreto JWT persistente (si no se define por variable de entorno, se genera y guarda en data/)
function loadOrCreateJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  const secretFile = path.join(DATA_DIR, '.jwt_secret');
  if (fs.existsSync(secretFile)) {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const generated = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  return generated;
}

const JWT_SECRET = loadOrCreateJwtSecret();

// --- Utilidades Criptográficas (Zero Dependencies) ---
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function signToken(payload) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(
    JSON.stringify({ ...payload, iat: now, exp: now + TOKEN_TTL_SECONDS })
  );
  const signature = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto
    .createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(base64UrlDecode(body));
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

function generateRandomPassword(length = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

// --- Inicialización de SQLite ---
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oposiciones_guardadas (
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    titulo TEXT NOT NULL,
    organismo TEXT DEFAULT '',
    categoria TEXT DEFAULT 'OTRA',
    region TEXT DEFAULT 'Estatal',
    fecha_convocatoria TEXT DEFAULT '',
    plazo_limite TEXT DEFAULT '',
    url_pdf TEXT DEFAULT '',
    url_oficial TEXT DEFAULT '',
    estado TEXT DEFAULT 'interesado',
    notas TEXT DEFAULT '',
    PRIMARY KEY (id, user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS filtros (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    nombre TEXT NOT NULL,
    categoria TEXT DEFAULT 'TODAS',
    region TEXT DEFAULT 'TODAS',
    palabra_clave TEXT DEFAULT '',
    activo INTEGER DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS solicitudes_beta (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    email TEXT NOT NULL,
    mensaje TEXT NOT NULL,
    estado TEXT DEFAULT 'pendiente'
  );

  CREATE TABLE IF NOT EXISTS convocatorias (
    id TEXT PRIMARY KEY,
    titulo TEXT NOT NULL,
    organismo TEXT NOT NULL,
    categoria TEXT NOT NULL,
    region TEXT NOT NULL,
    plazas INTEGER DEFAULT 1,
    tipo TEXT DEFAULT 'Convocatoria',
    boletin TEXT DEFAULT 'BOE',
    fecha_publicacion TEXT NOT NULL,
    plazo_limite TEXT DEFAULT '',
    dias_restantes INTEGER DEFAULT 20,
    estado_plazo TEXT DEFAULT 'abierto',
    url_oficial TEXT DEFAULT '',
    url_pdf TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );
`);

// Seed de usuario administrador inicial
function seedInitialData() {
  const adminExists = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!adminExists) {
    const adminId = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(adminId, ADMIN_EMAIL, hashPassword(ADMIN_PASSWORD), 'admin', now);
    console.log(`[OpoFinder] Usuario administrador creado: ${ADMIN_EMAIL}`);
  }

  const convCount = db.prepare('SELECT COUNT(*) AS total FROM convocatorias').get().total;
  if (convCount === 0) {
    const now = new Date().toISOString();
    const seedRows = [
      ['BOC-2026-148', 'Auxiliar Administrativo (Subgrupo C2)', 'Gobierno de Cantabria', 'C2', 'Cantabria', 71, 'Convocatoria', 'BOC', '01/10/2026', '21/10/2026', 15, 'abierto', 'https://boc.cantabria.es', 'https://aplicacionesweb.cantabria.es/opecan/'],
      ['BOC-2026-149', 'Auxiliar Administrativo (Promoción Interna)', 'Gobierno de Cantabria', 'C2', 'Cantabria', 4, 'Convocatoria', 'BOC', '01/10/2026', '21/10/2026', 15, 'abierto', 'https://boc.cantabria.es', 'https://aplicacionesweb.cantabria.es/opecan/'],
      ['BOC-2026-SANTONA', 'Auxiliar Administrativo de Administración General', 'Ayuntamiento de Santoña (Cantabria)', 'C2', 'Cantabria', 1, 'Convocatoria', 'BOC', '28/09/2026', '18/10/2026', 12, 'abierto', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-BAREYO', 'Auxiliar Administrativo', 'Ayuntamiento de Bareyo (Cantabria)', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '01/06/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-LIEBANA', 'Auxiliar de Enfermería', 'Ayuntamiento de Cabezón de Liébana (Cantabria)', 'C2', 'Cantabria', 2, 'Oferta OEP', 'BOC', '13/05/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-BUELNA', 'Auxiliar Administrativo', 'Ayuntamiento de San Felices de Buelna', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '13/04/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-SANTILLANA', 'Auxiliar Administrativo', 'Ayuntamiento de Santillana del Mar (Cantabria)', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '13/04/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-ALTAMIRA', 'Auxiliar Administrativo', 'Mancomunidad Altamira Los Valles (Cantabria)', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '10/04/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-SALUD', 'Auxiliar Administrativo Servicios de Salud', 'Servicio Cántabro de Salud (SCS)', 'C2', 'Cantabria', 25, 'Oferta OEP', 'BOC', '09/01/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2026-CASTRO', 'Auxiliar Administrativo', 'Ayuntamiento de Castro Urdiales (Cantabria)', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '07/01/2026', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2025-SUANCES', 'Auxiliar Administrativo', 'Ayuntamiento de Suances (Cantabria)', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '03/12/2025', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es'],
      ['BOC-2025-RIBAMONTAN', 'Auxiliar Administrativo', 'Ayuntamiento de Ribamontán al Mar', 'C2', 'Cantabria', 1, 'Oferta OEP', 'BOC', '27/11/2025', 'Pendiente convocatoria', 99, 'oep', 'https://boc.cantabria.es', 'https://boc.cantabria.es']
    ];
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO convocatorias
      (id, titulo, organismo, categoria, region, plazas, tipo, boletin, fecha_publicacion, plazo_limite, dias_restantes, estado_plazo, url_oficial, url_pdf, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of seedRows) {
      stmt.run(...row, now);
    }
    console.log(`[OpoFinder] Precargadas ${seedRows.length} convocatorias iniciales en SQLite.`);
  }
}

seedInitialData();

// --- Helpers HTTP ---
function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function getAuthUser(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const payload = verifyToken(token);
  if (!payload || !payload.sub) return null;
  const user = db.prepare('SELECT id, email, role, created_at FROM users WHERE id = ?').get(payload.sub);
  return user || null;
}

// --- Archivos Estáticos Permitidos ---
const STATIC_FILES = new Set([
  'index.html',
  'styles.css',
  'app.js',
  'boe_codigos.js',
  'sw.js',
  'manifest.json',
  'favicon.png',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png'
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!STATIC_FILES.has(rel)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const filePath = path.join(ROOT_DIR, rel);
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff'
  };
  if (rel === 'sw.js' || rel === 'index.html') {
    headers['Cache-Control'] = 'no-cache';
  } else {
    headers['Cache-Control'] = 'public, max-age=3600';
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

// --- Router API ---
async function handleApi(req, res, pathname) {
  // 1. Healthcheck
  if (req.method === 'GET' && pathname === '/api/health') {
    const usersCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    const convCount = db.prepare('SELECT COUNT(*) AS c FROM convocatorias').get().c;
    return sendJson(res, 200, {
      status: 'ok',
      storage: 'sqlite-local',
      users: usersCount,
      convocatorias: convCount,
      timestamp: new Date().toISOString()
    });
  }

  // 2. Auth: Login
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const email = (body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!email || !password) {
      return sendJson(res, 400, { error: 'Introduce tu correo electrónico y contraseña.' });
    }

    const user = db.prepare('SELECT id, email, password_hash, role, created_at FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return sendJson(res, 401, { error: 'Invalid login credentials' });
    }

    const token = signToken({ sub: user.id, email: user.email, role: user.role });
    return sendJson(res, 200, {
      token,
      user: { id: user.id, email: user.email, role: user.role, created_at: user.created_at }
    });
  }

  // 3. Auth: Sesión actual
  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const user = getAuthUser(req);
    if (!user) return sendJson(res, 401, { error: 'No autenticado' });
    return sendJson(res, 200, { user });
  }

  // 4. Auth: Logout
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    return sendJson(res, 200, { ok: true });
  }

  // 5. Auth: Actualizar contraseña
  if (req.method === 'PUT' && pathname === '/api/auth/password') {
    const user = getAuthUser(req);
    if (!user) return sendJson(res, 401, { error: 'No autenticado' });
    const body = await readJsonBody(req);
    const newPassword = String(body.password || '');
    if (newPassword.length < 6) {
      return sendJson(res, 400, { error: 'La contraseña debe tener al menos 6 caracteres.' });
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), user.id);
    return sendJson(res, 200, { ok: true });
  }

  // 6. Solicitud de Beta (pública)
  if (req.method === 'POST' && pathname === '/api/beta-requests') {
    const body = await readJsonBody(req);
    const email = (body.email || '').trim().toLowerCase();
    const mensaje = (body.mensaje || '').trim();
    if (!email || !mensaje) {
      return sendJson(res, 400, { error: 'Correo y mensaje son obligatorios.' });
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO solicitudes_beta (id, created_at, email, mensaje, estado) VALUES (?, ?, ?, ?, ?)'
    ).run(id, now, email, mensaje, 'pendiente');
    return sendJson(res, 201, { id, email, estado: 'pendiente' });
  }

  // --- A partir de aquí se requiere sesión autenticada ---
  const user = getAuthUser(req);
  if (!user) {
    return sendJson(res, 401, { error: 'Sesión no válida o expirada.' });
  }

  // 7. Convocatorias locales (CCAA / OEP)
  if (req.method === 'GET' && pathname === '/api/convocatorias') {
    const rows = db.prepare('SELECT * FROM convocatorias ORDER BY created_at DESC').all();
    return sendJson(res, 200, { data: rows });
  }

  // 8. Oposiciones Guardadas
  if (req.method === 'GET' && pathname === '/api/guardadas') {
    const rows = db.prepare(
      'SELECT * FROM oposiciones_guardadas WHERE user_id = ? ORDER BY created_at DESC'
    ).all(user.id);
    return sendJson(res, 200, { data: rows });
  }

  if (req.method === 'POST' && pathname === '/api/guardadas') {
    const body = await readJsonBody(req);
    if (!body.id || !body.titulo) {
      return sendJson(res, 400, { error: 'id y titulo son obligatorios.' });
    }
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO oposiciones_guardadas
      (id, user_id, created_at, titulo, organismo, categoria, region, fecha_convocatoria, plazo_limite, url_pdf, url_oficial, estado, notas)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id, user_id) DO UPDATE SET
        titulo = excluded.titulo,
        organismo = excluded.organismo,
        categoria = excluded.categoria,
        region = excluded.region,
        fecha_convocatoria = excluded.fecha_convocatoria,
        plazo_limite = excluded.plazo_limite,
        url_pdf = excluded.url_pdf,
        url_oficial = excluded.url_oficial
    `).run(
      String(body.id),
      user.id,
      now,
      String(body.titulo),
      String(body.organismo || ''),
      String(body.categoria || 'OTRA'),
      String(body.region || 'Estatal'),
      String(body.fecha_convocatoria || ''),
      String(body.plazo_limite || ''),
      String(body.url_pdf || ''),
      String(body.url_oficial || ''),
      String(body.estado || 'interesado'),
      String(body.notas || '')
    );
    return sendJson(res, 200, { ok: true });
  }

  const notesMatch = pathname.match(/^\/api\/guardadas\/([^/]+)\/notes$/);
  if (req.method === 'PATCH' && notesMatch) {
    const opoId = decodeURIComponent(notesMatch[1]);
    const body = await readJsonBody(req);
    db.prepare('UPDATE oposiciones_guardadas SET notas = ? WHERE id = ? AND user_id = ?').run(
      String(body.notas || ''),
      opoId,
      user.id
    );
    return sendJson(res, 200, { ok: true });
  }

  const guardadaDeleteMatch = pathname.match(/^\/api\/guardadas\/([^/]+)$/);
  if (req.method === 'DELETE' && guardadaDeleteMatch) {
    const opoId = decodeURIComponent(guardadaDeleteMatch[1]);
    db.prepare('DELETE FROM oposiciones_guardadas WHERE id = ? AND user_id = ?').run(opoId, user.id);
    return sendJson(res, 200, { ok: true });
  }

  // 9. Filtros de Alerta
  if (req.method === 'GET' && pathname === '/api/filtros') {
    const rows = db.prepare(
      'SELECT * FROM filtros WHERE user_id = ? ORDER BY created_at DESC'
    ).all(user.id).map(r => ({ ...r, activo: Boolean(r.activo) }));
    return sendJson(res, 200, { data: rows });
  }

  if (req.method === 'POST' && pathname === '/api/filtros') {
    const body = await readJsonBody(req);
    const id = String(body.id || crypto.randomUUID());
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO filtros (id, user_id, created_at, nombre, categoria, region, palabra_clave, activo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      user.id,
      now,
      String(body.nombre || 'Filtro sin nombre'),
      String(body.categoria || 'TODAS'),
      String(body.region || 'TODAS'),
      String(body.palabra_clave || ''),
      body.activo === false ? 0 : 1
    );
    return sendJson(res, 201, {
      data: {
        id,
        user_id: user.id,
        created_at: now,
        nombre: String(body.nombre || 'Filtro sin nombre'),
        categoria: String(body.categoria || 'TODAS'),
        region: String(body.region || 'TODAS'),
        palabra_clave: String(body.palabra_clave || ''),
        activo: body.activo !== false
      }
    });
  }

  const filtroDeleteMatch = pathname.match(/^\/api\/filtros\/([^/]+)$/);
  if (req.method === 'DELETE' && filtroDeleteMatch) {
    const filterId = decodeURIComponent(filtroDeleteMatch[1]);
    db.prepare('DELETE FROM filtros WHERE id = ? AND user_id = ?').run(filterId, user.id);
    return sendJson(res, 200, { ok: true });
  }

  // 10. Endpoints de Administración Local (solo role === 'admin')
  if (pathname.startsWith('/api/admin/')) {
    if (user.role !== 'admin') {
      return sendJson(res, 403, { error: 'Requiere permisos de administrador.' });
    }

    if (req.method === 'GET' && pathname === '/api/admin/users') {
      const users = db.prepare('SELECT id, email, role, created_at FROM users ORDER BY created_at DESC').all();
      return sendJson(res, 200, { data: users });
    }

    if (req.method === 'POST' && pathname === '/api/admin/users') {
      const body = await readJsonBody(req);
      const email = (body.email || '').trim().toLowerCase();
      const password = body.password ? String(body.password) : generateRandomPassword(10);
      const role = body.role === 'admin' ? 'admin' : 'user';

      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { error: 'Correo electrónico inválido.' });
      }
      if (password.length < 6) {
        return sendJson(res, 400, { error: 'La contraseña debe tener al menos 6 caracteres.' });
      }
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        return sendJson(res, 409, { error: 'Ya existe un usuario con ese correo.' });
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.prepare('INSERT INTO users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(
        id,
        email,
        hashPassword(password),
        role,
        now
      );
      return sendJson(res, 201, {
        user: { id, email, role, created_at: now },
        password
      });
    }

    const userDeleteMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (req.method === 'DELETE' && userDeleteMatch) {
      const targetId = decodeURIComponent(userDeleteMatch[1]);
      if (targetId === user.id) {
        return sendJson(res, 400, { error: 'No puedes eliminar tu propio usuario administrador.' });
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/admin/beta-requests') {
      const rows = db.prepare('SELECT * FROM solicitudes_beta ORDER BY created_at DESC').all();
      return sendJson(res, 200, { data: rows });
    }

    const approveMatch = pathname.match(/^\/api\/admin\/beta-requests\/([^/]+)\/approve$/);
    if (req.method === 'POST' && approveMatch) {
      const reqId = decodeURIComponent(approveMatch[1]);
      const betaReq = db.prepare('SELECT * FROM solicitudes_beta WHERE id = ?').get(reqId);
      if (!betaReq) {
        return sendJson(res, 404, { error: 'Solicitud no encontrada.' });
      }
      const email = betaReq.email.trim().toLowerCase();
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      let generatedPassword = null;

      if (!existing) {
        generatedPassword = generateRandomPassword(10);
        db.prepare('INSERT INTO users (id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(
          crypto.randomUUID(),
          email,
          hashPassword(generatedPassword),
          'user',
          new Date().toISOString()
        );
      }

      db.prepare("UPDATE solicitudes_beta SET estado = 'aprobada' WHERE id = ?").run(reqId);
      return sendJson(res, 200, {
        ok: true,
        email,
        alreadyExisted: Boolean(existing),
        password: generatedPassword
      });
    }
  }

  return sendJson(res, 404, { error: 'Ruta API no encontrada.' });
}

// --- Servidor HTTP ---
const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, pathname);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  } catch (err) {
    console.error('[OpoFinder] Error en petición:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Error interno del servidor' });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[OpoFinder] Servidor local activo en http://${HOST}:${PORT}`);
  console.log(`[OpoFinder] Base de datos SQLite: ${DB_PATH}`);
});

process.on('SIGTERM', () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
});
