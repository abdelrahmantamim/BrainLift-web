/**
 * The whole real stack for end-to-end tests:
 *
 *   PostgreSQL (embedded, or TEST_DATABASE_URL)  →  a fresh, migrated database
 *   the server            `node server.js` in server/            http://localhost:<base>
 *   the web app           `vite build` + `vite preview`           http://localhost:<base + 1>
 *
 * Web and API are on different ports on purpose: the browser talks to the API
 * cross-origin, as in production, so CORS and cookie mistakes show up here.
 *
 * Everything that belongs to one stack is keyed by its port base
 * (E2E_PORT_BASE, default 4610), so several stacks can run side by side:
 *
 *   web/.e2e/state-<base>.json     what is running (URLs, PIDs, temp paths)
 *   web/.e2e/dist-<base + 1>/      the build
 *   web/.e2e/logs/*-<base>.log     server / preview / build output
 *   <os tmp>/brainlift-e2e-<base>-*  uploaded files
 *
 * Used by Playwright's global setup/teardown, and runnable by hand:
 *
 *   node e2e/support/stack.mjs           start, print the URLs, stay up until Ctrl+C
 *   node e2e/support/stack.mjs status    what the state file says is running
 *   node e2e/support/stack.mjs stop      stop the stack recorded in the state file
 *
 * While a stack started by hand is up, `npx playwright test` with the same
 * port base uses it instead of starting its own (and leaves it running).
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const supportDir = path.dirname(fileURLToPath(import.meta.url));
export const webDir = path.resolve(supportDir, '..', '..');
export const repoDir = path.resolve(webDir, '..');
export const serverDir = path.join(repoDir, 'server');
export const e2eDir = path.join(webDir, '.e2e');

const DEFAULT_PORT_BASE = 4610;
const isWindows = process.platform === 'win32';

/** Ports, URLs and paths of the stack for a port base. Pure: nothing is started or read. */
export function stackConfig(env = process.env) {
  const raw = env.E2E_PORT_BASE;
  const portBase = raw === undefined || raw === '' ? DEFAULT_PORT_BASE : Number(raw);
  if (!Number.isInteger(portBase) || portBase < 1024 || portBase > 65534) {
    throw new Error(`E2E_PORT_BASE must be a port number between 1024 and 65534 (got "${raw}")`);
  }
  const apiPort = portBase;
  const webPort = portBase + 1;
  const apiUrl = `http://localhost:${apiPort}`;
  return {
    portBase,
    apiPort,
    webPort,
    apiUrl,
    apiBase: `${apiUrl}/api`,
    webUrl: `http://localhost:${webPort}`,
    stateFile: path.join(e2eDir, `state-${portBase}.json`),
    outDir: path.join(e2eDir, `dist-${webPort}`),
    logsDir: path.join(e2eDir, 'logs'),
    serverLog: path.join(e2eDir, 'logs', `server-${portBase}.log`),
    previewLog: path.join(e2eDir, 'logs', `preview-${portBase}.log`),
    buildLog: path.join(e2eDir, 'logs', `build-${portBase}.log`),
  };
}

// ───────────────────────────── processes ─────────────────────────────

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * When each of the given processes was created, as an opaque string; a PID
 * that is not running is absent. A PID alone is not an identity (the OS hands
 * numbers out again), PID + creation time is.
 */
function processBirths(pids) {
  const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  const births = new Map();
  if (wanted.length === 0) return births;
  if (isWindows) {
    const filter = wanted.map((pid) => `ProcessId=${pid}`).join(' OR ');
    const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToFileTimeUtc())" }`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`Could not inspect processes: ${result.stderr || result.error?.message || 'unknown error'}`);
    for (const line of result.stdout.split(/\r?\n/)) {
      const [pid, born] = line.trim().split(/\s+/);
      if (pid && born) births.set(Number(pid), born);
    }
  } else {
    const result = spawnSync('ps', ['-o', 'pid=,lstart=', '-p', wanted.join(',')], { encoding: 'utf8' });
    for (const line of (result.stdout || '').split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (match) births.set(Number(match[1]), match[2].trim());
    }
  }
  return births;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Ends a process and everything it started. Returns once it is gone. */
