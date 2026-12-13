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
  await queue.stop(payload(95))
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
