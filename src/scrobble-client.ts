// Thin fetch wrapper. No retry here; resilience lives in session-controller
// (the heartbeat supersedes losses). Resolves on 2xx, rejects with
// { status, message } otherwise.

import { log } from './log'
import type { ScrobbleClient, ScrobblePayload, SettingsReader } from './types'

// Only exact validation messages are public. Do not log arbitrary server text.
const validationMessages = [
  'invalid request body',
  'movie or show+episode required',
  'movie: at least one id or title required',
  'show: at least one id or title required',
  'episode: at least one id, title, season+number, or absolute number required',
  'invalid limit, expected 1..100',
]

export function createScrobbleClient(
  settings: SettingsReader,
): ScrobbleClient & { progress(): Promise<unknown> } {
  async function request(method: string, path: string, body?: ScrobblePayload): Promise<unknown> {
    const token = settings.token
    if (!token) {
      return Promise.reject({ status: 0, message: 'no token' })
    }

    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw { status: 401, message: 'Invalid token format' }
    }
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token }
    const opts: RequestInit = { method, headers }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      opts.body = JSON.stringify(body)
    }

    // A stalled connection would otherwise block every later item in the FIFO.
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    if (controller) {
      opts.signal = controller.signal
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject({ status: 0, message: 'Request timeout' })
        controller?.abort()
      }, 5000)
    })
    const response = fetch(settings.baseUrl + path, opts).then(async (res) => {
      if (res.ok) {
        return res.json().catch(() => ({}))
      }
      // Only a short public error message, never raw request/response objects.
      if (res.status !== 401 && res.status !== 403) {
        try {
          const body = await res.json()
          const detail = body?.message || body?.error?.message || body?.error
          if (
            typeof detail === 'string' &&
            !detail.includes(token) &&
            (validationMessages.indexOf(detail) !== -1 ||
              /^(?:(?:bad|invalid|missing|required|unknown) (?:request|payload|progress|episode|movie|show|season|parameter|json)|internal server error|service unavailable|too many requests|not found|forbidden)$/i.test(
                detail,
              ))
          ) {
            log('HTTP', res.status, detail)
          }
        } catch {
          // HTML and empty errors only get an HTTP code.
        }
      }
      throw { status: res.status, message: 'HTTP ' + res.status }
    })
    try {
      return await Promise.race([response, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    progress() {
      return request('GET', '/progress?limit=12')
    },
    start(payload) {
      return request('POST', '/start', payload)
    },
    pause(payload) {
      return request('POST', '/pause', payload)
    },
    stop(payload) {
      return request('POST', '/stop', payload)
    },
    check() {
      return request('GET', '/check')
    },
  }
}
