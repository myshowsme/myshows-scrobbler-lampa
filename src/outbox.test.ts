import { createScrobbleClient } from './scrobble-client'
import { VERSION } from './config'
import { afterEach, expect, it, vi } from 'vitest'
import { createOutbox } from './outbox'
import { createSessionController } from './session-controller'
import type { ScrobblePayload } from './types'

function setup() {
  vi.useFakeTimers()
  const send = vi.fn(async (_payload: ScrobblePayload): Promise<unknown> => ({}))
  const report = vi.fn()
  const queue = createOutbox(
    { start: send, pause: send, stop: send, check: async () => ({}) },
    report,
  )
  const setStatus = vi.fn()
  const session = createSessionController({
    client: queue,
    settings: { enabled: true, token: 'a', threshold: 80, notify: false, baseUrl: '', setStatus },
    now: Date.now,
    showNoty: vi.fn(),
    log: vi.fn(),
  })
  return { queue, send, report, setStatus, session }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const payload = (progress: number, title = 'X') => ({
  source_app: 'lampa',
  app_version: VERSION,
  movie: { title, ids: {} },
  progress,
})

it('retries in order, coalesces only matching pauses and keeps the furthest position', async () => {
  const { queue, send, setStatus } = setup()
  send.mockRejectedValueOnce({ status: 503 })
  await queue.start(payload(0))
  await queue.pause(payload(35))
  await queue.pause(payload(15))
  await queue.pause(payload(36, 'Y'))
  await queue.stop(payload(90, 'Y'))
  expect(setStatus).toHaveBeenLastCalledWith('error')
  await vi.advanceTimersByTimeAsync(5000)
  expect(send.mock.calls.map(([p]: [ScrobblePayload]) => p.progress)).toEqual([0, 0, 35, 90])
  expect(setStatus).toHaveBeenLastCalledWith('ok')
})

it('does not acknowledge queued requests or retry a bad token', async () => {
  const { session, send, setStatus } = setup()
  send.mockRejectedValueOnce({ status: 401 })
  session.play({ percent: 0 })
  session.progress({ percent: 90 })
  await vi.advanceTimersByTimeAsync(60000)
  expect(setStatus.mock.calls).toEqual([['invalid']])
  expect(send).toHaveBeenCalledTimes(1)
})

it('a profile reset cancels playlist continuations and ignores old HTTP results', async () => {
  const { session, queue, send, setStatus } = setup()
  let release!: () => void
  send.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  session.markEpisode({ percent: 100, season: 1, episode: 2 })
  session.abort()
  queue.reset()
  release()
  await vi.advanceTimersByTimeAsync(10000)
  expect(send).toHaveBeenCalledTimes(1)
  expect(setStatus).not.toHaveBeenCalled()
})

it('skips malformed requests and sends the next item without waiting', async () => {
  const { queue, send, report } = setup()
  send
    .mockRejectedValueOnce({ status: 400 })
    .mockResolvedValueOnce({ action: 'scrobble', match: 'exact', objectId: 21 })
  await queue.start(payload(0))
  await queue.stop(payload(93))
  await vi.advanceTimersByTimeAsync(60000)
  expect(send).toHaveBeenCalledTimes(2)
  expect(report).toHaveBeenLastCalledWith('X · 93% · досмотрено · точное совпадение #21')
})

it.each([
  [429, 1],
  [408, 1],
  [500, 3],
  [0, 3],
])('bounds retries for status %s', async (status, attempts) => {
  const { send, queue } = setup()
  send.mockRejectedValue({ status })
  await queue.pause(payload(35))
  await vi.runAllTimersAsync()
  expect(send).toHaveBeenCalledTimes(attempts)
})

it('preserves queued stops when starts overflow', async () => {
  const { send, queue } = setup()
  send.mockRejectedValueOnce({ status: 503 })
  await queue.start(payload(0))
  await queue.stop(payload(90))
  for (let i = 0; i < 100; i++) {
    await queue.start(payload(1, String(i)))
  }
  await vi.runAllTimersAsync()
  expect(send.mock.calls.some(([p]) => p.progress === 90)).toBe(true)
})

it('delivers stop after three failures without blocking another movie or reordering the same one', async () => {
  const { send, queue } = setup()
  let stops = 0
  send.mockImplementation(async (p) => {
    if (p.progress === 95 && ++stops <= 3) {
      throw { status: 503 }
    }
    return {}
  })
  await queue.stop(payload(95))
  await queue.start(payload(0))
  await queue.start(payload(2, 'Y'))
  await vi.advanceTimersByTimeAsync(6999)
  expect(send.mock.calls.map(([p]) => p.progress)).toEqual([95, 2, 95, 95])
  await vi.advanceTimersByTimeAsync(1)
  expect(send.mock.calls.map(([p]) => p.progress)).toEqual([95, 2, 95, 95, 95, 0])
})
it('expires unreachable stops after six hours and does not retry bad requests', async () => {
  const { send, queue } = setup()
  send.mockRejectedValueOnce({ status: 400 }).mockRejectedValue({ status: 0 })
  await queue.stop(payload(80))
  await queue.stop(payload(85))
  await vi.advanceTimersByTimeAsync(6 * 3600000)
  expect(send.mock.calls.filter(([p]) => p.progress === 80)).toHaveLength(1)
  expect(send.mock.calls.length).toBeGreaterThan(70)
  expect(vi.getTimerCount()).toBe(0)
})

it('logs short server diagnostics without echoing credentials', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const client = createScrobbleClient({
    enabled: true,
    token: 'secret123',
    threshold: 80,
    notify: false,
    baseUrl: '',
    setStatus: vi.fn(),
  })
  const allowed = [
    'bad episode',
    'invalid request body',
    'movie or show+episode required',
    'movie: at least one id or title required',
    'show: at least one id or title required',
    'episode: at least one id, title, season+number, or absolute number required',
    'invalid limit, expected 1..100',
  ]
  for (const message of [
    ...allowed,
    'invalid request body: secret123',
    'invalid request body: private',
    'bad secret123',
    'Bearer abc',
    'Name: Example Person',
  ]) {
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 400,
      json: async () => ({ message }),
    }))
    await expect(client.check()).rejects.toMatchObject({ status: 400 })
  }
  expect(output.mock.calls).toEqual(allowed.map((message) => ['[MyShows]', 'HTTP', 400, message]))
})

it('orders retries by shared id across localized titles', async () => {
  const { queue, send } = setup()
  send.mockRejectedValueOnce({ status: 503 })
  await queue.stop({ ...payload(95), movie: { title: 'Dune', ids: { tmdb: '7' } } })
  await queue.start({ ...payload(0), movie: { title: 'Дюна', ids: { tmdb: '7', imdb: 'tt123' } } })
  await vi.advanceTimersByTimeAsync(1000)
  expect(send.mock.calls.map(([p]) => p.progress)).toEqual([95, 95, 0])
})
it('waits for online when connectivity drops during a request', async () => {
  const { queue, send } = setup()
  const network = { onLine: true }
  vi.stubGlobal('navigator', network)
  send.mockImplementationOnce(async () => {
    network.onLine = false
    throw { status: 0 }
  })
  await queue.stop(payload(90))
  await queue.start(payload(0, 'Other'))
  await vi.advanceTimersByTimeAsync(2000)
  expect(send).toHaveBeenCalledTimes(1)
  network.onLine = true
  await queue.flush()
  expect(send.mock.calls.map(([p]) => p.progress)).toEqual([90, 90, 0])
})
