/** Where the web app and this API live, for redirects and emailed links. */

// Some tools export BASE_URL=/ (a path, not an address); only absolute
// http(s) origins are usable here.
const origin = (...values) => {
  const found = values.find((value) => typeof value === 'string' && /^https?:\/\/[^/]/i.test(value.trim()));
  return found ? found.trim().replace(/\/+$/, '') : null;
};

/** The first configured API origin (API_PUBLIC_URL, then the older BASE_URL / SERVER_URL), or null. */
export function configuredApiUrl() {
  return origin(process.env.API_PUBLIC_URL, process.env.BASE_URL, process.env.SERVER_URL);
}

/**
 * Origin of the web app (WEB_APP_URL). Sign-in returns there and password
 * reset links point there.
 */
export function getWebAppUrl() {
  const configured = origin(process.env.WEB_APP_URL, process.env.FRONTEND_URL);
  if (configured) return configured;
  return process.env.NODE_ENV === 'production' ? 'https://getbrainlift.app' : 'http://localhost:5173';
}

/**
 * Public origin of this API, used to build the OAuth redirect URI. It must be
 * exactly what is registered with Google/Apple, so set API_PUBLIC_URL in
 * production; without it the address the request arrived on is used.
 */
export function getPublicApiUrl(req, { fromRequest = false } = {}) {
  const configured = configuredApiUrl();
  if (configured && !fromRequest) return configured;
  return `${req.protocol}://${req.headers.host}`;
}
