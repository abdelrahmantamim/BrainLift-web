# Deploying to Vercel

Two projects in this repository deploy to Vercel: the admin dashboard
(`admin-dashboard/`, Next.js) and the web app (`web/`, Vite). Both are static
front ends that talk to the BrainLift API (`server/`), which is hosted
separately and owns the PostgreSQL database. Neither front end connects to a
database or holds any secret.

## Admin dashboard

### How it works

- Every request goes from the browser straight to the API with
  `Authorization: Bearer <token>`. There are no Next.js API routes.
- An admin is a normal BrainLift user whose `role` is `admin`. Signing in
  (`POST /api/admin/auth/login`) returns a server session token, which the
  dashboard keeps in a `SameSite=Strict`, `Secure` cookie. Signing out deletes
  the session on the server.
- A `401` ends the session and returns to `/login`. A `503` or a network
  failure does not: the dashboard stays signed in and offers a retry.

### Environment variable

| Variable | Value | Notes |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | `https://<your-api-host>/api` | Read at **build** time; redeploy after changing it. Defaults to `http://localhost:3001/api`. |

This is the only variable the dashboard reads (see `admin-dashboard/.env.example`).

### Deploy

```bash
cd admin-dashboard
vercel                       # first run: create the project, root directory ./
vercel env add NEXT_PUBLIC_API_URL production
vercel --prod
```

With the Git integration instead, set the project's root directory to
`admin-dashboard` and add the variable under Settings → Environment Variables.

### Allow the dashboard on the API

Set `ADMIN_DASHBOARD_URL` on the server to the dashboard's origin
(for example `https://admin.example.com`, no trailing slash) and restart it,
otherwise the browser blocks the requests (CORS).

### Grant an admin account

The person signs up in the web app first (or already has an account). Then,
on a machine that can reach the database (`DATABASE_URL` set):

```bash
cd server
npm run admin:grant -- person@example.com
```

Verify:

```sql
SELECT email FROM "user" WHERE role = 'admin';
```

They sign in to the dashboard with their normal BrainLift email and password.
The role cannot be set through sign-up or profile updates.

### Check before deploying

```bash
cd admin-dashboard
npm install
npm run type-check && npm run lint && npm test && npm run build
```

`npm test` uses Node's built-in test runner and needs Node 22.18 or newer.

## Web app

```bash
cd web
vercel
vercel env add VITE_API_URL production    # https://<your-api-host>/api
vercel --prod
```

On the server, set `FRONTEND_URL` and `WEB_APP_URL` to the web app's origin.
Google and Apple sign-in need no web variables; see `web/.env.example`.

## Troubleshooting

| Symptom | Check |
|---|---|
| Requests blocked by CORS | `ADMIN_DASHBOARD_URL` / `FRONTEND_URL` on the server match the deployed origin exactly. |
| Dashboard calls `localhost:3001` in production | `NEXT_PUBLIC_API_URL` was not set when the build ran. Set it and redeploy. |
| Sign-in refused for an existing user | The account may not be an admin yet. Run the verification query above. |
| "Can't reach the server" banner | The API is down or unreachable. The session is kept; use Retry. |
