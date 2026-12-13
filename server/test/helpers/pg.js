/**
 * Real PostgreSQL for tests.
 *
 * By default this starts a private PostgreSQL server from the
 * `embedded-postgres` package (real server binaries, no Docker) on a free
 * port in a temporary directory. Set TEST_DATABASE_URL to the URL of a
 * database on a server where the test user may CREATE DATABASE to use that
 * server instead (CI, or checking a specific PostgreSQL version).
 *
 * Integration tests (`npm run test:integration`) start one server for the
 * whole run in `pgGlobalSetup.js`; each test file then asks for its own
 * database with `createTestDatabase()`.
 *
 * How a server started here is stopped matters, on Windows above all:
 *
 *  - It is asked to shut down (`pg_ctl stop`) and never killed from outside
 *    while it is healthy. Killing the server's process tree ends its children
 *    first; the postmaster answers by starting crash recovery, and that new
 *    child is not in the tree being killed. It outlives the postmaster, keeps
 *    the shared memory block and the data directory, and the next start on
 *    that directory fails with "pre-existing shared memory block is still in
 *    use" (and removing the directory with EBUSY).
 *  - "Stopped" means the server's log pipe reached its end: the postmaster and
 *    every process that inherited the pipe from it are gone, so the port, the
 *    shared memory and the files are free.
 *  - Each data directory has a watcher process that outlives the test run. If
 *    the run is killed — however hard — the watcher stops the server and
 *    removes the directory. Set TEST_PG_LOG_DIR to keep the servers' logs.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../../db/migrate.js';

export const TEMPLATE_DB = 'brainlift_test_template';

const WINDOWS = process.platform === 'win32';
const SELF = fileURLToPath(import.meta.url);
const DATA_DIR_PREFIX = 'brainlift-pg-';
const READY_LINE = 'database system is ready to accept connections';
const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 60_000;
// The two ways this file runs as a program of its own (see the end of the file).
const WATCH = '--watch-data-dir';
const WATCHING = '--watching-data-dir';

/**
 * The suite's shared server.
 *
 * max_connections: every test file has the application pool (up to 20
 * connections) and its own pool (5) open against it, and the files run in
 * parallel. PostgreSQL's default of 100 is one busy moment away from "too
 * many clients", which the application reports as a 503.
 *
 * fsync: nothing in this directory outlives the run, so nothing needs to be
 * forced to disk. Every DROP DATABASE waits for a checkpoint, and the first
 * one of a run has all the freshly cloned test databases to flush: measured
 * at 14–17 s with fsync on (12 s of it disk sync) against 5 s with it off —
 * time that the first test file to finish spends inside its afterAll.
 */
const SUITE_SERVER_FLAGS = ['-c', 'max_connections=500', '-c', 'fsync=off'];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run a program to its end. Never rejects: `{ ok, output }`. */
function exec(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${stdout}${stderr}`.trim() });
    });
  });
}

/** True when `promise` settles within `ms`. */
function settledWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(done, done);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function withDatabase(url, database) {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** Paths of the server programs for this machine: `{ postgres, initdb, pg_ctl }`. */
function binaries() {
  return import(`@embedded-postgres/${WINDOWS ? 'windows' : process.platform}-${process.arch}`);
}

const clusterUrl = (cluster) => `postgresql://postgres:postgres@127.0.0.1:${cluster.port}/postgres`;

function remember(cluster, text) {
  const chunk = String(text);
  for (const line of chunk.split(/\r?\n/)) {
    if (line.trim()) cluster.log.push(line.trimEnd());
  }
  if (cluster.log.length > 60) cluster.log.splice(0, cluster.log.length - 60);
  if (process.env.TEST_PG_LOG_DIR) {
    try {
      fs.mkdirSync(process.env.TEST_PG_LOG_DIR, { recursive: true });
      fs.appendFileSync(path.join(process.env.TEST_PG_LOG_DIR, `${path.basename(cluster.databaseDir)}.log`), chunk);
    } catch {
      // the log copy is a convenience
    }
  }
}

/**
 * Remove a data directory. After the server is gone nothing of ours holds it,
 * but a virus scanner or indexer may still have a file open for a moment:
 * "busy" is waited out for a bounded time, anything else is an error.
 */
async function removeDir(directory) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await fs.promises.rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const busy = error.code === 'EBUSY' || error.code === 'ENOTEMPTY' || (WINDOWS && error.code === 'EPERM');
      if (!busy || Date.now() > deadline) throw error;
      await pause(100);
    }
  }
}

