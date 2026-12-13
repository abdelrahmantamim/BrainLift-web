/**
 * vitest globalSetup for the integration suite: one PostgreSQL server for the
 * whole run, with a migrated template database that each test file clones.
 *
 * The teardown stops the server and removes its data directory, and fails the
 * run loudly if either cannot be done. A run that never reaches its teardown
 * (interrupted, killed, crashed) is cleaned up by the server's watcher process
 * instead — see pg.js.
 */
import { prepareTemplate, startPostgres } from './pg.js';

export default async function setup(project) {
  const server = await startPostgres();
  try {
    await prepareTemplate(server.adminUrl);
  } catch (error) {
    await server.stop().catch(() => {});
    throw error;
  }
  project.provide('pgAdminUrl', server.adminUrl);

  return async () => {
    await server.stop();
  };
}
