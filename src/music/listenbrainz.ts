import GLib from "gi://GLib?version=2.0"
import { env } from "../../config"
import { resolveArtwork } from "./artwork"
import { httpGetJson } from "./http"
import {
  assembleFeed,
  cleanName,
  formatDurationMs,
  resolveNowPlaying,
  sameRecording,
  type MusicProvider,
  type ProviderFeed,
  type Track,
} from "./model"

const BASE = "https://api.listenbrainz.org"
const USERNAME = env.LISTENBRAINZ_USERNAME || ""
// ListenBrainz calls this a token; accept the API-key spelling too so either
// name in .env works.
const TOKEN = env.LISTENBRAINZ_TOKEN || env.LISTENBRAINZ_API_KEY || "" // guard:allow: read from .env
const USER_AGENT =
  "ags-overload-themes/1.0 (https://github.com/SethDigerati/ags-overload-themes)"

const REQUEST_DELAY_MS = 1000
const NOW_RETRY_DELAY_MS = 2000
const NOW_GRACE_MS = 2 * 60 * 1000

type ListenBrainzMetadata = {
  artist_name?: string
  track_name?: string
  release_name?: string
  additional_info?: { duration_ms?: number | string; recording_mbid?: string }
  mbid_mapping?: {
    artist_credit_name?: string
    recording_name?: string
    release_name?: string
    caa_id?: number | string
    caa_release_mbid?: string
    release_mbid?: string
    recording_mbid?: string
  }
}

type ListenBrainzListen = {
  inserted_at?: number
  listened_at?: number
  recording_msid?: string
  track_metadata?: ListenBrainzMetadata
}

type ListensResponse = {
  payload?: {
    count?: number
    listens?: ListenBrainzListen[]
  }
}

type PlayingNowResponse = {
  payload?: {
    count?: number
    listens?: ListenBrainzListen[]
    playing_now?: boolean
  }
}

function durationMs(listen: ListenBrainzListen): number | undefined {
  const value = Number(listen.track_metadata?.additional_info?.duration_ms)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

// Metadata only: no artwork here, so a row pruned by MAX_TRACKS never causes
// a download. Names fall back to the MusicBrainz mapping, never to "Unknown".
function toTrack(listen: ListenBrainzListen): Track | null {
  const metadata = listen.track_metadata
  const mapping = metadata?.mbid_mapping
  const artist = cleanName(metadata?.artist_name) ?? cleanName(mapping?.artist_credit_name)
  const track = cleanName(metadata?.track_name) ?? cleanName(mapping?.recording_name)
  if (!artist || !track) return null

  const recordingMbid =
    metadata?.additional_info?.recording_mbid || mapping?.recording_mbid || undefined
  const duration = durationMs(listen)

  return {
    artist,
    track,
    album: cleanName(metadata?.release_name) ?? cleanName(mapping?.release_name),
    image: "",
    duration: duration ? formatDurationMs(duration) : undefined,
    listenedAt: Number.isFinite(listen.listened_at) ? listen.listened_at : undefined,
    recordingMbid,
    recordingMsid: listen.recording_msid || undefined,
    source: "listenbrainz",
  }
}

async function loadArtwork(track: Track, listen: ListenBrainzListen): Promise<void> {
  const mapping = listen.track_metadata?.mbid_mapping
  const caaId = Number(mapping?.caa_id)
  track.image = await resolveArtwork({
    artist: track.artist,
    track: track.track,
    album: track.album,
    caaId: Number.isFinite(caaId) && caaId > 0 ? caaId : undefined,
    caaReleaseMbid: mapping?.caa_release_mbid,
    releaseMbid: mapping?.release_mbid,
  })
}

// Last confirmed now-playing row. ListenBrainz sometimes reports
// `playing_now: true` with no metadata (or an empty listens array), so keep
// the last good row briefly instead of flashing Paused.
let cachedListen: ListenBrainzListen | null = null
let cachedTrack: Track | null = null
let cachedFirstSeen = 0
let cachedLastConfirmed = 0

function clearNowCache(): void {
  cachedListen = null
  cachedTrack = null
  cachedFirstSeen = 0
  cachedLastConfirmed = 0
}

function usableCachedNow(nowSeconds: number): { track: Track; listen: ListenBrainzListen } | null {
  if (!cachedTrack || !cachedListen) return null
  if (nowSeconds * 1000 - cachedLastConfirmed * 1000 > NOW_GRACE_MS) return null
  return { track: cachedTrack, listen: cachedListen }
}

function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT }
  if (TOKEN) headers.Authorization = `Token ${TOKEN}`
  return headers
}

type NowPlayingResult =
  | { status: "playing"; listen: ListenBrainzListen }
  | { status: "playing-no-metadata" }
  | { status: "paused" }
  | { status: "error"; detail: string }

async function fetchNow(): Promise<NowPlayingResult> {
  const url = `${BASE}/1/user/${encodeURIComponent(USERNAME)}/playing-now`
  try {
    const res = await httpGetJson<PlayingNowResponse>(url, requestHeaders())
    if (!res.ok) {
      const detail = `playing-now unavailable (${res.error ?? `HTTP ${res.status}`})`
      console.error(`music[listenbrainz] ${detail}`)
      return { status: "error", detail }
    }
    const payload = res.data?.payload
    const listen = payload?.listens?.[0]
    if (listen) return { status: "playing", listen }
    // `playing_now` is authoritative even when metadata has not arrived yet.
    if (payload?.playing_now === true) return { status: "playing-no-metadata" }
    return { status: "paused" }
  } catch (e) {
    console.error("music[listenbrainz] playing-now:", e)
    return { status: "error", detail: "playing-now request failed" }
  }
}

