import http from 'node:http';
import { readFile, stat, mkdir } from 'node:fs/promises';
import { createHmac, randomBytes, scrypt as _scrypt, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import { openHive } from './src/hive.js'; // <-- FIXED: was ../../src/hive.js
import { parse } from 'node:querystring';
import { promisify } from 'node:util';

const scrypt = promisify(_scrypt);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// --- Config (env with fallbacks) ---
const PORT = Number(process.env.PORT || 5178);
const ORIGIN = process.env.ORIGIN || `http://localhost:${PORT}`;
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'dev-secret-change-me-now';
const TOKEN_TTL_SECONDS = Number(process.env.TOKEN_TTL_SECONDS || 3600);
const REFRESH_TTL_SECONDS = Number(process.env.REFRESH_TTL_SECONDS || 60 * 60 * 24 * 30);
const DATA_DIR = process.env.DATA_DIR || join(__dirname, 'data');

// --- Tiny helpers ---
const json = (res, code, obj, extraHeaders = {}) => {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': ORIGIN,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    ...extraHeaders
  });
  res.end(JSON.stringify(obj));
};

const parseBody = async (req) => {
  const bufs = [];
  for await (const chunk of req) bufs.push(chunk);
  const raw = Buffer.concat(bufs).toString('utf8').trim();
  if (!raw) return {};
  if (req.headers['content-type']?.includes('application/json')) {
    return JSON.parse(raw);
  }
  if (req.headers['content-type']?.includes('application/x-www-form-urlencoded')) {
    return parse(raw);
  }
  return {};
};

const corsPreflight = (req, res) => {
  res.writeHead(204, {
    'Access-Control-Allow-Origin': ORIGIN,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end();
};

// --- Token (HMAC) ---
function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function signToken(payload, ttlSec) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now()/1000);
  const body = { ...payload, iat: now, exp: now + ttlSec };
  const A = base64url(Buffer.from(JSON.stringify(header)));
  const B = base64url(Buffer.from(JSON.stringify(body)));
  const data = `${A}.${B}`;
  const sig = createHmac('sha256', TOKEN_SECRET).update(data).digest();
  return `${data}.${base64url(sig)}`;
}
function verifyToken(token) {
  try {
    const [A, B, S] = token.split('.');
    if (!A || !B || !S) return null;
    const data = `${A}.${B}`;
    const expected = createHmac('sha256', TOKEN_SECRET).update(data).digest();
    const given = Buffer.from(S.replace(/-/g,'+').replace(/_/g,'/'), 'base64');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    const payload = JSON.parse(Buffer.from(B.replace(/-/g,'+').replace(/_/g,'/'), 'base64').toString('utf8'));
    if (payload.exp < Math.floor(Date.now()/1000)) return null;
    return payload;
  } catch { return null; }
}

// --- Password hashing (scrypt) ---
async function hashPassword(password) {
  const salt = randomBytes(16);
  const buf = await scrypt(password, salt, 32);
  return `${salt.toString('hex')}:${Buffer.from(buf).toString('hex')}`;
}
async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const salt = Buffer.from(saltHex, 'hex');
  const hash = Buffer.from(hashHex, 'hex');
  const buf = await scrypt(password, salt, hash.length);
  return timingSafeEqual(hash, Buffer.from(buf));
}

// --- Storage bootstrap ---
await mkdir(DATA_DIR, { recursive: true });
const db = await openHive(DATA_DIR);
const users = await db.collection('users');
const sessions = await db.collection('sessions');
await users.ensureIndex('email');

// --- Static server (Vue app) ---
async function serveStatic(req, res) {
  let file = 'index.html';
  const url = new URL(req.url, ORIGIN);
  if (url.pathname !== '/') file = url.pathname.slice(1);
  const abs = join(__dirname, 'public', file);
  try {
    await stat(abs);
    const ext = extname(abs).toLowerCase();
    const type =
      ext === '.js' ? 'text/javascript'
      : ext === '.css' ? 'text/css'
      : ext === '.html' ? 'text/html; charset=utf-8'
      : 'application/octet-stream';
    const buf = await readFile(abs);
    res.writeHead(200, {
      'Content-Type': type,
      'Access-Control-Allow-Origin': ORIGIN,
      'Access-Control-Allow-Credentials': 'true'
    });
    res.end(buf);
  } catch {
    res.writeHead(302, { Location: '/' });
    res.end();
  }
}