async function killTree(pid) {
  if (!isRunning(pid)) return;
  if (isWindows) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    // Children are started as process-group leaders (see `launch`).
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  }
  for (let i = 0; i < 100 && isRunning(pid); i += 1) await pause(100);
  if (isRunning(pid) && !isWindows) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function portIsFree(port) {
  // Both loopback families: `localhost` may mean either, and the server binds every interface.
  const probe = (host) =>
    new Promise((resolve) => {
      const socket = net.connect({ port, host });
      socket.setTimeout(1000);
      socket.once('connect', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('timeout', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(true));
    });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then((answers) => answers.every(Boolean));
}

function tail(file, lines = 40) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

/** `server-4610.log` → `server-4610.prev.log`: the log of the run before this one, kept for one more run. */
function previousLog(logFile) {
  return logFile.replace(/\.log$/, '.prev.log');
}

/**
 * Starts a child whose output goes to `logFile`. No shell, so the PID is the program's own.
 * The log of the previous start is kept beside it (`*.prev.log`), so a failure
 * can still be looked up after the next run has begun.
 */
function launch(command, args, { cwd, env, logFile }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  try {
    if (fs.statSync(logFile).size > 0) fs.renameSync(logFile, previousLog(logFile));
  } catch {
    // No earlier log, or it is still held open: this run's log simply replaces it.
  }
  const log = fs.openSync(logFile, 'w');
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ['ignore', log, log],
    windowsHide: true,
    detached: !isWindows,
  });
  fs.closeSync(log);
  return child;
}

// How long a process may take to answer for the first time. It normally takes a
// few seconds; the ceiling is for a machine that is busy with other work.
const READY_TIMEOUT_MS = 180_000;

/**
 * Have the server open its database connections before the first test needs
 * them. Each one is a new server process, which on a busy Windows machine can
 * take seconds; the first tests of a run would wait for them one by one.
 * Asking who a made-up session belongs to is a database lookup with no effect.
 */
async function warmDatabasePool(apiUrl, connections = 12) {
  const ask = () =>
    fetch(`${apiUrl}/api/auth/get-session`, {
      headers: { Authorization: `Bearer warm-up-${crypto.randomBytes(8).toString('hex')}` },
      signal: AbortSignal.timeout(60_000),
    }).then((response) => response.arrayBuffer(), () => undefined);
  await Promise.all(Array.from({ length: connections }, ask));
}

async function waitForHttp(url, { child, name, logFile, timeoutMs = READY_TIMEOUT_MS, accept = (status) => status === 200 }) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`${name} exited with code ${child.exitCode} before it was ready.\n--- ${logFile} ---\n${tail(logFile)}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      await response.arrayBuffer();
      if (accept(response.status)) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error.cause?.code || error.message;
    }
    await pause(200);
  }
  throw new Error(`${name} was not ready at ${url} after ${timeoutMs} ms (${last}).\n--- ${logFile} ---\n${tail(logFile)}`);
}

// ───────────────────────────── state file ─────────────────────────────

function writeState(config, state) {
  fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
  const temporary = `${config.stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, config.stateFile);
}

/** The state file of this port base, or null when there is none (or it is unreadable). */
export function readStackState(config = stackConfig()) {
  try {
    return JSON.parse(fs.readFileSync(config.stateFile, 'utf8'));
  } catch {
    return null;
  }
}

/** Which of the recorded processes are still the ones the state file means. */
function survivors(state) {
  const recorded = [...(state.processes ?? []), ...(state.owner ? [{ name: 'owner', ...state.owner }] : [])];
  const births = processBirths(recorded.map((entry) => entry.pid));
  return recorded.filter((entry) => births.has(entry.pid) && births.get(entry.pid) === entry.born);
}

