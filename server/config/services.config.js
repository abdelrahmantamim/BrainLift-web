import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { initializeDatabase, getDatabase } from './database.config.js';
import https from 'https';
import fetch from 'node-fetch';
import { AiUnavailableError, isAiConfigured, requireAiConfigured } from './aiAvailability.js';

export { AiUnavailableError, isAiConfigured, requireAiConfigured };

let openai;
let genAI;

// Create a custom HTTPS agent with keep-alive and connection pooling
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 3000,
  maxSockets: 50, // Increase concurrent connections
  maxFreeSockets: 10,
  timeout: 60000,
  scheduling: 'lifo' // Last-in-first-out scheduling
});

/**
 * Stand-in for a provider client when its API key is missing. The server must
 * start without AI keys (everything that is not AI keeps working); any actual
 * call through the stand-in rejects with AiUnavailableError (HTTP 503).
 */
function unconfiguredClient(provider) {
  const handler = {
    get(_target, property) {
      if (property === 'then') return undefined; // never look like a promise
      if (property === 'isConfigured') return false;
      return stub;
    },
    apply() {
      return Promise.reject(new AiUnavailableError(provider));
    },
  };
  const stub = new Proxy(function unconfigured() {}, handler);
  return stub;
}

export function initializeServices() {
  if (process.env.OPENAI_API_KEY) {
    // Initialize OpenAI with optimized settings
    openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      timeout: 30000, // 30 second timeout
      maxRetries: 1, // Reduce retries for faster failures
      httpAgent: httpsAgent,
      dangerouslyAllowBrowser: false,
      defaultHeaders: {
        'Connection': 'keep-alive',
        'Accept-Encoding': 'gzip, deflate, br' // Enable compression
      },
      // Use custom fetch with connection reuse
      fetch: fetch
    });

    // Pre-warm the connection by making a minimal request
    console.log('[OpenAI] Pre-warming connection...');
    openai.models.list({ limit: 1 }).catch(err => {
      console.log('[OpenAI] Pre-warm failed (non-critical):', err.message);
    });
  } else {
    console.warn('[OpenAI] OPENAI_API_KEY is not set; OpenAI-backed features will answer 503');
    openai = unconfiguredClient('openai');
  }

  // The database pool is created lazily; this only logs whether it answers.
  initializeDatabase();

  // Initialize Google Generative AI
  genAI = process.env.GOOGLE_API_KEY ? new GoogleGenerativeAI(process.env.GOOGLE_API_KEY) : null;
}

export function getOpenAI() {
  if (!openai) openai = unconfiguredClient('openai');
  return openai;
}

export function getDb() {
  return getDatabase();
}

export function getGenAI() {
  return genAI;
}