// --- Routes ---
async function handleRegister(req, res) {
  const body = await parseBody(req);
  const { email, password } = body;
  if (!email || !password) return json(res, 400, { error: 'email and password required' });
  const exists = await users.find({ where: { email: { $eq: email } }, limit: 1 });
  if (exists.length) return json(res, 409, { error: 'email already registered' });
  const password_hash = await hashPassword(password);
  const { id } = await users.insert({ email, password_hash, role: 'user', created_at: Date.now() });
  return json(res, 201, { id, email });
}
async function handleLogin(req, res) {
  const body = await parseBody(req);
  const { email, password } = body;
  if (!email || !password) return json(res, 400, { error: 'email and password required' });
  const found = await users.find({ where: { email: { $eq: email } }, limit: 1 });
  if (!found.length) return json(res, 401, { error: 'invalid credentials' });
  const user = found[0];
  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) return json(res, 401, { error: 'invalid credentials' });

  const session_id = base64url(randomBytes(12));
  const access = signToken({ sub: user.id, email: user.email, role: user.role, sid: session_id }, TOKEN_TTL_SECONDS);
  const refresh = signToken({ sub: user.id, sid: session_id, typ: 'refresh' }, REFRESH_TTL_SECONDS);

  await sessions.insert({
    session_id,
    user_id: user.id,
    created_at: Date.now(),
    expires_at: Date.now() + REFRESH_TTL_SECONDS * 1000
  });

  return json(res, 200, { access_token: access, refresh_token: refresh });
}
async function handleRefresh(req, res) {
  const body = await parseBody(req);
  const { refresh_token } = body;
  const payload = refresh_token ? verifyToken(refresh_token) : null;
  if (!payload || payload.typ !== 'refresh') return json(res, 401, { error: 'invalid refresh token' });

  const sess = await sessions.find({ where: { session_id: { $eq: payload.sid } }, limit: 1 });
  if (!sess.length || sess[0].expires_at < Date.now()) return json(res, 401, { error: 'session expired' });

  const user = await users.find({ where: { id: { $eq: payload.sub } }, limit: 1 });
  if (!user.length) return json(res, 401, { error: 'user not found' });

  const access = signToken({ sub: user[0].id, email: user[0].email, role: user[0].role, sid: payload.sid }, TOKEN_TTL_SECONDS);
  return json(res, 200, { access_token: access });
}
async function handleMe(req, res) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  if (!payload) return json(res, 401, { error: 'unauthorized' });
  return json(res, 200, { user: { id: payload.sub, email: payload.email, role: payload.role } });
}
async function handleLogout(req, res) {
  const body = await parseBody(req);
  const { refresh_token } = body;
  const payload = refresh_token ? verifyToken(refresh_token) : null;
  if (payload?.sid) {
    const existing = await sessions.find({ where: { session_id: { $eq: payload.sid } }, limit: 1 });
    if (existing.length) await sessions.remove({ id: existing[0].id });
  }
  return json(res, 200, { ok: true });
}

// --- HTTP server ---
const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') return corsPreflight(req, res);

  const url = new URL(req.url, ORIGIN);
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname.startsWith('/assets') || url.pathname.endsWith('.js'))) {
    return serveStatic(req, res);
  }

  // API routes
  if (req.method === 'POST' && url.pathname === '/api/register') return handleRegister(req, res);
  if (req.method === 'POST' && url.pathname === '/api/login') return handleLogin(req, res);
  if (req.method === 'POST' && url.pathname === '/api/refresh') return handleRefresh(req, res);
  if (req.method === 'GET'  && url.pathname === '/api/me') return handleMe(req, res);
  if (req.method === 'POST' && url.pathname === '/api/logout') return handleLogout(req, res);

  // Not found
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`[vue-auth] listening on ${ORIGIN} (data dir: ${DATA_DIR})`);
});