function removeDirectory(directory, mustStartWith) {
  if (!directory) return;
  // Only ever delete what this file created.
  if (!path.basename(directory).startsWith(mustStartWith)) return;
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

/**
 * Ends whatever a state file says is running and removes its temporary
 * directories. Only processes whose PID *and* creation time match are touched.
 */
async function reap(config, state, { includeOwner = false } = {}) {
  const alive = survivors(state);
  // Web first, database last, so nothing logs errors about a vanished dependency.
  for (const name of ['preview', 'server', 'postgres']) {
    for (const entry of alive.filter((candidate) => candidate.name === name)) await killTree(entry.pid);
  }
  if (includeOwner) {
    for (const entry of alive.filter((candidate) => candidate.name === 'owner' && candidate.pid !== process.pid)) await killTree(entry.pid);
  }
  removeDirectory(state.tmpDir, 'brainlift-e2e-');
  removeDirectory(state.postgresDataDir, 'brainlift-pg-');
  fs.rmSync(config.stateFile, { force: true });
}

// ───────────────────────────── environment ─────────────────────────────

// What a child needs from the machine to run at all. Nothing else is inherited,
// so no key or URL from the developer's shell can reach the stack.
const OS_VARIABLES = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles',
  'ProgramFiles(x86)', 'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME',
  'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ',
];

function machineEnv() {
  const env = {};
  for (const name of OS_VARIABLES) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

/** Names (never values) defined in a dotenv file. */
function dotenvNames(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]/);
    if (match) names.push(match[1]);
  }
  return names;
}

function serverEnv(config, { databaseUrl, storageDir, secret }) {
  const explicit = {
    NODE_ENV: 'development',
    PORT: String(config.apiPort),
    DATABASE_URL: databaseUrl,
    DATABASE_SSL: 'disable',
    // Opening a connection starts a whole process on Windows. On a machine that
    // is busy with other work that can take longer than the server's default
    // 5 s, and the request would be answered 503 for a database that is fine.
    DATABASE_CONNECT_TIMEOUT_MS: '30000',
    // Opening a connection starts a server process, which on a busy Windows
    // machine has been seen to take several seconds: keep the ones we have.
    DATABASE_POOL_IDLE_TIMEOUT_MS: '0',
    BETTER_AUTH_SECRET: secret,
    BETTER_AUTH_URL: config.apiUrl,
    API_PUBLIC_URL: config.apiUrl,
    API_URL: config.apiUrl,
    // The web origin: CORS allowlist, OAuth return address, and what makes a
    // session a "web" session (paywall rules apply as in production).
    WEB_APP_URL: config.webUrl,
    FRONTEND_URL: config.webUrl,
    WEB_ORIGINS: config.webUrl,
    APP_URL: config.webUrl,
    OAUTH_STANDIN: 'true',
    // One hop, as behind a load balancer in production. The browser connects
    // directly (its address is the loopback address); the test helpers that
    // call the API from Node name a separate client address per test user in
    // X-Forwarded-For, so per-address limits are not shared by the whole suite.
    TRUST_PROXY: '1',
    STORAGE_DRIVER: 'local',
    STORAGE_LOCAL_DIR: storageDir,
    EMAIL_PROVIDER: 'console',
    LOG_LEVEL: 'info',
    // No AI provider, parser, cache, analytics, push or mail service is ever
    // reachable from a test: AI endpoints answer 503 AI_NOT_CONFIGURED.
    OPENAI_API_KEY: '',
    GOOGLE_API_KEY: '',
    OPEN_ROUTER_API: '',
    UNIFIED_PARSER_URL: '',
    UNIFIED_PARSER_API_KEY: '',
    REDIS_URL: '',
    REDIS_HOST: '',
    REDIS_PASSWORD: '',
    POSTHOG_API_KEY: '',
    RESEND_API_KEY: '',
    SENDGRID_API_KEY: '',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    VAPID_PUBLIC_KEY: '',
    VAPID_PRIVATE_KEY: '',
    GOOGLE_WEB_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    APPLE_WEB_CLIENT_ID: '',
    REVENUECAT_WEBHOOK_AUTH_KEY: '',
    EXPRESS_API_KEY: '',
    JWT_SECRET: '',
  };
  // server.js loads server/.env with dotenv, which never replaces a variable
  // that is already set. Every name that file defines is therefore set here
  // first (to nothing, unless it is one of ours), so not one value from a
  // developer's .env — keys, mail credentials, URLs — reaches the test stack.
  const neutralised = {};
  for (const name of dotenvNames(path.join(serverDir, '.env'))) neutralised[name] = '';
  return { ...machineEnv(), ...neutralised, ...explicit };
}

