import { defineConfig } from 'vitest/config';

// Integration tests run against a real PostgreSQL server (see test/helpers/pg.js).
// They live in test/integration and are named *.itest.js so the fast unit run
// (`npm test`) never picks them up.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['test/integration/**/*.itest.js'],
    globalSetup: ['./test/helpers/pgGlobalSetup.js'],
    pool: 'forks',
    // One worker per two logical CPUs. Every worker loads the whole server,
    // and every database connection is a server process of its own; with a
    // worker per CPU (the default) the machine is oversubscribed for most of
    // the run. Measured on 16 logical CPUs: the same wall time (about 60 s)
    // with 8 workers as with 15, for 40 % less time spent inside the tests.
    maxWorkers: '50%',
    testTimeout: 60_000,
    hookTimeout: 180_000,
    env: {
      // How long the application (db/index.js) and the command-line scripts
      // (scripts/lib/cli.js) wait for a new database connection. Their
      // defaults (5 s and 10 s) are for production. Here every connection is a
      // new server process on a machine that is running a dozen test files at
      // once, and starting one has been measured at up to 15 s (22 s seen from
      // the client); a default that gives up first turns into a 503 in
      // whatever test happened to need a connection at that moment. A server
      // that is really down still fails at once: the port refuses.
      // One setting for the whole suite — test files must not set their own.
      DATABASE_CONNECT_TIMEOUT_MS: '60000',
    },
  },
});
