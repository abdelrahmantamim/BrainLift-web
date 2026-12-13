import assert from 'node:assert/strict'
import test from 'node:test'
import axios, { AxiosError } from 'axios'
import type { AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from 'axios'
// The explicit extension is what lets Node run this file without a build step.
import { UNAVAILABLE_MESSAGE, classifyFailure, failureMessage, installAuthInterceptor } from './authInterceptor.ts'

type Reply = { status: number; data?: unknown } | 'network'

interface Harness {
  client: AxiosInstance
  /** Every request that reached the "server", in order. */
  seen: Array<{ url: string; authorization: string | undefined }>
  refreshCalls: string[]
  expired: number
  eject: () => void
}

function httpError(config: InternalAxiosRequestConfig, status: number, data?: unknown): AxiosError {
  const response = { status, statusText: String(status), data, headers: {}, config } as AxiosResponse
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, null, response)
}

function networkError(config?: InternalAxiosRequestConfig): AxiosError {
  return new AxiosError('Network Error', 'ERR_NETWORK', config)
}

function harness(options: {
  server: (request: { url: string; authorization: string | undefined }, index: number) => Reply
  refresh?: (token: string) => Promise<string>
  token?: string | null
}): Harness {
  let token: string | undefined = options.token === null ? undefined : options.token ?? 'old-token'
  const state: Harness = { client: axios.create(), seen: [], refreshCalls: [], expired: 0, eject: () => {} }

  state.client.defaults.adapter = async (config) => {
    const request = { url: config.url ?? '', authorization: config.headers.get('Authorization') as string | undefined }
    state.seen.push(request)
    const reply = options.server(request, state.seen.length - 1)
    if (reply === 'network') throw networkError(config)
    if (reply.status >= 400) throw httpError(config, reply.status, reply.data)
    return { status: reply.status, statusText: 'OK', data: reply.data, headers: {}, config }
  }

  state.eject = installAuthInterceptor(state.client, {
    getToken: () => token,
    refresh: async (current) => {
      state.refreshCalls.push(current)
      const fresh = await (options.refresh ? options.refresh(current) : Promise.resolve('new-token'))
      token = fresh
      return fresh
    },
    onExpired: () => {
      state.expired += 1
      token = undefined
    },
  })
  return state
}

const withToken = (value: string) => ({ headers: { Authorization: `Bearer ${value}` } })

test('classifyFailure separates "session invalid" from "server unreachable"', () => {
  const config = { headers: new axios.AxiosHeaders() } as InternalAxiosRequestConfig
  assert.equal(classifyFailure(httpError(config, 401)), 'unauthorized')
  assert.equal(classifyFailure(httpError(config, 403)), 'forbidden')
  assert.equal(classifyFailure(httpError(config, 503)), 'unavailable')
  assert.equal(classifyFailure(httpError(config, 500)), 'unavailable')
  assert.equal(classifyFailure(httpError(config, 429)), 'unavailable')
  assert.equal(classifyFailure(networkError(config)), 'unavailable')
  assert.equal(classifyFailure(httpError(config, 400)), 'other')
  assert.equal(classifyFailure(new Error('boom')), 'other')
})

test('failureMessage prefers the server envelope, then a message for the kind of failure', () => {
  const config = { headers: new axios.AxiosHeaders() } as InternalAxiosRequestConfig
  assert.equal(failureMessage(httpError(config, 401, { error: { message: 'Invalid credentials' } }), 'Login failed'), 'Invalid credentials')
  assert.equal(failureMessage(httpError(config, 400, { error: 'Bad input' }), 'Login failed'), 'Bad input')
  assert.equal(failureMessage(httpError(config, 503, { error: { message: 'Temporarily unavailable' } }), 'Login failed'), 'Temporarily unavailable')
  assert.equal(failureMessage(httpError(config, 502, '<html>'), 'Login failed'), UNAVAILABLE_MESSAGE)
  assert.equal(failureMessage(networkError(config), 'Login failed'), UNAVAILABLE_MESSAGE)
  assert.equal(failureMessage(httpError(config, 400, {}), 'Login failed'), 'Login failed')
  assert.equal(failureMessage(new Error('boom'), 'Login failed'), 'Login failed')
})

test('a 401 is refreshed once and the request replayed with the new token', async () => {
  const h = harness({ server: (request) => (request.authorization === 'Bearer new-token' ? { status: 200, data: { ok: true } } : { status: 401 }) })
  const response = await h.client.get('/admin/models', withToken('old-token'))
  assert.deepEqual(response.data, { ok: true })
  assert.deepEqual(h.refreshCalls, ['old-token'])
  assert.deepEqual(h.seen.map((r) => r.authorization), ['Bearer old-token', 'Bearer new-token'])
  assert.equal(h.expired, 0)
})

test('a replayed request that is refused again ends the session instead of looping', async () => {
  const h = harness({ server: () => ({ status: 401 }) })
  await assert.rejects(h.client.get('/admin/models', withToken('old-token')), (error) => classifyFailure(error) === 'unauthorized')
  assert.equal(h.seen.length, 2)
  assert.equal(h.refreshCalls.length, 1)
  assert.equal(h.expired, 1)
})

