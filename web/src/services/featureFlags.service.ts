import { API_BASE_URL, FEATURE_FLAGS_KEY } from '@/config/constants';

interface FeatureFlag {
  id: string
  name: string
  description: string
  enabled: boolean
}

interface FeatureFlagsResponse {
  flags: FeatureFlag[]
}

interface FeatureFlagsCache {
  flags: Record<string, boolean>
  timestamp: number
}

const FETCH_TIMEOUT_MS = 5000

/**
 * App-wide switches from the server. The last answer is kept in localStorage,
 * so a start with no connection uses the values the server last gave instead
 * of blocking — and a failed request can never by itself lock anyone out.
 */
class FeatureFlagsService {
  private cache: FeatureFlagsCache | null = null
  private inFlight: Promise<Record<string, boolean>> | null = null
  private readonly CACHE_TTL = 5 * 60 * 1000 // 5 minutes

  /** A successful answer from the server, or null when there was none. */
  private async fetchFlags(): Promise<Record<string, boolean> | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(`${API_BASE_URL}/feature-flags`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        // No auth needed for public feature flags endpoint
      })

      if (!response.ok) {
        return null
      }

      const data: FeatureFlagsResponse = await response.json()
      const flagsMap: Record<string, boolean> = {}

      if (data.flags && Array.isArray(data.flags)) {
        data.flags.forEach(flag => {
          flagsMap[flag.id] = flag.enabled
        })
      }

      return flagsMap
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private getDefaultFlags(): Record<string, boolean> {
    // Default to enabled for all flags to maintain functionality if API fails
    return {
      'web-login-enabled': true
    }
  }

  private readStored(): FeatureFlagsCache | null {
    try {
      const raw = localStorage.getItem(FEATURE_FLAGS_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as FeatureFlagsCache | null
      if (!parsed || typeof parsed.flags !== 'object' || parsed.flags === null) return null
      return { flags: parsed.flags, timestamp: Number(parsed.timestamp) || 0 }
    } catch {
      return null
    }
  }

  private remember(flags: Record<string, boolean>): void {
    this.cache = { flags, timestamp: Date.now() }
    try {
      localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify(this.cache))
    } catch {
      /* noop */
    }
  }

  private isCacheValid(): boolean {
    if (!this.cache) return false
    return Date.now() - this.cache.timestamp < this.CACHE_TTL
  }

  /**
   * The last flags the server returned (this session or an earlier one),
   * whatever their age. Null when the server has never answered on this browser.
   */
  getCachedFlags(): Record<string, boolean> | null {
    if (!this.cache) {
      this.cache = this.readStored()
    }
    return this.cache ? this.cache.flags : null
  }

  private async getFlags(): Promise<Record<string, boolean>> {
    const lastKnown = this.getCachedFlags()
    if (lastKnown && this.isCacheValid()) {
      return lastKnown
    }

    if (!this.inFlight) {
      this.inFlight = this.fetchFlags()
        .then((fresh) => {
          if (fresh) {
            this.remember(fresh)
            return fresh
          }
          // Offline or server trouble: keep what the server last said.
          return this.getCachedFlags() ?? this.getDefaultFlags()
        })
        .finally(() => {
          this.inFlight = null
        })
    }

    return this.inFlight
  }

  async isWebLoginEnabled(): Promise<boolean> {
    const flags = await this.getFlags()
    return flags['web-login-enabled'] ?? true // Default to true if not found
  }

  async getFlag(flagId: string): Promise<boolean> {
    const flags = await this.getFlags()
    return flags[flagId] ?? false
  }

  // Method to clear cache and force refresh
  clearCache(): void {
    this.cache = null
    try {
      localStorage.removeItem(FEATURE_FLAGS_KEY)
    } catch {
      /* noop */
    }
  }

  // Method to get all flags
  async getAllFlags(): Promise<Record<string, boolean>> {
    return this.getFlags()
  }
}

export const featureFlagsService = new FeatureFlagsService()
