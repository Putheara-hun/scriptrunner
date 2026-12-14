#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describeConnectionFailure, isSupportedType, openConnection } from './lib/drivers/index.js';
import { runScript } from './lib/runner.js';
import { createUsageCounter } from './lib/usage.js';
import { guardConnections, resolveSafely } from './lib/netguard.js';
import { createRateLimiter } from './lib/ratelimit.js';
import { dumpDatabase } from './lib/backup.js';
import { changeUser, checkUserRequest, listUsers, supportsUsers } from './lib/users.js';

const IS_PUBLIC = (process.env.APP_MODE || (process.env.RENDER ? 'public' : 'local')).toLowerCase() === 'public';
const PUBLIC_HOST = (process.env.PUBLIC_HOST || process.env.RENDER_EXTERNAL_HOSTNAME || '').trim();
const PUBLIC_ORIGIN = PUBLIC_HOST ? `https://${PUBLIC_HOST}` : '';
const BIND_HOST = IS_PUBLIC ? '0.0.0.0' : '127.0.0.1';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const usage = createUsageCounter(path.join(process.env.DATA_DIR || path.join(ROOT, 'data'), 'usage.json'));
const FIRST_PORT = Number(process.env.PORT) || 5757;
const PORT_ATTEMPTS = IS_PUBLIC ? 1 : 10;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_SCRIPT_BYTES = (IS_PUBLIC ? 5 : 500) * 1024 * 1024;
const STATEMENT_TIMEOUT_MS = IS_PUBLIC ? 60000 : 0;
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 500;
const SCHEMA_TABLE_LIMIT = 500;
const SCHEMA_CONCURRENCY = 6;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const MAX_JOBS = 20;
const MAX_JOBS_PER_VISITOR = 4;

const connectLimiter = IS_PUBLIC ? createRateLimiter({ windowMs: 60000, max: 15 }) : null;
const requestLimiter = IS_PUBLIC ? createRateLimiter({ windowMs: 60000, max: 300 }) : null;

if (IS_PUBLIC) {
  guardConnections({ maxBytes: MAX_RESULT_BYTES });
  // One visitor's broken database server must not end everyone else's session.
  process.on('uncaughtException', (error) => console.error('Unexpected error:', error?.stack));
  process.on('unhandledRejection', (error) => console.error('Unexpected error:', error?.stack));
}

const STATIC_FILES = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/samples.js': ['public/samples.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['public/favicon.svg', 'image/svg+xml'],
};

const LOGO_DIR = path.join(ROOT, 'public', 'logos');
const LOGO_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  ...(IS_PUBLIC ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
};

const sessions = new Map();
let listeningPort = FIRST_PORT;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (declared > limit) {
    req.resume();
    throw new RequestError(413, `File is too large. The limit is ${Math.round(limit / 1024 / 1024)} MB.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new RequestError(413, `File is too large. The limit is ${Math.round(limit / 1024 / 1024)} MB.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    return JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8') || '{}');
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'Request body is not valid JSON.');
  }
}

function isTrustedRequest(req) {
  if (IS_PUBLIC) {
    if (req.method === 'GET') return true;
    const origin = req.headers.origin;
    if (!origin) return false;
    if (PUBLIC_ORIGIN) return origin === PUBLIC_ORIGIN;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }
  const hosts = [`127.0.0.1:${listeningPort}`, `localhost:${listeningPort}`];
  if (!hosts.includes(req.headers.host)) return false;
  const origin = req.headers.origin;
  return !origin || hosts.some((host) => origin === `http://${host}`);
}

