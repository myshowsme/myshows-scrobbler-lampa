// Thin fetch wrapper. No retry here; resilience lives in session-controller
// (the heartbeat supersedes losses). Resolves on 2xx, rejects with
// { status, message } otherwise.

import type { ScrobbleClient, ScrobblePayload, SettingsReader } from './types'

export function createScrobbleClient(
  settings: SettingsReader,
): ScrobbleClient & { progress(): Promise<unknown> } {
  async function request(method: string, path: string, body?: ScrobblePayload): Promise<unknown> {
    const token = settings.token
    if (!token) {
      return Promise.reject({ status: 0, message: 'no token' })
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
    const timer = controller ? setTimeout(() => controller.abort(), 20000) : undefined
    try {
      const res = await fetch(settings.baseUrl + path, opts)
      if (res.ok) {
        return await res.json().catch(function () {
          return {}
        })
      }
      const text = await res.text().catch(() => '')
      throw { status: res.status, message: text || 'HTTP ' + res.status }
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