async function fetchRecent(): Promise<ListenBrainzListen[]> {
  const url = `${BASE}/1/user/${encodeURIComponent(USERNAME)}/listens?count=4`
  const res = await httpGetJson<ListensResponse>(url, requestHeaders())
  if (!res.ok || !res.data?.payload?.listens) {
    throw new Error(`listenbrainz listens unavailable (${res.error ?? `HTTP ${res.status}`})`)
  }
  return res.data.payload.listens
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      resolve()
      return GLib.SOURCE_REMOVE
    })
  })
}

async function fetchFeed(): Promise<ProviderFeed> {
  const nowSeconds = Math.floor(Date.now() / 1000)
  let nowResult = await fetchNow()
  if (nowResult.status === "error") throw new Error(nowResult.detail)

  // A `playing_now: true` payload can arrive before its metadata. One short
  // retry usually catches the populated response without waiting a full poll.
  if (nowResult.status === "playing-no-metadata") {
    await delay(NOW_RETRY_DELAY_MS)
    const retry = await fetchNow()
    if (retry.status !== "error") nowResult = retry
  }

  // The two endpoints answer different questions; serialize them to stay
  // inside ListenBrainz's documented one-request-per-second guidance.
  await delay(REQUEST_DELAY_MS)
  const recent = await fetchRecent()

  const listensByTrack = new Map<Track, ListenBrainzListen>()
  const recentTracks: Track[] = []
  for (const listen of recent.slice(0, 4)) {
    const track = toTrack(listen)
    if (!track) continue
    listensByTrack.set(track, listen)
    recentTracks.push(track)
  }

  let nowPlaying: Track | null = null
  let nowPlayingListen: ListenBrainzListen | null = null
  let playback: ProviderFeed["playback"] = "unknown"
  let nowPlayingSince: number | undefined
  let nowPlayingPending = false

  if (nowResult.status === "paused") {
    clearNowCache()
    playback = "paused"
  } else if (nowResult.status === "playing-no-metadata") {
    playback = "playing"
    nowPlayingPending = true
    const cached = usableCachedNow(nowSeconds)
    if (cached) {
      nowPlaying = cached.track
      nowPlayingListen = cached.listen
    } else {
      clearNowCache()
    }
  } else if (nowResult.status === "playing") {
    playback = "playing"
    const track = toTrack(nowResult.listen)
    if (!track) {
      nowPlayingPending = true
      const cached = usableCachedNow(nowSeconds)
      if (cached) {
        nowPlaying = cached.track
        nowPlayingListen = cached.listen
      } else {
        clearNowCache()
      }
    } else {
      track.listenedAt = undefined
      const inserted = Number(nowResult.listen.inserted_at)
      const insertedAt =
        Number.isFinite(inserted) && inserted > 0 && inserted <= nowSeconds
          ? inserted
          : nowSeconds
      const continued =
        cachedTrack != null &&
        sameRecording(cachedTrack, track) &&
        nowSeconds * 1000 - cachedLastConfirmed * 1000 <= NOW_GRACE_MS
      if (!continued) cachedFirstSeen = insertedAt
      cachedTrack = track
      cachedListen = nowResult.listen
      cachedLastConfirmed = nowSeconds
      if (!cachedFirstSeen) cachedFirstSeen = nowSeconds

      track.nowPlaying = true
      const started = insertedAt
      track.startedAt = started
      nowPlayingSince = started
      nowPlaying = track
      nowPlayingListen = nowResult.listen
    }
  }

  // A scrobble of the live recording supersedes it; an older matching scrobble
  // is a replay and must not clear the live row.
  if (nowPlaying) {
    const resolution = resolveNowPlaying(nowPlaying, recentTracks, cachedFirstSeen)
    if (resolution.scrobbled) {
      nowPlaying = null
      nowPlayingListen = null
      nowPlayingSince = undefined
      nowPlayingPending = false
      playback = "paused"
      clearNowCache()
    }
  }

  // The playing-now payload often omits album/duration even though a scrobble
  // of the same recording carries them. Fill only the missing display fields
  // from a matching recent listen; identity and timestamps stay untouched.
  if (nowPlaying) {
    const donor = recentTracks.find((track) => sameRecording(nowPlaying!, track))
    if (donor) {
      if (!nowPlaying.album && donor.album) nowPlaying.album = donor.album
      if (!nowPlaying.duration && donor.duration) nowPlaying.duration = donor.duration
    }
  }

  if (nowPlaying && nowPlayingListen) listensByTrack.set(nowPlaying, nowPlayingListen)
  const display = assembleFeed(nowPlaying, recentTracks)

  // Artwork only for rows that survived MAX_TRACKS. A cached now-playing row
  // keeps its already-resolved cover.
  await Promise.all(
    display.map(async (track) => {
      if (track.image) return
      const listen = listensByTrack.get(track)
      if (listen) await loadArtwork(track, listen)
    }),
  )

  return { nowPlaying, tracks: display, playback, nowPlayingSince, nowPlayingPending }
}

export const listenbrainz: MusicProvider = {
  id: "listenbrainz",
  label: "ListenBrainz",
  isConfigured: () => Boolean(USERNAME),
  fetchFeed,
}