function clientIp(req) {
  // Cloudflare, in front of Render, sets this itself. Visitors can put anything in X-Forwarded-For.
  const cloudflare = req.headers['cf-connecting-ip'];
  if (typeof cloudflare === 'string' && cloudflare) return cloudflare.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function requireSession(req) {
  const session = sessions.get(req.headers['x-session']);
  if (!session) throw new RequestError(401, 'This connection has ended. Connect again.');
  session.lastUsed = Date.now();
  return session;
}

function parseConnectionForm(form) {
  const type = String(form.type ?? '');
  if (!isSupportedType(type)) throw new RequestError(400, 'Choose a database type.');

  const server = String(form.server ?? '').trim();
  if (!server) throw new RequestError(400, 'Enter the server name.');

  const port = Number(form.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RequestError(400, 'Enter a port between 1 and 65535.');
  }

  const user = String(form.user ?? '').trim();
  if (!user) throw new RequestError(400, 'Enter the user name.');

  const database = String(form.database ?? '').trim();
  if (type === 'oracle' && !database) throw new RequestError(400, 'Enter the Oracle service name.');

  if (IS_PUBLIC) {
    if (!form.encrypt) {
      throw new RequestError(400, 'This website only connects with encryption (TLS), to protect your password. If your database does not support it, run "npx dbautorun" on your own computer.');
    }
    if (type === 'oracle' && !/^[\w.$#-]+$/.test(database)) throw new RequestError(400, 'The Oracle service name contains characters that are not allowed.');
  }

  return {
    type,
    server,
    port,
    user,
    database,
    password: String(form.password ?? ''),
    encrypt: Boolean(form.encrypt),
    verifyCertificate: Boolean(form.verifyCertificate),
    sysdba: Boolean(form.sysdba),
  };
}

function hostToResolve(config) {
  if (config.type === 'mssql') return config.server.split(',')[0].split('\\')[0].trim();
  return config.server;
}

async function handleConnect(req, res) {
  if (connectLimiter) {
    const { allowed, retryAfterMs } = connectLimiter.check(clientIp(req));
    if (!allowed) {
      const seconds = Math.ceil(retryAfterMs / 1000);
      res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(seconds) });
      res.end(JSON.stringify({ error: `Too many connection attempts. Wait ${seconds} seconds and try again.` }));
      return;
    }
  }

  const config = parseConnectionForm(await readJson(req));

  if (IS_PUBLIC) {
    if (sessions.size >= MAX_SESSIONS) {
      sendJson(res, 503, { error: 'The server is busy right now. Try again in a few minutes.' });
      return;
    }
    try {

      config.resolvedHost = await resolveSafely(hostToResolve(config));
    } catch (error) {
      sendJson(res, 400, { error: error.message });
      return;
    }
    config.statementTimeoutMs = STATEMENT_TIMEOUT_MS;
  }

  let connection;
  try {
    connection = await openConnection(config);
    const version = await connection.version();
    const database = (await connection.currentDatabase?.()) ?? config.database;
    const token = randomUUID();
    sessions.set(token, { config, stoppedRunId: null, lastUsed: Date.now() });
    sendJson(res, 200, { token, version, database });
  } catch (error) {
    sendJson(res, 400, { error: describeConnectionFailure(error, config) });
  } finally {
    await connection?.close().catch(() => {});
  }
}

async function handleRun(req, res, url) {
  const session = requireSession(req);
  const runId = url.searchParams.get('runId');
  const bytes = await readBody(req, MAX_SCRIPT_BYTES);

  const isNewRun = session.countedRunId !== runId;
  session.countedRunId = runId;
  usage.recordScript({ newRun: isNewRun, newUser: isNewRun && url.searchParams.get('newUser') === '1' });

  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });

  let clientGone = false;
  res.on('close', () => {
    clientGone = true;
  });

  await runScript({
    config: session.config,
    bytes,
    continueOnError: url.searchParams.get('onError') === 'continue',
    transaction: url.searchParams.get('transaction') === '1',
    emit: (event) => {
      if (!clientGone) res.write(`${JSON.stringify(event)}\n`);
    },
    isStopped: () => clientGone || session.stoppedRunId === runId,
  });
  res.end();
}

async function handleBackup(req, res) {
  const session = requireSession(req);
  let connection;
  try {
    connection = await openConnection(session.config);
    if (!connection.introspect) {
      sendJson(res, 400, { error: 'Backup is not available for this database type yet.' });
      return;
    }
    const base = (session.config.database || session.config.type).replace(/[^\w.-]/g, '_');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/sql; charset=utf-8',
      'Content-Disposition': `attachment; filename="${base}-backup-${stamp}.sql"`,
    });
    await dumpDatabase(connection.introspect, (chunk) => res.write(chunk), { database: session.config.database });
    res.end();
  } catch (error) {
    if (res.headersSent) res.end(`\n-- BACKUP FAILED: ${error.message}\n`);
    else sendJson(res, 400, { error: `Backup failed: ${describeConnectionFailure(error, session.config)}` });
  } finally {
    await connection?.close().catch(() => {});
  }
}