/**
 * Last resort, for a server that did not answer `pg_ctl stop` or that was
 * killed by someone else: end the postmaster and what it left behind.
 *
 * The order is the point. The postmaster goes first; once it is gone nothing
 * can start another child, so the children that are listed then are all there
 * are. A process is only touched when it is provably ours: the postmaster by
 * the data directory on its command line, a child by its parent's id (and not
 * younger than whatever process may have been given that id since).
 */
async function forceDown(pid, databaseDir) {
  const name = path.basename(databaseDir);
  if (WINDOWS) {
    const script = [
      `$root = Get-CimInstance Win32_Process -Filter "Name='postgres.exe' and ProcessId=${pid}" | Where-Object { $_.CommandLine -like '*${name}*' }`,
      `if ($root) { Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue; Wait-Process -Id ${pid} -Timeout 30 -ErrorAction SilentlyContinue }`,
      `$holder = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
      `Get-CimInstance Win32_Process -Filter "Name='postgres.exe' and ParentProcessId=${pid}"`
        + ` | Where-Object { $_.CommandLine -like '*--forkchild*' -and (-not $holder -or $_.CreationDate -lt $holder.CreationDate) }`
        + ' | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    ].join('; ');
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 90_000);
    return;
  }
  // Elsewhere the children notice that the postmaster is gone and leave by themselves.
  const listed = await exec('ps', ['-o', 'command=', '-p', String(pid)], 10_000);
  if (listed.ok && listed.output.includes(name)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** Where the owner of a data directory listens for its watcher: a named pipe (Windows) or a socket file next to the directory. */
const ownerSocket = (databaseDir) => (WINDOWS ? `\\\\.\\pipe\\${path.basename(databaseDir)}` : `${databaseDir}.owner`);

/**
 * Start the watcher of a data directory. The watcher connects to a socket
 * that only this process serves; when this process ends, for whatever reason,
 * the connection ends with it and the watcher cleans up (`watchDataDir` below).
 * @returns {Promise<{ release: () => void }>}
 */
async function startWatcher(databaseDir) {
  const connections = new Set();
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.unref();
    connections.add(socket);
  });
  server.unref();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(ownerSocket(databaseDir), resolve);
  });
  server.on('error', () => {});
  const launcher = spawn(process.execPath, [SELF, WATCH, databaseDir], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  launcher.on('error', () => {});
  launcher.unref();
  return {
    release() {
      for (const socket of connections) socket.destroy();
      server.close();
    },
  };
}

/** initdb in a new temporary directory. Nothing is running yet. */
async function createCluster(prefix, flags = []) {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const bin = await binaries();
  const databaseDir = path.join(os.tmpdir(), `${prefix}${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const cluster = {
    bin,
    databaseDir,
    flags,
    port: 0,
    child: null,
    closed: null,
    log: [],
    queue: Promise.resolve(),
    watcher: await startWatcher(databaseDir),
  };
  try {
    // The package is used for initdb only. It never learns of the server
    // process, so its own stop (a tree kill) and its exit hook have nothing to act on.
    await new EmbeddedPostgres({
      databaseDir,
      user: 'postgres',
      password: 'postgres',
      persistent: true,
      // Without this a Windows host creates the cluster in its ANSI code page
      // and any non-Latin text in a test fails to store.
      initdbFlags: ['--encoding=UTF8'],
      onLog: (message) => remember(cluster, message),
      onError: () => {},
    }).initialise();
  } catch (error) {
    await destroyCluster(cluster).catch(() => {});
    throw error;
  }
  return cluster;
}

/** Start the server on `cluster.port`. Resolves once it has answered a query. */
async function startCluster(cluster) {
  const child = spawn(cluster.bin.postgres, ['-D', cluster.databaseDir, '-p', String(cluster.port), ...cluster.flags], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    env: { ...process.env, LC_MESSAGES: 'C' },
  });
  // Every server process writes its log to this pipe, so 'close' is the
  // moment the last of them is gone — not just the postmaster ('exit').
  const closed = new Promise((resolve) => {
    child.once('close', resolve);
    child.once('error', resolve); // could not be started at all
  });
  let unread = '';
  const ready = new Promise((resolve, reject) => {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      remember(cluster, chunk);
      if (unread === null) return;
      unread += chunk;
      if (unread.includes(READY_LINE)) {
        unread = null;
        resolve();
      }
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`the server process ended (${signal ?? `code ${code}`})`)));
  });
  cluster.child = child;
  cluster.closed = closed;

  let timer;
  const tooLate = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no "${READY_LINE}" after ${START_TIMEOUT_MS} ms`)), START_TIMEOUT_MS);
  });
  try {
    await Promise.race([ready, tooLate]);
    // The log line says so; a query proves it.
    const client = new pg.Client({ connectionString: clusterUrl(cluster) });
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('SELECT 1');
    } finally {
      await client.end().catch(() => {});
    }
  } catch (error) {
    await stopCluster(cluster).catch(() => {});
    throw new Error(`PostgreSQL did not start on port ${cluster.port}: ${error.message}\n${cluster.log.slice(-15).join('\n')}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
  // Left running by mistake, the server must not keep this process alive; the watcher ends it.
  child.unref();
  child.stderr.unref?.();
}

