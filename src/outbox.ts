import type { ScrobbleClient, ScrobblePayload } from './types'

type Action = 'start' | 'pause' | 'stop'
interface Event {
  action: Action
  payload: ScrobblePayload
  expires: number
  retryAt: number
  attempts: number
}

// Only collapse queued heartbeats for the same title and episode. External
// playlists can interleave unrelated sessions on the same connection.
function sameItem(a: ScrobblePayload, b: ScrobblePayload) {
  if (
    !!a.movie !== !!b.movie ||
    a.episode?.season !== b.episode?.season ||
    a.episode?.number !== b.episode?.number ||
    a.episode?.number_abs !== b.episode?.number_abs
  ) {
    return false
  }
  const left = a.movie || a.show
  const right = b.movie || b.show
  if (!left || !right) {
    return false
  }
  for (const key of ['tmdb', 'imdb', 'tvdb', 'kinopoisk'] as const) {
    const x = left.ids[key]
    const y = right.ids[key]
    if (x && y) {
      return x === y
    }
  }
  return !!left.title && left.title === right.title && left.year === right.year
}

export function createOutbox(client: ScrobbleClient, report: (text: string) => void) {
  const pending: Event[] = []
  let generation = 0
  let sending = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let delivered = () => {}
  let failed = (_error: unknown) => {}

  function onDelivery(success: () => void, failure: (error: unknown) => void) {
    delivered = success
    failed = failure
  }

  function reset() {
    generation++
    pending.length = 0
    clearTimeout(timer)
    timer = undefined
    sending = false
    report('')
  }

  async function flush() {
    if (sending) {
      return
    }
    clearTimeout(timer)
    timer = undefined
    sending = true
    const owner = generation
    while (pending.length) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        break
      }
      const now = Date.now()
      // A delayed stop holds back only later events for the same title/episode.
      const blocked: Event[] = []
      let wake = Infinity
      const index = pending.findIndex((candidate) => {
        if (candidate.expires <= now) {
          return true
        }
        if (candidate.retryAt > now) {
          blocked.push(candidate)
          wake = Math.min(wake, candidate.retryAt, candidate.expires)
          return false
        }
        return !blocked.some((entry) => sameItem(entry.payload, candidate.payload))
      })
      if (index < 0) {
        timer = setTimeout(flush, wake - now)
        break
      }
      // Keep the in-flight request at index zero for eviction and coalescing.
      if (index > 0) {
        pending.unshift(pending.splice(index, 1)[0]!)
      }
      const event = pending[0]!
      if (event.expires <= Date.now()) {
        pending.shift()
        continue
      }
      let result: Record<string, unknown> | null
      try {
        event.attempts++
        result = (await client[event.action](event.payload)) as Record<string, unknown> | null
      } catch (error) {
        if (owner !== generation) {
          return
        }
        const status = (error as { status?: number })?.status || 0
        failed(error)
        if (status === 401 || status === 403) {
          reset()
          report('Проверьте токен')
          return
        }
        if ((status >= 400 && status < 500) || (event.action !== 'stop' && event.attempts >= 3)) {
          pending.shift()
          report(status ? 'Ошибка запроса ' + status : 'Не удалось отправить просмотр')
          continue
        }
        report('Ожидают отправки · ' + pending.length)
        const delay = Math.min(300000, 1000 * 2 ** Math.min(9, event.attempts - 1))
        if (event.action === 'stop') {
          event.retryAt = Date.now() + delay
          continue
        }
        timer = setTimeout(flush, delay)
        break
      }
      if (owner !== generation) {
        return
      }
      pending.shift()
      delivered()
      const { movie, show, episode, progress } = event.payload
      const episodeLabel = episode
        ? ' · ' +
          (episode.number_abs
            ? '№' + episode.number_abs
            : 'S' + episode.season + 'E' + episode.number)
        : ''
      const match = result?.match
      const label =
        match === 'exact'
          ? 'точное совпадение'
          : match === 'fuzzy'
            ? 'примерное совпадение'
            : match === 'ambiguous'
              ? 'нужен выбор'
              : 'без совпадения'
      report(
        (movie?.title || show?.title || 'Просмотр') +
          episodeLabel +
          ' · ' +
          Math.round(progress) +
          '% · ' +
          (result?.action === 'scrobble' ? 'досмотрено' : 'отправлено') +
          (match ? ' · ' + label : '') +
          (typeof result?.objectId === 'number' ? ' #' + result.objectId : ''),
      )
    }
    sending = false
  }

  function enqueue(action: Action, payload: ScrobblePayload) {
    const last = pending[pending.length - 1]
    if (
      last?.action === 'pause' &&
      (!sending || pending.length > 1) &&
      action !== 'start' &&
      sameItem(last.payload, payload)
    ) {
      if (action === 'pause' && last.payload.progress > payload.progress) {
        return Promise.resolve()
      }
      pending.pop()
    }
    if (pending.length >= 100) {
      let expendable = pending.findIndex((event, index) => index > 0 && event.action === 'pause')
      if (expendable === -1 && action === 'pause') {
        return Promise.resolve()
      }
      if (expendable === -1) {
        expendable = pending.findIndex((event, index) => index > 0 && event.action === 'start')
      }
      if (expendable === -1 && action !== 'stop') {
        return Promise.resolve()
      }
      pending.splice(expendable === -1 ? 1 : expendable, 1)
    }
    pending.push({ retryAt: 0, attempts: 0, action, payload, expires: Date.now() + 6 * 3600000 })
    if (!timer || pending[0]?.retryAt) {
      void flush()
    }
    return Promise.resolve()
  }

  return {
    reset,
    flush,
    onDelivery,
    start: (payload: ScrobblePayload) => enqueue('start', payload),
    pause: (payload: ScrobblePayload) => enqueue('pause', payload),
    stop: (payload: ScrobblePayload) => enqueue('stop', payload),
    check: client.check,
  }
}