async function handleListDatabases(req, res) {
  if (connectLimiter) {
    const { allowed, retryAfterMs } = connectLimiter.check(clientIp(req));
    if (!allowed) {
      const seconds = Math.ceil(retryAfterMs / 1000);
      res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(seconds) });
      res.end(JSON.stringify({ error: `Too many connection attempts. Wait ${seconds} seconds and try again.` }));
      return;
    }
  }

  const config = parseConnectionForm(await readJson(req));
  if (config.type === 'oracle') {
    sendJson(res, 400, { error: 'Oracle does not list databases this way. Enter the service name directly.' });
    return;
  }

  if (IS_PUBLIC) {
    try {
      config.resolvedHost = await resolveSafely(hostToResolve(config));
    } catch (error) {
      sendJson(res, 400, { error: error.message });
      return;
    }
    config.statementTimeoutMs = STATEMENT_TIMEOUT_MS;
  }

  let connection;
  try {
    connection = await openConnection({ ...config, database: '' });
  } catch (error) {
    sendJson(res, 400, { error: describeConnectionFailure(error, config) });
    return;
  }

  try {
    const databases = connection.listDatabases ? await connection.listDatabases() : [];
    sendJson(res, 200, { databases });
  } catch {
    sendJson(res, 200, { databases: [] });
  } finally {
    await connection.close().catch(() => {});
  }
}

const DATABASE_NAME_LIMITS = { mssql: 128, postgres: 63, mysql: 64 };

async function readDatabaseName(req, type) {
  const limit = DATABASE_NAME_LIMITS[type];
  if (!limit) throw new RequestError(400, 'This database type does not support switching databases.');
  const name = String((await readJson(req)).database ?? '').trim();
  if (!name) throw new RequestError(400, 'Enter a database name.');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new RequestError(400, 'The database name contains characters that are not allowed.');
  // PostgreSQL counts bytes and silently cuts longer names.
  const length = type === 'postgres' ? Buffer.byteLength(name) : name.length;
  if (length > limit) throw new RequestError(400, `The database name is too long. The limit is ${limit} characters.`);
  return name;
}

// The server needs these databases to work, so they can never be deleted here.
const SYSTEM_DATABASES = {
  mssql: ['master', 'model', 'msdb', 'tempdb', 'distribution', 'rdsadmin'],
  postgres: ['postgres', 'template0', 'template1', 'rdsadmin'],
  mysql: ['mysql', 'information_schema', 'performance_schema', 'sys'],
};

function isSystemDatabase(type, name) {
  return SYSTEM_DATABASES[type].includes(name.toLowerCase());
}

async function handleSessionDatabases(req, res) {
  const session = requireSession(req);
  let connection;
  try {
    connection = await openConnection(session.config);
    if (!connection.listDatabases) {
      sendJson(res, 400, { error: 'This database type does not support switching databases.' });
      return;
    }
    const databases = await connection.listDatabases();
    sendJson(res, 200, {
      databases,
      current: await connection.currentDatabase(),
      system: databases.filter((name) => isSystemDatabase(session.config.type, name)),
    });
  } catch (error) {
    sendJson(res, 400, { error: describeConnectionFailure(error, session.config) });
  } finally {
    await connection?.close().catch(() => {});
  }
}

async function switchDatabase(session, name) {
  const config = { ...session.config, database: name };
  const connection = await openConnection(config);
  try {
    const database = await connection.currentDatabase();
    // A run in progress keeps the config object it started with.
    session.config = { ...config, database };
    return database;
  } finally {
    await connection.close().catch(() => {});
  }
}

async function handleUseDatabase(req, res) {
  const session = requireSession(req);
  const name = await readDatabaseName(req, session.config.type);
  try {
    sendJson(res, 200, { database: await switchDatabase(session, name) });
  } catch (error) {
    sendJson(res, 400, { error: describeConnectionFailure(error, session.config) });
  }
}