test('a refused refresh ends the session', async () => {
  const config = { headers: new axios.AxiosHeaders() } as InternalAxiosRequestConfig
  for (const refusal of [httpError(config, 401), httpError(config, 403), new Error('Refresh was refused')]) {
    const h = harness({ server: () => ({ status: 401 }), refresh: () => Promise.reject(refusal) })
    await assert.rejects(h.client.get('/admin/models', withToken('old-token')), (error) => classifyFailure(error) === 'unauthorized')
    assert.equal(h.seen.length, 1)
    assert.equal(h.expired, 1)
  }
})

test('a refresh that cannot reach the server keeps the session', async () => {
  const config = { headers: new axios.AxiosHeaders() } as InternalAxiosRequestConfig
  for (const outage of [httpError(config, 503), httpError(config, 429), networkError(config)]) {
    const h = harness({ server: () => ({ status: 401 }), refresh: () => Promise.reject(outage) })
    await assert.rejects(h.client.get('/admin/models', withToken('old-token')), (error) => classifyFailure(error) === 'unavailable')
    assert.equal(h.seen.length, 1)
    assert.equal(h.expired, 0)
  }
})

test('503s and network failures never touch the session', async () => {
  for (const reply of [{ status: 503 }, { status: 500 }, { status: 429 }, 'network'] as Reply[]) {
    const h = harness({ server: () => reply })
    await assert.rejects(h.client.get('/admin/auth/check', withToken('old-token')), (error) => classifyFailure(error) === 'unavailable')
    assert.equal(h.seen.length, 1)
    assert.equal(h.refreshCalls.length, 0)
    assert.equal(h.expired, 0)
  }
})

test('403 and other client errors are passed through untouched', async () => {
  for (const status of [400, 403, 404]) {
    const h = harness({ server: () => ({ status }) })
    await assert.rejects(h.client.get('/admin/models', withToken('old-token')))
    assert.equal(h.seen.length, 1)
    assert.equal(h.refreshCalls.length, 0)
    assert.equal(h.expired, 0)
  }
})

test('a 401 from the auth endpoints is never refreshed or replayed', async () => {
  for (const url of ['/admin/auth/login', 'https://api.example.test/api/admin/auth/refresh', '/admin/auth/logout?x=1']) {
    const h = harness({ server: () => ({ status: 401, data: { error: { message: 'Invalid credentials' } } }) })
    await assert.rejects(h.client.post(url, {}), (error) => failureMessage(error, '') === 'Invalid credentials')
    assert.equal(h.seen.length, 1)
    assert.equal(h.refreshCalls.length, 0)
    assert.equal(h.expired, 0)
  }
})

test('the session check does get one refresh attempt', async () => {
  const h = harness({ server: (request) => (request.authorization === 'Bearer new-token' ? { status: 200, data: { success: true } } : { status: 401 }) })
  const response = await h.client.get('/admin/auth/check', withToken('old-token'))
  assert.deepEqual(response.data, { success: true })
  assert.equal(h.refreshCalls.length, 1)
})

test('concurrent 401s share a single refresh', async () => {
  let release: (token: string) => void = () => {}
  const gate = new Promise<string>((resolve) => {
    release = resolve
  })
  const h = harness({
    server: (request) => (request.authorization === 'Bearer new-token' ? { status: 200, data: request.url } : { status: 401 }),
    refresh: () => gate,
  })
  const pending = Promise.all(['/a', '/b', '/c'].map((url) => h.client.get(url, withToken('old-token'))))
  await new Promise((resolve) => setTimeout(resolve, 10))
  release('new-token')
  const responses = await pending
  assert.deepEqual(responses.map((r) => r.data), ['/a', '/b', '/c'])
  assert.equal(h.refreshCalls.length, 1)
  assert.equal(h.seen.length, 6)
  assert.equal(h.expired, 0)
})

test('a later 401 starts a new refresh rather than reusing a finished one', async () => {
  let issued = 0
  const h = harness({
    server: (request) => (request.authorization === 'Bearer old-token' || request.authorization === 'Bearer stale' ? { status: 401 } : { status: 200 }),
    refresh: async () => `fresh-${++issued}`,
  })
  await h.client.get('/a', withToken('old-token'))
  await h.client.get('/b', withToken('stale'))
  assert.equal(h.refreshCalls.length, 2)
  assert.equal(h.seen.at(-1)?.authorization, 'Bearer fresh-2')
})

test('a 401 with no stored token ends the session without a refresh', async () => {
  const h = harness({ server: () => ({ status: 401 }), token: null })
  await assert.rejects(h.client.get('/admin/models'))
  assert.equal(h.refreshCalls.length, 0)
  assert.equal(h.expired, 1)
})

test('ejecting removes the interceptor', async () => {
  const h = harness({ server: () => ({ status: 401 }) })
  h.eject()
  await assert.rejects(h.client.get('/admin/models', withToken('old-token')))
  assert.equal(h.seen.length, 1)
  assert.equal(h.refreshCalls.length, 0)
  assert.equal(h.expired, 0)
})