/** First start: on a port that is free now. If another process takes it before the server binds, choose again. */
async function startOnFreePort(cluster) {
  for (let attempt = 1; ; attempt += 1) {
    cluster.port = await freePort();
    try {
      await startCluster(cluster);
      return;
    } catch (error) {
      if (attempt >= 5 || !/could not bind|could not create any TCP\/IP sockets/i.test(error.message)) throw error;
    }
  }
}

/**
 * Stop the server and wait until it is entirely gone. An immediate shutdown:
 * to its clients the server vanishes mid-statement, as in a crash, but it is
 * the postmaster itself that ends its children and then exits.
 */
async function stopCluster(cluster) {
  const { child, closed } = cluster;
  if (!child) return;
  let asked = { ok: true, output: '' };
  if (child.exitCode === null && child.signalCode === null) {
    asked = await exec(
      cluster.bin.pg_ctl,
      ['stop', '-D', cluster.databaseDir, '-m', 'immediate', '-w', '-t', String(STOP_TIMEOUT_MS / 1000)],
      STOP_TIMEOUT_MS + 10_000,
    );
  }
  // pg_ctl returns when the postmaster has removed its lock file, its last act before exiting.
  if (!(await settledWithin(closed, asked.ok ? 30_000 : 0))) {
    if (child.pid) await forceDown(child.pid, cluster.databaseDir);
    if (!(await settledWithin(closed, 30_000))) {
      throw new Error(`PostgreSQL (pid ${child.pid}) did not stop. ${asked.output}\n${cluster.log.slice(-15).join('\n')}`);
    }
  }
  cluster.child = null;
  cluster.closed = null;
}

/** Stop the server, remove its directory, and let the watcher go. */
async function destroyCluster(cluster) {
  try {
    await stopCluster(cluster);
    await removeDir(cluster.databaseDir);
  } finally {
    // Whatever is left (nothing, unless the lines above failed) is the watcher's.
    cluster.watcher.release();
  }
}

/** One operation on a cluster at a time: a start always waits for the stop before it. */
function inTurn(cluster, operation) {
  const result = cluster.queue.then(operation);
  cluster.queue = result.catch(() => {});
  return result;
}

/**
 * Start (or attach to) a PostgreSQL server.
 * @returns {Promise<{ adminUrl: string, embedded: boolean, stop: () => Promise<void> }>}
 */
export async function startPostgres() {
  if (process.env.TEST_DATABASE_URL) {
    return { adminUrl: process.env.TEST_DATABASE_URL, embedded: false, stop: async () => {} };
  }

  const cluster = await createCluster(DATA_DIR_PREFIX, SUITE_SERVER_FLAGS);
  try {
    await startOnFreePort(cluster);
  } catch (error) {
    await destroyCluster(cluster).catch(() => {});
    throw error;
  }

  return {
    adminUrl: clusterUrl(cluster),
    embedded: true,
    stop: () => inTurn(cluster, () => destroyCluster(cluster)),
  };
}

/**
 * A private PostgreSQL server that a test can stop and start again on the
 * same port and data directory — for exercising database outages. Always an
 * embedded server (an external TEST_DATABASE_URL server is not ours to stop).
 *
 * `stop()` resolves when the server is entirely gone (connections to the port
 * are refused, the data directory is free); `start()` resolves when it has
 * answered a query again.
 *
 * @returns {Promise<{ url: string, port: number, running: () => boolean,
 *   stop: () => Promise<void>, start: () => Promise<void>, destroy: () => Promise<void> }>}
 */