function webBuildEnv(config) {
  const explicit = {
    NODE_ENV: 'production',
    VITE_API_URL: config.apiBase,
    VITE_POSTHOG_API_KEY: '',
    VITE_POSTHOG_HOST: '',
    VITE_POSTHOG_DEBUG: '',
    VITE_PWA_DEV: '',
  };
  // Same reasoning as for the server: Vite reads web/.env* but an existing
  // variable wins, so every VITE_ name those files define is pinned first.
  const neutralised = {};
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    for (const name of dotenvNames(path.join(webDir, file))) if (name.startsWith('VITE_')) neutralised[name] = '';
  }
  return { ...machineEnv(), ...neutralised, ...explicit };
}

// ───────────────────────────── the parts ─────────────────────────────

async function startDatabase(config) {
  const serverRequire = createRequire(path.join(serverDir, 'package.json'));
  const pg = serverRequire('pg');
  const { startPostgres } = await import(pathToFileURL(path.join(serverDir, 'test', 'helpers', 'pg.js')).href);
  const { migrate } = await import(pathToFileURL(path.join(serverDir, 'db', 'migrate.js')).href);

  const server = await startPostgres();
  let postmaster = null;
  let dataDir = null;
  const name = `e2e_${config.portBase}_${crypto.randomBytes(4).toString('hex')}`;
  try {
    const admin = new pg.Client({ connectionString: server.adminUrl });
    await admin.connect();
    try {
      if (server.embedded) {
        dataDir = (await admin.query('SHOW data_directory')).rows[0].data_directory;
        // First line of postmaster.pid is the server's process id.
        postmaster = Number(fs.readFileSync(path.join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
      }
      await admin.query(`CREATE DATABASE ${name}`);
    } finally {
      await admin.end();
    }
    const url = new URL(server.adminUrl);
    url.pathname = `/${name}`;
    const databaseUrl = url.toString();
    await migrate({ connectionString: databaseUrl });

    return {
      databaseUrl,
      embedded: server.embedded,
      postmaster: Number.isInteger(postmaster) ? postmaster : null,
      dataDir: server.embedded && dataDir ? path.resolve(dataDir) : null,
      stop: async () => {
        if (!server.embedded) {
          // Someone else's server: remove only the database this run created.
          const cleanup = new pg.Client({ connectionString: server.adminUrl });
          await cleanup.connect();
          try {
            await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
          } finally {
            await cleanup.end();
          }
        }
        await server.stop();
      },
    };
  } catch (error) {
    await server.stop().catch(() => {});
    throw error;
  }
}

const viteBin = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
const BUILD_MARKER = '.e2e-build.json';

function existingBuild(config) {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(config.outDir, BUILD_MARKER), 'utf8'));
    return marker.apiBase === config.apiBase && fs.existsSync(path.join(config.outDir, 'index.html')) && fs.existsSync(path.join(config.outDir, 'sw.js'));
  } catch {
    return false;
  }
}

/** `vite build` into the stack's own directory (never web/dist). */
async function buildWeb(config, log) {
  if (process.env.E2E_SKIP_BUILD === '1') {
    if (existingBuild(config)) {
      log(`web build  reusing ${path.relative(webDir, config.outDir)} (E2E_SKIP_BUILD=1)`);
      return;
    }
    log('web build  E2E_SKIP_BUILD=1 but there is no build for this port base yet; building');
  }
  const started = Date.now();
  const child = launch(process.execPath, [viteBin, 'build', '--outDir', config.outDir, '--emptyOutDir'], {
    cwd: webDir,
    env: webBuildEnv(config),
    logFile: config.buildLog,
  });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  if (code !== 0) throw new Error(`vite build failed with code ${code}.\n--- ${config.buildLog} ---\n${tail(config.buildLog, 60)}`);
  fs.writeFileSync(path.join(config.outDir, BUILD_MARKER), JSON.stringify({ apiBase: config.apiBase, builtAt: new Date().toISOString() }));
  log(`web build  ${((Date.now() - started) / 1000).toFixed(1)} s → ${path.relative(webDir, config.outDir)}`);
}

