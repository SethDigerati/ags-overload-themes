import GLib from "gi://GLib?version=2.0"
import { env } from "../../config"
import { resolveArtwork } from "./artwork"
import { httpGetJson } from "./http"
import {
  assembleFeed,
  cleanName,
  formatDurationMs,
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
const STALE_PAD_MS = 2 * 60 * 1000
const STALE_MAX_MS = 2 * 60 * 60 * 1000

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

// `playing-now` has no listened_at, so its inserted_at is the only freshness
// signal. Long tracks get their duration plus slack; nothing survives 30 min.
function isFreshNow(
  listen: ListenBrainzListen,
  nowSeconds: number,
  recent: ListenBrainzListen[],
): "fresh" | "stale" | "unknown" {
  const inserted = Number(listen.inserted_at)
  if (!Number.isFinite(inserted) || inserted <= 0) return "unknown"

  const maxAgeMs = Math.min((durationMs(listen) ?? 10 * 60 * 1000) + STALE_PAD_MS, STALE_MAX_MS)
  if ((nowSeconds - inserted) * 1000 > maxAgeMs) return "stale"

  // If the same recording was already scrobbled after this entry was inserted,
  // the client stopped reporting and the "playing now" row is stale.
  const msid = listen.recording_msid
  if (msid) {
    const newer = recent.some(
      (entry) =>
        entry.recording_msid === msid &&
        Number(entry.listened_at) > Number(listen.inserted_at),
    )
    if (newer) return "stale"
  }

  return "fresh"
}

function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT }
  if (TOKEN) headers.Authorization = `Token ${TOKEN}`
  return headers
}

type NowPlayingResult =
  | { status: "playing"; listen: ListenBrainzListen }
  | { status: "paused" }
  | { status: "unknown" }

async function fetchNow(): Promise<NowPlayingResult> {
  const url = `${BASE}/1/user/${encodeURIComponent(USERNAME)}/playing-now`
  try {
    const res = await httpGetJson<PlayingNowResponse>(url, requestHeaders())
    if (!res.ok) {
      console.error(
        `music[listenbrainz] playing-now unavailable (${res.error ?? `HTTP ${res.status}`})`,
      )
      return { status: "unknown" }
    }
    const listen = res.data?.payload?.listens?.[0]
    return listen ? { status: "playing", listen } : { status: "paused" }
  } catch (e) {
    console.error("music[listenbrainz] playing-now:", e)
    return { status: "unknown" }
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
  // The two endpoints answer different questions; serialize them to stay
  // inside ListenBrainz's documented one-request-per-second guidance.
  const nowResult = await fetchNow()
  await delay(REQUEST_DELAY_MS)
  const recent = await fetchRecent()

  let nowPlaying: Track | null = null
  let nowPlayingListen: ListenBrainzListen | null = null
  let playback: ProviderFeed["playback"] = "unknown"
  let nowPlayingSince: number | undefined

  if (nowResult.status === "playing") {
    const freshness = isFreshNow(
      nowResult.listen,
      Math.floor(Date.now() / 1000),
      recent,
    )
    if (freshness === "fresh") {
      nowPlaying = toTrack(nowResult.listen)
      if (nowPlaying) {
        nowPlayingListen = nowResult.listen
        nowPlaying.nowPlaying = true
        const inserted = Number(nowResult.listen.inserted_at)
        if (Number.isFinite(inserted) && inserted > 0) {
          nowPlaying.startedAt = inserted
          nowPlayingSince = inserted
        }
        playback = "playing"
      }
    } else if (freshness === "stale") {
      playback = "paused"
    }
  } else if (nowResult.status === "paused") {
    playback = "paused"
  }

  const listensByTrack = new Map<Track, ListenBrainzListen>()
  const recentTracks: Track[] = []
  for (const listen of recent.slice(0, 4)) {
    const track = toTrack(listen)
    if (!track) continue
    listensByTrack.set(track, listen)
    recentTracks.push(track)
  }
  if (nowPlaying && nowPlayingListen) listensByTrack.set(nowPlaying, nowPlayingListen)

  const display = assembleFeed(nowPlaying, recentTracks)

  // Artwork only for rows that survived MAX_TRACKS.
  await Promise.all(
    display.map(async (track) => {
      const listen = listensByTrack.get(track)
      if (listen) await loadArtwork(track, listen)
    }),
  )

  return { nowPlaying, tracks: display, playback, nowPlayingSince }
}

export const listenbrainz: MusicProvider = {
  id: "listenbrainz",
  label: "ListenBrainz",
  isConfigured: () => Boolean(USERNAME),
  fetchFeed,
}
