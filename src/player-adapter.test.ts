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
  emit('start', { card: { title: 'Film 2' }, title: 'Film 2', voice_name: 'Team' })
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

it('sends only observed playlist entries and expires without destroy', () => {
  const { session, emit } = setup()
  const playlist = [1, 2, 3].map((episode) => ({ season: 1, episode, timeline: { hash: episode } }))
  emit('external', { card: { name: 'Series' }, timeline: { hash: 1 }, playlist })
  const tick = (percent: number) => emit('update', { data: { hash: 3, road: { percent } } })
  tick(40)
  tick(40)
  tick(91)
  tick(93)
  expect(session.markEpisode.mock.calls.map(([item]) => [item.episode, item.percent])).toEqual([
    [3, 40],
    [3, 91],
  ])
  expect(session.progress).not.toHaveBeenCalled()
  vi.advanceTimersByTime(6 * 3600000)
  emit('update', { data: { hash: 1, road: { percent: 96 } } })
  expect(session.progress).not.toHaveBeenCalled()
})

it('handles release names and skips unidentified series', () => {
  const { session, emit } = setup()
  const card = { original_name: 'Frieren', number_of_seasons: 1 }
  emit('start', { card, title: 'Frieren - 12 [1080p].mkv' })
  expect(buildPayload(session.play.mock.calls[0]![0]).episode?.number_abs).toBe(12)
  emit('start', { card, title: 'Unknown.mkv' })
  expect(session.play).toHaveBeenCalledTimes(1)
})

it('delivers the trailing position per external file and cancels pending ticks on reset', () => {
  const { session, emit, adapter } = setup()
  const playlist = [1, 2].map((episode) => ({ season: 1, episode, timeline: { hash: episode } }))
  emit('external', { card: { name: 'Series' }, timeline: { hash: 1 }, playlist })
  const tick = (hash: number, percent: number) =>
    emit('update', { data: { hash, road: { percent } } })
  tick(1, 42)
  tick(2, 5)
  tick(2, 54)
  tick(1, 55)
  vi.advanceTimersByTime(10000)
  expect(session.progress.mock.calls.map(([i]) => i.percent)).toEqual([42, 55])
  expect(session.markEpisode.mock.calls.map(([i]) => i.percent)).toEqual([5, 54])
  tick(2, 60)
  adapter.reset()
  vi.advanceTimersByTime(10000)
  expect(session.markEpisode).toHaveBeenCalledTimes(2)
})

it.each(['Apollo - 13 [1080p].mkv', 'District - 9.mkv'])(
  'keeps %s a movie in external playlists',
  (title) => {
    const { session, emit } = setup()
    const data = { title, timeline: { hash: 1 } }
    emit('external', { ...data, card: { title: 'Movie' }, playlist: [data] })
    expect(buildPayload(session.play.mock.calls[0]![0]).movie).toBeDefined()
  },
)

it.each([
  { original_name: 'Frieren' },
  { name: 'Frieren' },
  { media_type: 'tv', title: 'Frieren' },
  { type: 'series', title: 'Frieren' },
])('recognizes compact series cards %o', (card) => {
  const { session, emit } = setup()
  emit('start', { card, title: 'Frieren - 12 [1080p].mkv' })
  expect(buildPayload(session.play.mock.calls[0]![0]).episode?.number_abs).toBe(12)
  emit('start', { card, title: 'Unknown.mkv' })
  expect(session.play).toHaveBeenCalledTimes(1)
})
it.each([
  { name: 'Apollo', original_name: 'Apollo', media_type: 'movie' },
  { name: 'Apollo', original_name: 'Apollo', release_date: '1995-01-01' },
  { name: 'Apollo', release_date: '1995-01-01' },
])('keeps movie aliases out of episode inference %o', (card) => {
  const { session, emit } = setup()
  emit('start', { card, title: 'Apollo - 13.mkv' })
  emit('start', { card, title: 'Apollo.mkv' })
  expect(buildPayload(session.play.mock.calls[1]![0]).movie).toBeDefined()
  expect(buildPayload(session.play.mock.calls[0]![0]).movie).toBeDefined()
})
