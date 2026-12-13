import { createContext, useCallback, useContext, useEffect, useState, ReactNode } from 'react'
import Router from 'next/router'
import axios from 'axios'
import {
  API_URL,
  AdminUser,
  bearer,
  clearAdminSession,
  getAdminToken,
  getStoredAdminUser,
  setUnauthorizedHandler,
  storeAdminToken,
  storeAdminUser,
} from '../lib/api'
import { UNAVAILABLE_MESSAGE, classifyFailure, failureMessage, installAuthInterceptor } from '../lib/authInterceptor'

interface AuthContextType {
  user: AdminUser | null
  loading: boolean
  /** Set when the session could not be verified because the server was unreachable. */
  connectionError: string | null
  login: (email: string, password: string) => Promise<void>
  logout: () => Promise<void>
  checkAuth: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

// Session calls that must never trigger the 401 interceptor (it would recurse) use their own client.
const authClient = axios.create({ baseURL: API_URL, timeout: 15000 })

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AdminUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [connectionError, setConnectionError] = useState<string | null>(null)

  const clearSession = useCallback(() => {
    clearAdminSession()
    delete axios.defaults.headers.common['Authorization']
    setUser(null)
    setConnectionError(null)
  }, [])

  const expireSession = useCallback(() => {
    clearSession()
    if (Router.pathname !== '/login') {
      Router.replace('/login')
    }
  }, [clearSession])

  const checkAuth = useCallback(async () => {
    const token = getAdminToken()
    if (!token) {
      setUser(null)
      setLoading(false)
      return
    }

    // Show the dashboard from the cached user straight away; the check below confirms it.
    const cached = getStoredAdminUser()
    if (cached) setUser(cached)
    axios.defaults.headers.common['Authorization'] = `Bearer ${token}`

    try {
      // Goes through the intercepted instance so an expired token gets one refresh attempt.
      const response = await axios.get(`${API_URL}/admin/auth/check`, { timeout: 15000 })
      if (!response.data?.success || !response.data.user) {
        expireSession()
        return
      }
      setUser(response.data.user)
      storeAdminUser(response.data.user)
      setConnectionError(null)
    } catch (error) {
      const kind = classifyFailure(error)
      if (kind === 'unauthorized' || kind === 'forbidden') {
        // 403 here means the account is no longer an admin.
        expireSession()
      } else {
        // The server being down says nothing about the session: keep it.
        setConnectionError(UNAVAILABLE_MESSAGE)
      }
    } finally {
      setLoading(false)
    }
  }, [expireSession])

  useEffect(() => {
    const eject = installAuthInterceptor(axios, {
      getToken: getAdminToken,
      refresh: async (token) => {
        const response = await authClient.post('/admin/auth/refresh', null, { headers: bearer(token) })
        const fresh: unknown = response.data?.token
        if (!response.data?.success || typeof fresh !== 'string' || !fresh) {
          throw new Error('Refresh was refused')
        }
        storeAdminToken(fresh)
        axios.defaults.headers.common['Authorization'] = `Bearer ${fresh}`
        if (response.data.user) {
          storeAdminUser(response.data.user)
          setUser(response.data.user)
        }
        return fresh
      },
      onExpired: expireSession,
    })
    setUnauthorizedHandler(expireSession)
    checkAuth()

    return () => {
      eject()
      setUnauthorizedHandler(null)
    }
  }, [checkAuth, expireSession])

  const login = useCallback(async (email: string, password: string) => {
    let data: { success?: boolean; token?: string; user?: AdminUser }
    try {
      const response = await authClient.post('/admin/auth/login', { email, password })
      data = response.data
    } catch (error) {
      throw new Error(failureMessage(error, 'Login failed'))
    }
    if (!data?.token || !data.user) {
      throw new Error('Login failed')
    }

    storeAdminToken(data.token)
    storeAdminUser(data.user)
    axios.defaults.headers.common['Authorization'] = `Bearer ${data.token}`
    setConnectionError(null)
    setUser(data.user)
  }, [])

  const logout = useCallback(async () => {
    const token = getAdminToken()
    if (token) {
      try {
        await authClient.post('/admin/auth/logout', null, { headers: bearer(token), timeout: 5000 })
      } catch {
        // Signing out must work offline too; the server session then simply expires.
      }
    }
    expireSession()
  }, [expireSession])

  return (
    <AuthContext.Provider value={{ user, loading, connectionError, login, logout, checkAuth }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