async function handleCreateDatabase(req, res) {
  const session = requireSession(req);
  const name = await readDatabaseName(req, session.config.type);
  let connection;
  try {
    connection = await openConnection(session.config);
    await connection.createDatabase(name);
  } catch (error) {
    sendJson(res, 400, { error: `Could not create the database: ${describeConnectionFailure(error, session.config)}` });
    return;
  } finally {
    await connection?.close().catch(() => {});
  }
  try {
    sendJson(res, 200, { database: await switchDatabase(session, name) });
  } catch (error) {
    sendJson(res, 400, {
      created: true,
      error: `"${name}" was created, but could not be opened: ${describeConnectionFailure(error, session.config)}`,
    });
  }
}

async function handleDropDatabase(req, res) {
  const session = requireSession(req);
  const { config } = session;
  if (!DATABASE_NAME_LIMITS[config.type]) throw new RequestError(400, 'This database type does not support deleting databases here.');
  const name = String((await readJson(req)).database ?? '');
  if (isSystemDatabase(config.type, name)) throw new RequestError(400, `"${name}" is a system database, so it cannot be deleted.`);
  let connection;
  try {
    connection = await openConnection(config);
    if (!(await connection.listDatabases()).includes(name)) throw new RequestError(400, `The database "${name}" was not found.`);
    // Some servers ignore upper and lower case in database names.
    const current = await connection.currentDatabase();
    if (current?.toLowerCase() === name.toLowerCase()) {
      throw new RequestError(400, 'You are using this database now. Switch to another one first, then delete it.');
    }
    await connection.dropDatabase(name);
    sendJson(res, 200, {});
  } catch (error) {
    if (error instanceof RequestError) throw error;
    sendJson(res, 400, { error: `Could not delete the database: ${describeConnectionFailure(error, config)}` });
  } finally {
    await connection?.close().catch(() => {});
  }
}

function requireUserSupport(session) {
  if (!supportsUsers(session.config.type)) {
    throw new RequestError(400, 'This database type does not support managing users here. Use the sample scripts instead.');
  }
}

async function handleListUsers(req, res) {
  const session = requireSession(req);
  requireUserSupport(session);
  let connection;
  try {
    connection = await openConnection(session.config);
    sendJson(res, 200, await listUsers(connection, session.config.type));
  } catch (error) {
    sendJson(res, 400, { error: `Could not load the users: ${describeConnectionFailure(error, session.config)}` });
  } finally {
    await connection?.close().catch(() => {});
  }
}

async function handleChangeUser(req, res) {
  const session = requireSession(req);
  requireUserSupport(session);
  const { config } = session;
  const body = await readJson(req);
  const request = {
    action: String(body.action ?? ''),
    name: String(body.name ?? '').trim(),
    host: body.host == null ? null : String(body.host),
    password: String(body.password ?? ''),
    level: String(body.level ?? ''),
  };
  // An existing name is matched exactly, so keep any spaces it has.
  if (request.action !== 'create') request.name = String(body.name ?? '');
  const problem = checkUserRequest(config.type, request);
  if (problem) throw new RequestError(400, problem);

  let connection;
  try {
    connection = await openConnection(config);
    const { statements, self } = await changeUser(connection, config.type, request);
    // Every request logs in again, so our own new password is needed from now on.
    if (self && request.action === 'password') session.config = { ...session.config, password: request.password };
    sendJson(res, 200, { statements });
  } catch (error) {
    sendJson(res, 400, { error: describeConnectionFailure(error, config) });
  } finally {
    await connection?.close().catch(() => {});
  }
}

function groupColumnsByTable(rows) {
  const byTable = new Map();
  for (const row of rows) {
    const key = `${row.schema ?? ''}.${row.table}`;
    let table = byTable.get(key);
    if (!table) {
      table = { schema: row.schema ?? null, name: row.table, columns: [] };
      byTable.set(key, table);
    }
    table.columns.push({ name: row.column, typeSql: row.typeSql });
  }
  return [...byTable.values()];
}

