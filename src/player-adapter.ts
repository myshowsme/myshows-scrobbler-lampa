// The only part tied to Lampa internals. Normalizes card + season/episode +
// progress and drives the session controller.
//
// Progress: Timeline 'update' is the source of truth (it's the one signal every
// player emits, including external and native-TV ones). PlayerVideo 'timeupdate'
// just adds finer heartbeats for the built-in player.
// Card: Lampa.Activity.active(), falling back to the card saved on play.
// Season/episode: from the play data, or parsed off the title.

import { LAST_CARD_KEY } from './config'
import { log } from './log'
import {
  normalizeCard,
  normalizeLang,
  normalizePlaylist,
  playlistIndexOf,
  readEpisode,
} from './player-parse'
import type { PlaylistEntry } from './player-parse'
import { settings } from './settings'
import type { Card, ScrobbleItem, SessionController } from './types'
import { mapResolution } from './utils'

interface PlaybackContext {
  card: Card
  hash: unknown
  raw: Record<string, any>
  /** playback happens in an external player ('external' event) */
  external: boolean
  /** normalized playlist handed to the external player (empty otherwise) */
  playlist: PlaylistEntry[]
  /** index of the launched episode in `playlist`, -1 when unknown */
  launchIndex: number
  /** playlist indexes already marked this session (dedup) */
  positions: Record<number, { percent: number; time: number }>
  marked: Record<number, boolean>
}

