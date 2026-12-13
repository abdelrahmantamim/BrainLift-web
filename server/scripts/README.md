# Server scripts

Command-line tools for the server. Run them from `server/`. The database tools
read `DATABASE_URL` from the environment or from `server/.env`; `--url <postgres url>`
overrides it.

## Database

| Command | What it does |
| --- | --- |
| `npm run db:migrate` | Applies the pending files in `db/migrations/` in order, each in its own transaction, and prints what it applied. Running it again applies nothing. `-- --status` only lists applied and pending files. |
| `npm run db:rehearse` | Applies the pending files inside one transaction, reports what they would do, and rolls back. Nothing is committed. `-- --json` prints the report as JSON. |
| `npm run admin:grant -- <email>` | Gives the user with that address the `admin` role and prints the resulting list of admins. The person must already have an account. |
| `npm run admin:revoke -- <email>` | Takes the `admin` role away and prints the resulting list of admins. |

Exit codes: `0` success (for the rehearsal: the upgrade would succeed), `1` failure
(a migration failed or would fail, with the file and the error printed; or no such
user), `2` the database could not be reached.

`db:rehearse` holds the same table locks as the real upgrade while it runs, so
rehearse against a restored copy or at a quiet time. The full upgrade procedure is in
`docs/DATABASE_AND_AUTH.md`.

`lib/cli.js` is the shared plumbing of these scripts (argument parsing, connecting,
exit codes).

## Cache

`node scripts/clear-user-cache.js` removes the cached API responses (`user:*`,
`api:*`, `quiz:*`, `files:*`, `chat:*`) from Redis. It needs the same Redis settings
as the server.

## Certificates

`node scripts/get-certificate-hash.js <domain>` prints the SHA-256 hash of a host's
TLS certificate, for certificate pinning in the mobile app.

## Chart samples

These call the configured AI provider (`OPENAI_API_KEY`) to exercise chart generation.

| Command | What it does |
| --- | --- |
| `node scripts/testAllCharts.js` | Generates a sample for each of the 15 chart types, validates the JSON and test-renders each chart. |
| `node scripts/generateChartSamples.js` | Generates the samples only; writes `chartSamples.json`. |
| `node scripts/validateChartSamples.js` | Validates `chartSamples.json`; writes `chartValidationResults.json`. |
| `node scripts/testSingleChart.js <type> ["prompt"]` | Tests one chart type, optionally with your own prompt. |

Chart types: `flow`, `bar`, `line`, `pie`, `mindmap`, `gantt`, `scatter`, `area`,
`radar`, `tree`, `network`, `heatmap`, `bubble`, `waterfall`, `sankey`.

If a chart fails:

- "No JSON code block found": the model did not wrap its answer in a `json` block;
  check the prompts in `prompts/chartPrompts.js`.
- "Cannot read properties of undefined": the generated data does not match the
  expected structure; check `shared/types/charts.ts`.
- Rendering fails: a field required for that chart type is missing; check
  `services/chartGenerationService.js`.
