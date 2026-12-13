import { afterEach, expect, it, vi } from 'vitest'
import { createContinueRow } from './continue-row'
import { createScrobbleClient } from './scrobble-client'
import { settings } from './settings'
import { STORAGE } from './config'

function setup(items: unknown[]) {
  const values: Record<string, unknown> = {
    [STORAGE.token]: 'test',
    [STORAGE.continueRow]: true,
  }
  const get = vi.fn()
  vi.stubGlobal('Lampa', {
    Storage: { get: (key: string, fallback: unknown) => values[key] ?? fallback },
    Api: { sources: { tmdb: { get } } },
  })
  const progress = vi.fn(async () => ({ items }))
  const row = createContinueRow(settings, progress)
  const done = vi.fn()
  function load() {
    const loader = row.definition.call()
    if (typeof loader === 'function') {
      loader(done)
    }
  }
  return { values, get, progress, row, done, load }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('falls back to IMDb and reloads a stale line on remote focus', async () => {
  const { get, row, load, done } = setup([
    { movie: { ids: { tmdb: '7', imdb: 'tt007' } }, progress: 10 },
  ])
  get.mockImplementationOnce((_path, _params, _ok, fail) => fail())
  get.mockImplementationOnce((_path, _params, ok) =>
    ok({ movie_results: [{ id: 8, title: 'Film' }] }),
  )
  load()
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce())
  const line = done.mock.calls[0]![0]
  expect(line.results[0].id).toBe(8)
  const view = { html: { hidden: false, querySelector: () => null } }
  Lampa.Activity = { replace: vi.fn() }
  line.params.emit.onCreate.call(view)
  row.invalidate()
  expect(view.html.hidden).toBe(true)
  line.params.emit.onToggle.call(view)
  expect(Lampa.Activity.replace).toHaveBeenCalledOnce()
})

it('keeps API order and displays episode and percent without modifying the title', async () => {
  const { get, load, done } = setup([
    {
      show: { ids: { imdb: 'tt123' } },
      episode: { season: 0, number: 4 },
      progress: 42.5,
      source_app: 'browser',
    },
    { movie: { ids: { tmdb: '2' } }, progress: 21 },
  ])
  load()
  await Promise.resolve()
  expect(get.mock.calls.map((args) => args[0])).toEqual([
    'find/tt123?external_source=imdb_id',
    'movie/2',
  ])
  get.mock.calls[1]![2]({ id: 2, title: 'Movie' })
  get.mock.calls[0]![2]({ tv_results: [{ id: 1, name: 'Series', original_name: 'Series' }] })
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce())
  const cards = done.mock.calls[0]![0].results
  expect(cards.map((card: { title: string }) => card.title)).toEqual(['Series', 'Movie'])
  const age = { appendChild: vi.fn(), textContent: '', style: {} }
  const poster = { appendChild: vi.fn() }
  vi.stubGlobal('document', { createElement: () => ({ style: {}, appendChild: vi.fn() }) })
  const html = { querySelector: (selector: string) => (selector === '.card__view' ? poster : age) }
  cards[0].params.emit.onCreate.call({ html })
  expect(age.textContent).toBe('S0E4 · 42% · Браузер')
  expect(age.appendChild.mock.calls[0]![0].appendChild.mock.calls[0][0].style.width).toBe('42.5%')
  expect(poster.appendChild).not.toHaveBeenCalled()
})

it('does not request history without opt-in or token', () => {
  const { values, progress, load } = setup([])
  values[STORAGE.continueRow] = 'false'
  load()
  values[STORAGE.continueRow] = true
  values[STORAGE.token] = ''
  load()
  expect(progress).not.toHaveBeenCalled()
})

it('discards stale and unsupported items, without treating MyShows IDs as TMDB', async () => {
  const { get, row, load, done } = setup([
    { movie: { ids: { myshowsId: 123 } }, progress: 3 },
    { movie: { ids: { tmdb: 5 } }, progress: 5 },
  ])
  load()
  await Promise.resolve()
  expect(get).toHaveBeenCalledOnce()
  row.invalidate()
  get.mock.calls[0]![2]({ id: 5, title: 'Old profile' })
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(done.mock.calls[0]![0].results).toEqual([])
})

it('finishes once even when TMDB never calls back', async () => {
  vi.useFakeTimers()
  const { load, done, get } = setup([{ movie: { ids: { tmdb: 7 } }, progress: 5 }])
  load()
  await vi.advanceTimersByTimeAsync(5000)
  get.mock.calls[0]![2]({ id: 7, title: 'Late' })
  await vi.runAllTimersAsync()
  expect(done).toHaveBeenCalledOnce()
  expect(done.mock.calls[0]![0].results).toEqual([])
})

it('requests progress with the current profile bearer token', async () => {
  setup([])
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ items: [] }) }))
  vi.stubGlobal('fetch', fetch)
  await createScrobbleClient(settings).progress()
  expect(fetch).toHaveBeenCalledWith(
    'https://myshows.me/scrobble/progress?limit=12',
    expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer test' } }),
  )
})

it('keeps the first episode in API order across IDs and matches original movie titles independently', async () => {
  const { get, load, done } = setup([
    { show: { ids: { tmdb: '7' } }, progress: 10 },
    { show: { ids: { imdb: 'tt123' } }, progress: 20 },
    { movie: { title: 'Oppenheimer', year: 2023 }, progress: 30 },
  ])
  load()
  await Promise.resolve()
  get.mock.calls[1]![2]({ tv_results: [{ id: 7, name: 'Older' }] })
  get.mock.calls[0]![2]({ id: 7, name: 'Latest' })
  get.mock.calls[2]![2]({
    results: [
      { id: 7, title: 'Оппенгеймер', original_title: 'Oppenheimer', release_date: '2023-07-01' },
    ],
  })
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(done.mock.calls[0]![0].results.map((card: { title: string }) => card.title)).toEqual([
    'Latest',
    'Оппенгеймер',
  ])
})
