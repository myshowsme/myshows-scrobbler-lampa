import { STORAGE } from './config'
import { WORDMARK } from './logo'
import { profileId } from './profiles'
import type { SettingsReader } from './types'

interface Title {
  ids?: { tmdb?: string; imdb?: string; tvdb?: string }
  title?: string
  year?: number
}
interface ProgressItem {
  source_app?: string
  progress: number
  movie?: Title
  show?: Title
  episode?: { season?: number; number?: number; number_abs?: number }
}
interface Card {
  id: number
  title?: string
  name?: string
  original_name?: string
  release_date?: string
  first_air_date?: string
}
type View = { html: HTMLElement }
type Done = (line: { title: string; results: Card[]; params?: object }) => void
export interface ContinueRow {
  name: string
  title: string
  index: number
  screen: string
  call(): ((done: Done) => void) | []
}

const title = 'Продолжить просмотр · MyShows'

async function lookup(item: ProgressItem, valid: () => boolean): Promise<Card | undefined> {
  const media = item.movie || item.show
  const ids = media?.ids
  const kind = item.movie ? 'movie' : 'tv'
  const tmdb = Lampa.Api?.sources?.tmdb
  if (
    !tmdb ||
    !media ||
    typeof item.progress !== 'number' ||
    !(item.progress >= 0 && item.progress < 80)
  ) {
    return
  }
  const paths: string[] = []
  if (ids?.tmdb && /^[1-9]\d*$/.test(ids.tmdb)) {
    paths.push(kind + '/' + ids.tmdb)
  }
  if (ids?.imdb && /^tt\d+$/.test(ids.imdb)) {
    paths.push('find/' + ids.imdb + '?external_source=imdb_id')
  }
  if (item.show && ids?.tvdb && /^\d+$/.test(ids.tvdb)) {
    paths.push('find/' + ids.tvdb + '?external_source=tvdb_id')
  }
  if (!paths.length && media.title && media.year && /^\d{4}$/.test(String(media.year))) {
    paths.push(
      'search/' +
        kind +
        '?query=' +
        encodeURIComponent(media.title) +
        (item.movie ? '&year=' : '&first_air_date_year=') +
        media.year,
    )
  }

  for (const path of paths) {
    if (!valid()) {
      return
    }
    const result = await new Promise<Card | undefined>((resolve) => {
      tmdb.get(
        path,
        {},
        (data) => {
          let candidates: Card[] = []
          if (path.indexOf('search/') === 0) {
            candidates = Array.isArray(data?.results)
              ? data.results.filter(
                  (card: Card) =>
                    String(card?.name || card?.title).toLowerCase() ===
                      String(media.title).toLowerCase() &&
                    String(card?.first_air_date || card?.release_date).slice(0, 4) ===
                      String(media.year),
                )
              : []
          } else if (path.indexOf('find/') === 0) {
            candidates = data?.[kind + '_results'] || []
          } else {
            candidates = [data]
          }
          const card = candidates.length === 1 ? candidates[0] : undefined
          resolve(card?.id && typeof (card.name || card.title) === 'string' ? card : undefined)
        },
        () => resolve(undefined),
      )
    })
    if (result) {
      return result
    }
  }
}

function sourceName(value?: string) {
  if (typeof value !== 'string') {
    return ''
  }
  const name = value.trim().toLowerCase()
  switch (name) {
    case 'browser':
    case 'extension':
    case 'browser-extension':
      return 'Браузер'
    case 'mpv':
      return 'mpv'
    default:
      return name.charAt(0).toUpperCase() + name.slice(1, 24)
  }
}