async function readTablesOneByOne(introspect) {
  const tables = (await introspect.tables()).slice(0, SCHEMA_TABLE_LIMIT);
  const out = new Array(tables.length);
  let next = 0;
  async function worker() {
    for (let i = next++; i < tables.length; i = next++) {
      const table = tables[i];
      let columns = [];
      try {
        columns = await introspect.columns(table);
      } catch {
        columns = [];
      }
      out[i] = {
        schema: table.schema ?? null,
        name: table.name,
        columns: columns.map((column) => ({ name: column.name, typeSql: column.typeSql })),
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCHEMA_CONCURRENCY, tables.length) }, worker));
  return out;
}

async function handleSchema(req, res) {
  const session = requireSession(req);
  let connection;
  try {
    connection = await openConnection(session.config);
    if (!connection.introspect) {
      sendJson(res, 200, { dialect: session.config.type, supported: false, tables: [], truncated: false });
      return;
    }

    const all = connection.introspect.overview
      ? groupColumnsByTable(await connection.introspect.overview())
      : await readTablesOneByOne(connection.introspect);
    const limited = all.slice(0, SCHEMA_TABLE_LIMIT);

    sendJson(res, 200, {
      dialect: session.config.type,
      supported: true,
      tables: limited,
      truncated: all.length > limited.length,
    });
  } catch (error) {
    sendJson(res, 400, { error: `Could not load the table list: ${describeConnectionFailure(error, session.config)}` });
  } finally {
    await connection?.close().catch(() => {});
  }
}

async function serveStatic(res, pathname) {
  const [file, contentType] = STATIC_FILES[pathname];
  let content = await readFile(path.join(ROOT, file));
  if (pathname === '/') {
    content = content.toString('utf8').replace('__APP_PUBLIC__', IS_PUBLIC ? 'true' : 'false');
  }
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': contentType });
  res.end(content);
}

async function serveLogo(res, pathname) {
  const name = pathname.slice('/logos/'.length);
  const ext = path.extname(name).toLowerCase();

  if (!/^[a-z0-9_-]+$/i.test(path.basename(name, ext)) || !Object.hasOwn(LOGO_TYPES, ext)) {
    sendJson(res, 404, { error: 'Not found.' });
    return;
  }
  try {
    const content = await readFile(path.join(LOGO_DIR, name));
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': LOGO_TYPES[ext], 'Cache-Control': 'max-age=3600' });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: 'Not found.' });
  }
}

// These open a database connection, so on a public site only a few may run at the same time.
const DATABASE_ROUTES = new Set([
  '/api/connect', '/api/list-databases', '/api/run', '/api/backup', '/api/schema', '/api/databases',
  '/api/use-database', '/api/create-database', '/api/drop-database', '/api/users',
]);
const jobs = new Map();
let jobCount = 0;

async function route(req, res) {
  if (!isTrustedRequest(req)) {
    sendJson(res, 403, { error: 'Request refused.' });
    return;
  }
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  if (!IS_PUBLIC || !DATABASE_ROUTES.has(pathname)) {
    await handleRoute(req, res, url, pathname);
    return;
  }

  const visitor = clientIp(req);
  if (!requestLimiter.check(visitor).allowed) throw new RequestError(429, 'Too many requests. Wait a minute and try again.');
  const running = jobs.get(visitor) ?? 0;
  if (running >= MAX_JOBS_PER_VISITOR) throw new RequestError(429, 'You already have several things running. Wait for one to finish.');
  if (jobCount >= MAX_JOBS) throw new RequestError(503, 'The server is busy right now. Try again in a few minutes.');
  jobs.set(visitor, running + 1);
  jobCount++;
  try {
    await handleRoute(req, res, url, pathname);
  } finally {
    jobCount--;
    const left = jobs.get(visitor) - 1;
    if (left > 0) jobs.set(visitor, left);
    else jobs.delete(visitor);
  }
}

