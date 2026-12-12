import { afterEach, expect, it, vi } from 'vitest'
import { createPlayerAdapter } from './player-adapter'
import { buildPayload } from './payload-builder'
import { readEpisode } from './player-parse'

function setup() {
  vi.useFakeTimers()
  const handlers: Record<string, (data?: unknown) => void> = {}
  const listener = {
    follow(name: string, handler: (data?: unknown) => void) {
      handlers[name] = handler
    },
  }
  vi.stubGlobal('Lampa', {
    Player: { listener },
    PlayerVideo: { listener, video: () => null },
    Timeline: { listener },
    Activity: {},
    Storage: { set: vi.fn(), get: () => 80 },
  })
  const session = {
    play: vi.fn(),
    progress: vi.fn(),
    finish: vi.fn(),
    abort: vi.fn(),
    markEpisode: vi.fn(),
  }
  const adapter = createPlayerAdapter(session)
  adapter.init()
  return { session, emit: (name: string, data?: unknown) => handlers[name]!(data), adapter }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('recognizes the external launch by hash and limits late updates to the matching file', () => {
  const { session, emit } = setup()
  emit('external', {
    card: { title: 'Anime' },
    timeline: { hash: 0 },
    playlist: [{ number_abs: 25, timeline: { hash: '0' } }],
  })
  expect(session.play).toHaveBeenCalledWith(
    expect.objectContaining({ episode: 25, season: undefined }),
  )
  emit('destroy')
  const road = { percent: 89 }
  emit('update', { data: { road } })
  emit('update', { data: { road, hash: 'other' } })
  expect(session.progress).not.toHaveBeenCalled()
  emit('update', { data: { road, hash: '0' } })
  vi.advanceTimersByTime(60000)
  expect(session.finish).toHaveBeenCalledWith(expect.objectContaining({ episode: 25, percent: 89 }))
  emit('update', { data: { road, hash: '0' } })
  expect(session.progress).toHaveBeenCalledTimes(1)
})

it('forgets pending events on profile reset and scopes track metadata to one playback', () => {
  const { session, emit, adapter } = setup()
  emit('start', { card: { title: 'Film 2' }, title: 'Film 2', dub_team: 'Team' })
  emit('tracks', { tracks: [{ selected: true, language: 'rus', channels: '5.1' }] })
  emit('timeupdate', { current: 60, duration: 600 })
  expect(buildPayload(session.progress.mock.calls[0]![0])).toMatchObject({
    dub_team: 'Team',
    movie: { metadata: { audio_channels: '5.1', audio_language: 'ru' } },
  })
  emit('external', { card: { title: 'B' }, timeline: { hash: 1 } })
  expect(buildPayload(session.play.mock.calls[1]![0]).movie?.metadata).toBeUndefined()
  emit('destroy')
  adapter.reset()
  emit('update', { data: { hash: 1, road: { percent: 90 } } })
  vi.advanceTimersByTime(60000)
  expect(session.finish).not.toHaveBeenCalled()
  expect(session.progress).toHaveBeenCalledTimes(1)
})

it('keeps explicit absolute numbers and distinguishes season zero from S00E00', () => {
  expect(readEpisode({ number_abs: 45, title: 'S1E2' }).episode).toBe(45)
  expect(readEpisode({ title: 'S00E03 - Special' })).toMatchObject({ season: 0, episode: 3 })
  expect(readEpisode({ title: 'Dune 2', season: 0, episode: 0 }).episode).toBeUndefined()
})
