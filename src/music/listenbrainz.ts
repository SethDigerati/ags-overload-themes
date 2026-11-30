import GLib from "gi://GLib?version=2.0"
import { env } from "../../config"
import { resolveArtwork } from "./artwork"
import { getJson, queryString } from "./http"
import {
  assembleFeed,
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

async function toTrack(listen: ListenBrainzListen): Promise<Track> {
  const metadata = listen.track_metadata
  const artist = metadata?.artist_name || "Unknown"
  const track = metadata?.track_name || "Unknown"
  const album = metadata?.release_name || "Unknown"
  const mapping = metadata?.mbid_mapping
  const caaId = Number(mapping?.caa_id)
  const duration = durationMs(listen)
  const recordingMbid =
    metadata?.additional_info?.recording_mbid || mapping?.recording_mbid || undefined

  const image = await resolveArtwork({
    artist,
    track,
    album,
    caaId: Number.isFinite(caaId) && caaId > 0 ? caaId : undefined,
    caaReleaseMbid: mapping?.caa_release_mbid,
    releaseMbid: mapping?.release_mbid,
  })

  return {
    artist,
    track,
    album,
    image,
    duration: duration ? formatDurationMs(duration) : undefined,
    listenedAt: Number.isFinite(listen.listened_at) ? listen.listened_at : undefined,
    recordingMbid,
    source: "listenbrainz",
  }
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
    const data = await getJson<PlayingNowResponse>(url, requestHeaders())
    if (!data) {
      console.error("music[listenbrainz] playing-now unavailable")
      return { status: "unknown" }
    }
    const listen = data.payload?.listens?.[0]
    return listen ? { status: "playing", listen } : { status: "paused" }
  } catch (e) {
    console.error("music[listenbrainz] playing-now:", e)
    return { status: "unknown" }
  }
}

async function fetchRecent(): Promise<ListenBrainzListen[]> {
  const url = `${BASE}/1/user/${encodeURIComponent(USERNAME)}/listens?${queryString({ count: 4 })}`
  const data = await getJson<ListensResponse>(url, requestHeaders())
  if (!data?.payload?.listens) throw new Error("listenbrainz listens unavailable")
  return data.payload.listens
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
  let playback: ProviderFeed["playback"] = "unknown"
  let nowPlayingSince: number | undefined

  if (nowResult.status === "playing") {
    const freshness = isFreshNow(
      nowResult.listen,
      Math.floor(Date.now() / 1000),
      recent,
    )
    if (freshness === "fresh") {
      nowPlaying = await toTrack(nowResult.listen)
      playback = "playing"
      const inserted = Number(nowResult.listen.inserted_at)
      nowPlayingSince = Number.isFinite(inserted) ? inserted : undefined
    } else if (freshness === "stale") {
      playback = "paused"
    }
  } else if (nowResult.status === "paused") {
    playback = "paused"
  }

  const recentTracks = await Promise.all(recent.slice(0, 4).map(toTrack))
  const display = assembleFeed(nowPlaying, recentTracks)

  return { nowPlaying, tracks: display, playback, nowPlayingSince }
}

export const listenbrainz: MusicProvider = {
  id: "listenbrainz",
  label: "ListenBrainz",
  isConfigured: () => Boolean(USERNAME),
  fetchFeed,
}