async function handleRoute(req, res, url, pathname) {

  if (req.method === 'GET' && Object.hasOwn(STATIC_FILES, pathname)) {
    await serveStatic(res, pathname);
  } else if (req.method === 'GET' && pathname.startsWith('/logos/')) {
    await serveLogo(res, pathname);
  } else if (req.method === 'GET' && pathname === '/api/usage') {
    sendJson(res, 200, usage.totals());
  } else if (req.method === 'GET' && pathname === '/api/info') {
    sendJson(res, 200, { public: IS_PUBLIC });
  } else if (req.method === 'GET' && pathname === '/api/schema') {
    await handleSchema(req, res);
  } else if (req.method === 'GET' && pathname === '/api/databases') {
    await handleSessionDatabases(req, res);
  } else if (req.method === 'POST' && pathname === '/api/use-database') {
    await handleUseDatabase(req, res);
  } else if (req.method === 'POST' && pathname === '/api/create-database') {
    await handleCreateDatabase(req, res);
  } else if (req.method === 'POST' && pathname === '/api/drop-database') {
    await handleDropDatabase(req, res);
  } else if (req.method === 'GET' && pathname === '/api/users') {
    await handleListUsers(req, res);
  } else if (req.method === 'POST' && pathname === '/api/users') {
    await handleChangeUser(req, res);
  } else if (req.method === 'POST' && pathname === '/api/list-databases') {
    await handleListDatabases(req, res);
  } else if (req.method === 'POST' && pathname === '/api/connect') {
    await handleConnect(req, res);
  } else if (req.method === 'POST' && pathname === '/api/run') {
    await handleRun(req, res, url);
  } else if (req.method === 'POST' && pathname === '/api/backup') {
    await handleBackup(req, res);
  } else if (req.method === 'POST' && pathname === '/api/stop') {
    const session = requireSession(req);
    session.stoppedRunId = (await readJson(req)).runId;
    sendJson(res, 200, {});
  } else if (req.method === 'POST' && pathname === '/api/disconnect') {
    sessions.delete(req.headers['x-session']);
    sendJson(res, 200, {});
  } else {
    sendJson(res, 404, { error: 'Not found.' });
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => {
    const status = error instanceof RequestError ? error.status : 500;
    // Only the stack: some database errors also carry the SQL, which can contain a password.
    if (status === 500) console.error(error.stack);
    if (res.headersSent) res.end();
    else sendJson(res, status, { error: status === 500 && IS_PUBLIC ? 'Something went wrong on the server. Try again.' : error.message });
  });
});

server.requestTimeout = IS_PUBLIC ? 5 * 60000 : 0;
server.timeout = 0;

function openBrowser(url) {
  if (process.platform !== 'win32') return;
  try {
    const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {

  }
}

if (IS_PUBLIC) {
  setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [token, session] of sessions) {
      if (session.lastUsed < cutoff) sessions.delete(token);
    }
    connectLimiter?.prune();
    requestLimiter?.prune();
  }, 60000).unref();
}

function listen(port, attemptsLeft) {

  const onListening = () => {
    server.off('error', onError);
    listeningPort = port;
    const { users, runs, scripts } = usage.totals();
    if (IS_PUBLIC) {
      console.log(`DB AutoRun (public mode) is listening on ${BIND_HOST}:${port}${PUBLIC_HOST ? ` for ${PUBLIC_HOST}` : ''}`);
      console.log(`Used so far: ${users} users, ${runs} runs, ${scripts} scripts.`);
    } else {
      const url = `http://localhost:${port}`;
      console.log('');
      console.log(`  DB AutoRun is running. Open this in your browser:`);
      console.log(`  ${url}`);
      console.log('');
      console.log(`  Used so far: ${users} users, ${runs} runs, ${scripts} scripts.`);
      console.log('  Keep this window open while you use it. Press Ctrl+C to stop.');
      if (!process.argv.includes('--no-open')) openBrowser(url);
    }
  };
  const onError = (error) => {
    server.off('listening', onListening);
    if (error.code === 'EADDRINUSE' && attemptsLeft > 1) {
      listen(port + 1, attemptsLeft - 1);
    } else {
      console.error(`Could not start the server: ${error.message}`);
      process.exit(1);
    }
  };
  server.once('listening', onListening);
  server.once('error', onError);
  server.listen(port, BIND_HOST);
}

listen(FIRST_PORT, PORT_ATTEMPTS);