export function createPlayerAdapter(session: SessionController): { init(): void; reset(): void } {
  let lastPercent = 0
  let lastDuration = 0
  let lastAudioLang: string | undefined
  let activeContext: PlaybackContext | null = null

  let lastChannels: string | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, { timer: ReturnType<typeof setTimeout>; send: () => void }>()
  function clearPending(flush = false) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      if (flush) {
        entry.send()
      }
    }
    pending.clear()
  }
  function reset() {
    clearPending()
    clearTimeout(closeTimer)
    closeTimer = undefined
    activeContext = null
    lastDuration = 0
    lastAudioLang = undefined
    lastChannels = undefined
    lastPercent = 0
  }

  function readVideoEl(): { duration?: number; videoHeight?: number } | null {
    try {
      return (Lampa.PlayerVideo && Lampa.PlayerVideo.video && Lampa.PlayerVideo.video()) || null
    } catch {
      return null
    }
  }

  function readCard() {
    let src: Record<string, any> | null = null
    try {
      const a = (Lampa.Activity && Lampa.Activity.active && Lampa.Activity.active()) || {}
      src = a.card_data || a.card || a.movie || null
    } catch {
      /* noop */
    }
    if (!src) {
      try {
        src = Lampa.Storage.get(LAST_CARD_KEY, null)
      } catch {
        /* noop */
      }
    }
    return normalizeCard(src)
  }

  function buildItem(percent: number): ScrobbleItem {
    const card = activeContext?.card || readCard()
    const launch = activeContext?.playlist[activeContext.launchIndex]
    const ep = launch
      ? { season: launch.season, episode: launch.episode, episodeTitle: launch.title }
      : readEpisode(activeContext?.raw, card.isSeries)
    // Treat as an episode only when we actually have an episode number.
    const asEpisode = ep.episode != null
    const voice = activeContext?.raw.voice_name || activeContext?.raw.dub_team
    const v = activeContext?.external ? null : readVideoEl()
    const duration = (v && v.duration) || lastDuration || 0
    return {
      card,
      season: asEpisode ? ep.season : undefined,
      audioChannels: lastChannels,
      dubTeam: typeof voice === 'string' ? voice.trim() || undefined : undefined,
      episode: asEpisode ? ep.episode : undefined,
      episodeTitle: ep.episodeTitle,
      percent,
      runtimeMinutes: isFinite(duration) && duration >= 30 ? Math.round(duration / 60) : undefined,
      resolution: mapResolution(v && v.videoHeight),
      audioLanguage: lastAudioLang || undefined,
    }
  }

  // A playlist jump is not evidence that the skipped episodes were watched.
  function onExternalTimeline(hash: string, percent: number): boolean {
    const ctx = activeContext
    if (!ctx) {
      return false
    }
    const index = ctx.playlist.findIndex((entry) => entry.hash === hash)
    if (index < 0) {
      return false
    }
    scheduleExternal(ctx, index, percent)
    return true
  }

  // External players may report just one tick. Keep the trailing tick per file.
  function scheduleExternal(ctx: PlaybackContext, index: number, percent: number) {
    if (ctx.marked[index] || percent <= 0) {
      return
    }
    const previous = ctx.positions[index]
    const queued = pending.get(index)
    if (queued) {
      clearTimeout(queued.timer)
      pending.delete(index)
    }
    if (previous?.percent === percent) {
      return
    }
    function send() {
      pending.delete(index)
      if (activeContext !== ctx) {
        return
      }
      ctx.positions[index] = { percent, time: Date.now() }
      const entry = ctx.playlist[index]
      if (index === ctx.launchIndex || !entry) {
        lastPercent = percent
        session.progress(buildItem(percent), true)
      } else {
        session.markEpisode({
          ...buildItem(percent),
          season: entry.season,
          episode: entry.episode,
          episodeTitle: entry.title,
        })
      }
      if (percent >= settings.threshold) {
        ctx.marked[index] = true
      }
    }
    const delay = previous ? previous.time + 10000 - Date.now() : 0
    if (delay > 0 && percent < settings.threshold) {
      pending.set(index, { timer: setTimeout(send, delay), send })
    } else {
      send()
    }
  }

  // External launchers need not emit destroy. Expire an abandoned context
  // even when the host never reports a return from the external player.
  function expireExternal() {
    clearTimeout(closeTimer)
    closeTimer = setTimeout(() => {
      clearPending(true)
      session.abort()
      reset()
    }, 6 * 3600000)
  }

  function init(): void {
    // Open a session. 'start' fires for the built-in player, 'external' for
    // external ones (Android/webOS/etc); only one fires per playback.
    function onPlaybackBegin(data: Record<string, any>, external: boolean): void {
      try {
        if (activeContext?.external) {
          clearPending(true)
          session.abort()
        }
        reset()
        data = data || {}
        const card =
          data.card ||
          (Lampa.Activity.active &&
            Lampa.Activity.active() &&
            (Lampa.Activity.active().card_data ||
              Lampa.Activity.active().card ||
              Lampa.Activity.active().movie))
        if (card) {
          Lampa.Storage.set(LAST_CARD_KEY, card)
        }

        const hash = data.timeline && data.timeline.hash
        const resume =
          data.timeline && typeof data.timeline.percent === 'number' ? data.timeline.percent : 0

        activeContext = {
          card: card ? normalizeCard(card) : readCard(),
          hash,
          raw: data,
          external,
          playlist: [],
          launchIndex: -1,
          marked: {},
          positions: {},
        }
        lastPercent = resume

        if (external) {
          expireExternal()
          activeContext.playlist = normalizePlaylist(data.playlist, activeContext.card, (source) =>
            Lampa.Utils.hash(source),
          )
          activeContext.launchIndex = playlistIndexOf(
            activeContext.playlist,
            hash,
            data,
            activeContext.card.isSeries,
          )
        }

        const item = buildItem(resume)
        log('player begin', item)
        if (item.card?.isSeries && !item.episode) {
          session.abort()
          return
        }
        session.play(item)
      } catch (e) {
        log('begin handler error', e)
      }
    }

    Lampa.Player.listener.follow('start', function (data: Record<string, any>) {
      onPlaybackBegin(data, false)
    })
    Lampa.Player.listener.follow('external', function (data: Record<string, any>) {
      onPlaybackBegin(data, true)
    })

    // Extra heartbeats for the built-in player: 'timeupdate' fires every tick
    // with { duration, current }; the /pause throttle caps the rate.
    if (Lampa.PlayerVideo && Lampa.PlayerVideo.listener) {
      Lampa.PlayerVideo.listener.follow('timeupdate', function (e: Record<string, any>) {
        try {
          if (activeContext?.external || !e || !e.duration || e.current == null) {
            return
          }
          lastDuration = e.duration
          const percent = (e.current / e.duration) * 100
          lastPercent = percent
          if (activeContext) {
            session.progress(buildItem(percent))
          }
        } catch (err) {
          log('timeupdate error', err)
        }
      })

      // Audio tracks: remember the selected track's language.
      Lampa.PlayerVideo.listener.follow('tracks', function (e: Record<string, any>) {
        try {
          if (!activeContext || activeContext.external) {
            return
          }
          lastChannels = undefined
          lastAudioLang = undefined
          const tracks = e && e.tracks
          if (!tracks || !tracks.length) {
            return
          }
          for (let i = 0; i < tracks.length; i++) {
            if (tracks[i] && (tracks[i].selected || tracks[i].enabled)) {
              const channels =
                String(tracks[i].channels || tracks[i].attrs?.CHANNELS || '').split('/')[0] || ''
              lastChannels =
                channels === '2'
                  ? '2.0'
                  : /^(?:1\.0|[2-4]\.[01]|[57]\.1(?:\.[24])?|5\.0|6\.1|9\.1|10\.1)$/.test(channels)
                    ? channels
                    : undefined
              lastAudioLang = normalizeLang(tracks[i].language || tracks[i].lang)
              return
            }
          }
        } catch (err) {
          log('tracks handler error', err)
        }
      })
    } else {
      log('WARN: Lampa.PlayerVideo.listener missing — progress may be sparse')
    }

    // Source of truth for progress. Timeline 'update' carries the same percent
    // Lampa uses for resume, and it's the only signal external players give us
    // Match to the session by hash, including periodic updates from mpv.
    if (Lampa.Timeline && Lampa.Timeline.listener) {
      Lampa.Timeline.listener.follow('update', function (e: Record<string, any>) {
        try {
          const road = e && e.data && e.data.road
          const hash = e && e.data && e.data.hash
          if (!road || typeof road.percent !== 'number' || !isFinite(road.percent)) {
            return
          }
          // no session, or a tick for a different file
          if (!activeContext) {
            return
          }
          // External session with a playlist: episodes are matched to the
          // playlist by hash. A hash the playlist doesn't know falls through
          // to the legacy single-file filter below.
          if (activeContext.external && hash == null) {
            return
          }
          if (activeContext.external && activeContext.playlist.length) {
            if (onExternalTimeline(String(hash), road.percent)) {
              return
            }
          }
          if (
            activeContext.hash != null &&
            (hash == null || String(activeContext.hash) !== String(hash))
          ) {
            return
          }
          if (
            activeContext.hash == null &&
            (closeTimer !== undefined || activeContext.playlist.length)
          ) {
            return
          }
          if (activeContext.external) {
            scheduleExternal(activeContext, -1, road.percent)
            return
          }
          lastPercent = road.percent
          session.progress(buildItem(road.percent), activeContext.external)
        } catch (err) {
          log('timeline update error', err)
        }
      })
    }

    Lampa.Player.listener.follow('destroy', function () {
      const ctx = activeContext
      if (!ctx) {
        return
      }
      function close() {
        if (activeContext !== ctx) {
          return
        }
        try {
          clearPending(true)
          session.finish(buildItem(lastPercent))
        } finally {
          reset()
        }
      }
      if (ctx.external && (ctx.hash != null || ctx.playlist.length)) {
        clearTimeout(closeTimer)
        closeTimer = setTimeout(close, 60000)
      } else {
        close()
      }
    })
  }

  return { init, reset }
}