// ───────────────────────────── start / stop ─────────────────────────────

/** True when the stack a state file describes is up and answering. */
async function isHealthy(state) {
  const ok = async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      await response.arrayBuffer();
      return response.status === 200;
    } catch {
      return false;
    }
  };
  return (await ok(`${state.apiUrl}/ready`)) && (await ok(`${state.webUrl}/`));
}

/**
 * Starts the stack for the current port base and returns its state (also
 * written to the state file). If a stack started by hand is already serving
 * this port base it is returned as is, marked `reused`.
 *
 * @param {object} [options]
 * @param {'playwright'|'standalone'} [options.mode]
 * @param {(line: string) => void} [options.log]
 */
export async function startStack({ mode = 'playwright', log = () => {} } = {}) {
  const config = stackConfig();
  fs.mkdirSync(config.logsDir, { recursive: true });

  const previous = readStackState(config);
  if (previous) {
    const alive = survivors(previous);
    const ownerAlive = alive.some((entry) => entry.name === 'owner');
    if (ownerAlive && previous.mode === 'standalone' && previous.ready && (await isHealthy(previous))) {
      log(`stack      using the one already running on port base ${config.portBase} (pid ${previous.owner.pid})`);
      return { ...previous, reused: true };
    }
    if (ownerAlive && previous.owner.pid !== process.pid) {
      throw new Error(
        `Another E2E run (pid ${previous.owner.pid}) is using port base ${config.portBase}. ` +
          'Wait for it, or set E2E_PORT_BASE to another free even port (the API takes the base, the web app base + 1).',
      );
    }
    // The run that wrote this file is gone (crashed or was killed): clear up after it.
    log(`stack      cleaning up after a previous run on port base ${config.portBase}`);
    await reap(config, previous);
  }

  for (const port of [config.apiPort, config.webPort]) {
    if (!(await portIsFree(port))) {
      throw new Error(`Port ${port} is in use by something this harness did not start. Set E2E_PORT_BASE to another port base.`);
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `brainlift-e2e-${config.portBase}-`));
  const storageDir = path.join(tmpDir, 'uploads');
  fs.mkdirSync(storageDir, { recursive: true });

  const state = {
    portBase: config.portBase,
    mode,
    ready: false,
    apiUrl: config.apiUrl,
    apiBase: config.apiBase,
    webUrl: config.webUrl,
    databaseUrl: null,
    storageDir,
    tmpDir,
    postgresDataDir: null,
    logs: { server: config.serverLog, preview: config.previewLog, build: config.buildLog },
    owner: { pid: process.pid, born: processBirths([process.pid]).get(process.pid) ?? null },
    processes: [],
    startedAt: new Date().toISOString(),
  };
  writeState(config, state);

  const record = (name, pid) => {
    const born = processBirths([pid]).get(pid);
    if (born) state.processes.push({ name, pid, born });
    writeState(config, state);
  };

  let database = null;
  const children = [];
  try {
    // The database and the build do not depend on each other.
    const building = buildWeb(config, log);
    building.catch(() => {});
    database = await startDatabase(config);
    state.databaseUrl = database.databaseUrl;
    state.postgresDataDir = database.dataDir;
    if (database.postmaster) record('postgres', database.postmaster);
    else writeState(config, state);
    log(`database   ${database.embedded ? 'embedded PostgreSQL' : 'TEST_DATABASE_URL server'}, migrated`);

    const server = launch(process.execPath, ['server.js'], {
      cwd: serverDir,
      env: serverEnv(config, { databaseUrl: database.databaseUrl, storageDir, secret: crypto.randomBytes(32).toString('hex') }),
      logFile: config.serverLog,
    });
    children.push(server);
    record('server', server.pid);
    await waitForHttp(`${config.apiUrl}/ready`, { child: server, name: 'The server', logFile: config.serverLog });
    await warmDatabasePool(config.apiUrl);
    log(`server     ${config.apiUrl}`);

    await building;
    const preview = launch(
      process.execPath,
      [viteBin, 'preview', '--outDir', config.outDir, '--port', String(config.webPort), '--strictPort', '--host', 'localhost'],
      { cwd: webDir, env: webBuildEnv(config), logFile: config.previewLog },
    );
    children.push(preview);
    record('preview', preview.pid);
    await waitForHttp(`${config.webUrl}/`, { child: preview, name: 'The web preview', logFile: config.previewLog });
    await waitForHttp(`${config.webUrl}/sw.js`, { child: preview, name: 'The service worker file', logFile: config.previewLog });
    log(`web        ${config.webUrl}`);
  } catch (error) {
    for (const child of children.reverse()) await killTree(child.pid);
    if (database) await database.stop().catch(() => {});
    removeDirectory(tmpDir, 'brainlift-e2e-');
    fs.rmSync(config.stateFile, { force: true });
    throw error;
  }

  state.ready = true;
  writeState(config, state);

  const stop = async () => {
    for (const child of children.reverse()) await killTree(child.pid);
    await database.stop().catch(() => {});
    removeDirectory(tmpDir, 'brainlift-e2e-');
    fs.rmSync(config.stateFile, { force: true });
  };
  return { ...state, reused: false, stop };
}