function decorate(card: Card, item: ProgressItem) {
  const episode = item.episode
  const number = episode?.number_abs
    ? '№' + episode.number_abs
    : episode?.season != null && episode.number != null
      ? 'S' + episode.season + 'E' + episode.number
      : ''
  const label = [Math.floor(item.progress) + '%', sourceName(item.source_app)]
    .filter(Boolean)
    .join(' · ')
  return {
    ...card,
    source: 'tmdb',
    title: card.title || card.name,
    params: {
      emit: {
        onCreate(this: View) {
          const poster = this.html.querySelector('.card__view')
          if (poster) {
            const track = document.createElement('div')
            track.style.cssText =
              'position:absolute;z-index:5;left:6%;right:6%;bottom:.75em;height:.32em;border-radius:1em;background:#ffffff65;box-shadow:0 0 .4em #000;pointer-events:none'
            const fill = document.createElement('div')
            fill.style.cssText = 'height:100%;border-radius:inherit;background:#ff354b'
            fill.style.width = item.progress + '%'
            track.appendChild(fill)
            poster.appendChild(track)
            if (number) {
              const badge = document.createElement('div')
              badge.textContent = number
              badge.style.cssText =
                'position:absolute;z-index:5;bottom:1.55em;left:6%;padding:.22em .5em;background:rgba(12,13,16,.9);color:white;border-radius:.32em;font-weight:700;pointer-events:none'
              poster.appendChild(badge)
            }
          }
          let caption = this.html.querySelector<HTMLElement>('.card__age')
          if (!caption) {
            caption = document.createElement('div')
            caption.className = 'card__age'
            this.html.appendChild(caption)
          }
          caption.textContent = !poster && number ? number + ' · ' + label : label
          caption.style.fontSize = '.95em'
        },
      },
    },
  }
}

export function createContinueRow(settings: SettingsReader, progress: () => Promise<unknown>) {
  let revision = 0
  let views: HTMLElement[] = []
  function invalidate() {
    revision++
    for (const view of views) {
      view.hidden = true
    }
    views = []
  }
  function enabled() {
    const option = Lampa.Storage.get(STORAGE.continueRow, false)
    return settings.enabled && settings.token && (option === true || option === 'true')
  }
  const definition: ContinueRow = {
    name: 'myshows_continue',
    title,
    screen: 'main',
    index: 1,
    call() {
      if (!enabled()) {
        return []
      }
      const owner = revision
      const profile = profileId()
      const valid = () => owner === revision && profile === profileId() && enabled()
      return (done) => {
        let finished = false
        const cards: Card[] = []
        function complete() {
          if (finished) {
            return
          }
          finished = true
          clearTimeout(timer)
          done({
            title,
            results: valid() ? cards.filter(Boolean) : [],
            params: {
              emit: {
                onCreate(this: View) {
                  if (valid()) {
                    views.push(this.html)
                    const heading = this.html.querySelector('.items-line__title')
                    if (heading) {
                      const logo = document.createElement('span')
                      logo.style.cssText =
                        'display:inline-block;vertical-align:middle;width:5.47em;height:1.2em;color:#ff354b'
                      logo.innerHTML = WORDMARK
                      heading.textContent = 'Продолжить просмотр · '
                      heading.appendChild(logo)
                    }
                  } else {
                    this.html.hidden = true
                  }
                },
                onToggle(this: View) {
                  if (this.html.hidden) {
                    Lampa.Activity.replace?.()
                  }
                },
                onDestroy(this: View) {
                  views = views.filter((view) => view !== this.html)
                },
              },
            },
          })
        }
        const timer = setTimeout(complete, 5000)
        if (!valid()) {
          return complete()
        }
        progress()
          .then(async (response) => {
            const items = (response as { items?: ProgressItem[] })?.items
            if (!Array.isArray(items)) {
              return
            }
            let next = 0
            async function worker() {
              while (!finished && valid() && next < Math.min(items!.length, 12)) {
                const index = next++
                const item = items![index]
                if (!item) {
                  continue
                }
                const card = await lookup(item, () => !finished && !!valid())
                if (card && !finished && valid()) {
                  cards[index] = decorate(card, item)
                }
              }
            }
            await Promise.all([worker(), worker(), worker()])
          })
          .then(complete, complete)
      }
    },
  }
  return { definition, invalidate }
}
