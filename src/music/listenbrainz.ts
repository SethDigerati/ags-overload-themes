import GLib from "gi://GLib?version=2.0"
import { env } from "../../config"
import { createWebSocketStream, type WebSocketStreamHandle } from "../util"
import { resolveArtwork } from "./artwork"
import { httpGetJson } from "./http"
import {
  listenBrainzSubscribeFrame,
  parseListenBrainzSocketFrames,
} from "./listenbrainzSocketProtocol"
import {
  assembleFeed,
  cleanName,
  formatDurationMs,
  isNowPlayingStale,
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
const NOW_GRACE_MS = 2 * 60 * 1000
const SOCKET_URL = "wss://listenbrainz.org/socket.io/?EIO=4&transport=websocket"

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
    durationMs: duration,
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

// Last confirmed now-playing row. If ListenBrainz returns a playing entry
// whose artist/track cannot be parsed, keep this row only during the short
// pending grace below. An empty `listens` array is definitive Paused instead:
// the response's `playing_now` field is always true and is not state.
let cachedListen: ListenBrainzListen | null = null
let cachedTrack: Track | null = null
let cachedFirstSeen = 0
let cachedLastConfirmed = 0
let pendingSince = 0

function clearPending(): void {
  pendingSince = 0
}

function clearNowCache(): void {
  cachedListen = null
  cachedTrack = null
  cachedFirstSeen = 0
  cachedLastConfirmed = 0
  clearPending()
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
    if (!payload || !Array.isArray(payload.listens)) {
      return { status: "error", detail: "playing-now malformed response" }
    }
    const listen = payload.listens[0]
    // ListenBrainz always sets `payload.playing_now: true` on this endpoint,
    // even for `count: 0`. Presence of a listen is the actual playing state.
    return listen ? { status: "playing", listen } : { status: "paused" }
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
  const nowResult = await fetchNow()
  if (nowResult.status === "error") throw new Error(nowResult.detail)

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
  let nowPlayingStale = false

  if (nowResult.status === "paused") {
    clearNowCache()
    playback = "paused"
  } else if (nowResult.status === "playing") {
    const track = toTrack(nowResult.listen)
    if (!track) {
      // A listen object is present, so ListenBrainz has a playing entry; only
      // its artist/track are unusable. Treat that as transient pending state,
      // never as proof that playback continues indefinitely.
      if (!pendingSince) pendingSince = nowSeconds
      if ((nowSeconds - pendingSince) * 1000 <= NOW_GRACE_MS) {
        playback = "playing"
        nowPlayingPending = true
        const cached = usableCachedNow(nowSeconds)
        if (cached) {
          nowPlaying = cached.track
          nowPlayingListen = cached.listen
        }
      } else {
        playback = "paused"
        // Preserve pendingSince: clearing it would restart the grace on the
        // next poll and loop back to Playing for another two minutes.
        const since = pendingSince
        clearNowCache()
        pendingSince = since
      }
    } else {
      clearPending()
      playback = "playing"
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
      if (nowPlaying.durationMs == null && donor.durationMs != null) {
        nowPlaying.durationMs = donor.durationMs
      }
    }
  }

  // No pause event exists on ListenBrainz: an entry that outlives its
  // expected end (start + duration + grace) without a scrobble is stale —
  // presumably paused/stopped on the source device. Keep the row (it is the
  // current track) but report paused. A client that re-sends playing_now on
  // resume produces a fresh inserted_at and becomes live again next poll.
  if (
    nowPlaying &&
    playback === "playing" &&
    isNowPlayingStale(nowPlaying.startedAt, nowPlaying.durationMs, nowSeconds)
  ) {
    nowPlayingStale = true
    playback = "paused"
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

  return { nowPlaying, tracks: display, playback, nowPlayingSince, nowPlayingPending, nowPlayingStale }
}

// ── Realtime hint ─────────────────────────────────────────────────────────
// The socket only tells Music.tsx to refresh sooner. REST polling remains
// authoritative and continues at the normal cadence if the socket is down.

let socketStream: WebSocketStreamHandle | null = null
let socketListener: (() => void) | null = null
let socketNamespaceRequested = false
let socketSubscribed = false

function handleSocketData(data: string): void {
  for (const action of parseListenBrainzSocketFrames(data)) {
    switch (action.kind) {
      case "pong":
        socketStream?.send("3")
        break
      case "namespace-connect":
        if (!socketNamespaceRequested) {
          socketNamespaceRequested = true
          socketStream?.send("40")
        }
        break
      case "subscribe":
        if (!socketSubscribed) {
          socketSubscribed = true
          socketStream?.send(listenBrainzSubscribeFrame(USERNAME))
        }
        break
      case "event":
        if (action.event === "playing_now" || action.event === "listen") {
          socketListener?.()
        }
        break
    }
  }
}

function subscribe(onEvent: () => void): () => void {
  if (!USERNAME) return () => {}

  socketListener = onEvent
  if (!socketStream) {
    socketStream = createWebSocketStream(SOCKET_URL, handleSocketData, undefined, (connected) => {
      if (connected) {
        console.log("music[listenbrainz] websocket connected (REST fallback polling remains on)")
      } else {
        socketNamespaceRequested = false
        socketSubscribed = false
        console.log("music[listenbrainz] websocket disconnected (REST polling continues)")
      }
    })
  }

  return () => {
    if (socketListener !== onEvent) return
    socketListener = null
    socketNamespaceRequested = false
    socketSubscribed = false
    socketStream?.close()
    socketStream = null
  }
}

export const listenbrainz: MusicProvider = {
  id: "listenbrainz",
  label: "ListenBrainz",
  isConfigured: () => Boolean(USERNAME),
  subscribe,
  fetchFeed,
}