export async function startRestartablePostgres() {
  const cluster = await createCluster(`${DATA_DIR_PREFIX}outage-`);
  try {
    await startOnFreePort(cluster);
  } catch (error) {
    await destroyCluster(cluster).catch(() => {});
    throw error;
  }
  let running = true;

  return {
    url: clusterUrl(cluster),
    port: cluster.port,
    running: () => running,
    stop: () => inTurn(cluster, async () => {
      if (!running) return;
      running = false;
      await stopCluster(cluster);
    }),
    start: () => inTurn(cluster, async () => {
      if (running) return;
      await startCluster(cluster);
      running = true;
    }),
    destroy: () => inTurn(cluster, async () => {
      running = false;
      await destroyCluster(cluster);
    }),
  };
}

/** Create the migrated template database that test databases are cloned from. */
export async function prepareTemplate(adminUrl) {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE_DB}`);
    await admin.query(`CREATE DATABASE ${TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  await migrate({ connectionString: withDatabase(adminUrl, TEMPLATE_DB) });
}

async function resolveAdminUrl() {
  if (process.env.TEST_PG_ADMIN_URL) return process.env.TEST_PG_ADMIN_URL;
  try {
    const { inject } = await import('vitest');
    const provided = inject('pgAdminUrl');
    if (provided) return provided;
  } catch {
    // not running under vitest
  }
  throw new Error(
    'No test PostgreSQL server. Run through `npm run test:integration`, or start one with startPostgres() and set TEST_PG_ADMIN_URL.',
  );
}

/**
 * Create a fresh database for one test file.
 *
 * @param {object} [options]
 * @param {boolean} [options.migrated=true]  clone the migrated template. Pass false for an EMPTY
 *        database (e.g. to build a legacy schema by hand and test the upgrade path).
 * @returns {Promise<{ url: string, name: string, pool: import('pg').Pool, drop: () => Promise<void> }>}
 */
export async function createTestDatabase({ migrated = true } = {}) {
  const adminUrl = await resolveAdminUrl();
  const name = `it_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(migrated ? `CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}` : `CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const url = withDatabase(adminUrl, name);
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  pool.on('error', () => {});

  return {
    url,
    name,
    pool,
    drop: async () => {
      await pool.end().catch(() => {});
      const cleanup = new pg.Client({ connectionString: adminUrl });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

// ───────────────────────── the watcher program ─────────────────────────
//
//   node pg.js --watch-data-dir <dir>      started by startWatcher(); starts the next and exits
//   node pg.js --watching-data-dir <dir>   stays connected to the owner; when that ends, cleans up
//
// Two steps so that the watcher is nobody's child: a tool that kills the test
// run "and everything it started" finds the run, its workers and the server,
// but not the process that is there to clean up after exactly that.

/** Wait until the process that started the server is gone, then stop the server and remove the directory. */
async function watchDataDir(databaseDir) {
  await new Promise((resolve) => {
    // Nobody listening any more is an answer too.
    net.connect(ownerSocket(databaseDir)).once('close', resolve).once('error', resolve).resume();
  });
  if (!WINDOWS) fs.rmSync(ownerSocket(databaseDir), { force: true });
  if (!fs.existsSync(databaseDir)) return; // the normal case: the run cleaned up itself

  let pid = NaN;
  try {
    // First line of postmaster.pid is the server's process id.
    pid = Number(fs.readFileSync(path.join(databaseDir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
  } catch {
    // never started, or stopped cleanly
  }
  if (Number.isInteger(pid) && pid > 0) {
    const { pg_ctl: pgCtl } = await binaries();
    await exec(pgCtl, ['stop', '-D', databaseDir, '-m', 'immediate', '-w', '-t', '30'], 40_000);
    // If the postmaster was killed rather than stopped, its children may still be there.
    await forceDown(pid, databaseDir);
  }
  await removeDir(databaseDir);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF && (process.argv[2] === WATCH || process.argv[2] === WATCHING)) {
  const databaseDir = path.resolve(process.argv[3] || '');
  // Only ever a directory this file created.
  const ours = path.basename(databaseDir).startsWith(DATA_DIR_PREFIX) && path.dirname(databaseDir) === path.resolve(os.tmpdir());
  if (!ours) {
    process.exit(2);
  } else if (process.argv[2] === WATCH) {
    spawn(process.execPath, [SELF, WATCHING, databaseDir], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
    process.exit(0);
  } else {
    await watchDataDir(databaseDir).catch(() => {});
    process.exit(0);
  }
}
