const { PHASE_PRODUCTION_BUILD } = require('next/constants')

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  eslint: {
    // `next lint` skips hooks/ unless told otherwise.
    dirs: ['pages', 'components', 'hooks', 'lib'],
  },
}

module.exports = (phase) => {
  // NEXT_PUBLIC_API_URL is inlined into the bundle at build time (see lib/api.ts).
  // Without it a production build talks to the local development default.
  // `next lint` loads this file with the build phase too, hence the argv check.
  const building = phase === PHASE_PRODUCTION_BUILD && process.argv.includes('build')
  if (building && !process.env.NEXT_PUBLIC_API_URL) {
    console.warn('[admin-dashboard] NEXT_PUBLIC_API_URL is not set; this build will call http://localhost:3001/api')
  }
  return nextConfig
}
