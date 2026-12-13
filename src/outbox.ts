import type { ScrobbleClient, ScrobblePayload } from './types'

type Action = 'start' | 'pause' | 'stop'
interface Event {
  action: Action
  payload: ScrobblePayload
  expires: number
  attempts: number
}

// Only collapse queued heartbeats for the same title and episode. External
// playlists can interleave unrelated sessions on the same connection.
function sameItem(a: ScrobblePayload, b: ScrobblePayload) {
  const identity = ({ movie, show, episode }: ScrobblePayload) =>
    JSON.stringify([
      movie ? 'movie' : 'show',
      movie?.ids || show?.ids,
      movie?.title || show?.title,
      movie?.year || show?.year,
      episode?.season,
      episode?.number,
      episode?.number_abs,
    ])
  return identity(a) === identity(b)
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
    if (sending || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      return
    }
    clearTimeout(timer)
    timer = undefined
    sending = true
    const owner = generation
    while (pending.length) {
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
        if ((status >= 400 && status < 500) || event.attempts >= 3) {
          pending.shift()
          report(status ? 'Ошибка запроса ' + status : 'Не удалось отправить просмотр')
          continue
        }
        report('Ожидают отправки · ' + pending.length)
        timer = setTimeout(flush, event.attempts === 1 ? 1000 : 2000)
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
    pending.push({ attempts: 0, action, payload, expires: Date.now() + 6 * 3600000 })
    if (!timer) {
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