/**
 * Stops a stack. With the object `startStack` returned, exactly what that
 * call started; without it, whatever the state file of this port base records
 * (a stack left behind by a run that died, or one started by hand).
 */
export async function stopStack(started) {
  if (started?.reused) return;
  if (started?.stop) {
    await started.stop();
    return;
  }
  const config = stackConfig();
  const state = readStackState(config);
  if (state) await reap(config, state, { includeOwner: state.mode === 'standalone' });
}

// ───────────────────────────── command line ─────────────────────────────

async function main() {
  const command = process.argv[2] ?? 'start';
  const config = stackConfig();
  const print = (line) => process.stdout.write(`${line}\n`);

  if (command === 'status') {
    const state = readStackState(config);
    if (!state) {
      print(`No stack is recorded for port base ${config.portBase}.`);
      return;
    }
    const alive = survivors(state).map((entry) => `${entry.name} (pid ${entry.pid})`);
    print(`Port base ${state.portBase}, mode ${state.mode}, started ${state.startedAt}`);
    print(`  web   ${state.webUrl}\n  api   ${state.apiUrl}`);
    print(`  alive ${alive.length > 0 ? alive.join(', ') : 'nothing'}`);
    print(`  answering ${(await isHealthy(state)) ? 'yes' : 'no'}`);
    return;
  }

  if (command === 'stop') {
    const state = readStackState(config);
    if (!state) {
      print(`No stack is recorded for port base ${config.portBase}.`);
      return;
    }
    await stopStack();
    print(`Stopped the stack on port base ${config.portBase}.`);
    return;
  }

  if (command !== 'start') {
    print('Usage: node e2e/support/stack.mjs [start|status|stop]');
    process.exitCode = 2;
    return;
  }

  const stack = await startStack({ mode: 'standalone', log: print });
  if (stack.reused) {
    print('A stack for this port base is already running; nothing started.');
    return;
  }
  print('');
  print(`  Web app   ${stack.webUrl}`);
  print(`  API       ${stack.apiBase}`);
  print(`  Database  ${stack.databaseUrl}`);
  print(`  Logs      ${path.relative(process.cwd(), config.logsDir) || config.logsDir}`);
  print('');
  print('Run specs against it from another terminal (same E2E_PORT_BASE). Ctrl+C stops everything.');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    print('\nStopping…');
    try {
      await stopStack(stack);
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  // Keeps the process alive; the children are not attached to its event loop.
  setInterval(() => {}, 1 << 30);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exit(1);
  });
}
