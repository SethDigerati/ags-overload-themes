import { env } from "../../config"
import { resolveArtwork } from "./artwork"
import { httpGetJson, queryString, type JsonResponse } from "./http"
import {
  assembleFeed,
  cleanName,
  formatLastfmDuration,
  playKey,
  samePlay,
  type MusicProvider,
  type ProviderFeed,
  type Track,
} from "./model"

const BASE = "https://ws.audioscrobbler.com/2.0/"
const API_KEY = env.LASTFM_API_KEY || "" // guard:allow // guard:allow: read from .env
const USERNAME = env.LASTFM_USERNAME || ""

// Last.fm serves this stock placeholder hash when a track has no artwork.
// Downloading it for every art-less track made several rows show the same
// "duplicated" cover, so it is treated as missing instead.
const NO_ART_HASH = "2a96cbd8b46e442fc41c2b86b821562f"
const IMG_SIZES = ["extralarge", "large", "medium", "small"] as const

type LastfmImage = { size?: string; "#text"?: string }

type LastfmTrack = {
  name?: string
  mbid?: string
  artist?: { "#text"?: string }
  album?: { "#text"?: string; image?: LastfmImage[] }
  image?: LastfmImage[]
  date?: { uts?: string }
  "@attr"?: { nowplaying?: string }
}

type RecentTracksResponse = {
  recenttracks?: { track?: LastfmTrack | LastfmTrack[] }
}

type TrackInfoResponse = {
  track?: {
    duration?: string
    userplaycount?: string | number
    album?: { image?: LastfmImage[] }
  }
}

type ArtistInfoResponse = {
  artist?: { stats?: { userplaycount?: string | number } }
}

type CachedInfo = {
  duration?: string
  playcount?: string
  artistPlaycount?: string
  /** One of the two lookups failed: reuse what we have, but retry later. */
  partial?: boolean
}

// track.getInfo / artist.getInfo are per-song constants, so fetch once per
// song instead of on every poll. Empty results are never stored: a failed
// lookup must be retried, not remembered as "this song has no metadata".
const infoCache = new Map<string, CachedInfo>()

// Largest usable artwork URL first; skips empties and the stock placeholder.
function pickImageUrls(t: { image?: LastfmImage[] }): string[] {
  const urls: string[] = []
  for (const size of IMG_SIZES) {
    const url = t.image?.find((img) => img.size === size)?.["#text"] || ""
    if (url && !url.includes(NO_ART_HASH) && !urls.includes(url)) urls.push(url)
  }
  return urls
}

function isNowPlaying(t: LastfmTrack): boolean {
  return t["@attr"]?.nowplaying === "true"
}

// Returns null instead of a track with placeholder metadata: a row without a
// real artist and title is suppressed, never rendered as "Unknown".
function normalize(t: LastfmTrack): Track | null {
  const artist = cleanName(t.artist?.["#text"])
  const title = cleanName(t.name)
  if (!artist || !title) return null
  const nowPlaying = isNowPlaying(t)
  const uts = Number(t.date?.uts)
  return {
    artist,
    track: title,
    album: cleanName(t.album?.["#text"]),
    image: "",
    listenedAt: !nowPlaying && Number.isFinite(uts) && uts > 0 ? uts : undefined,
    nowPlaying,
    recordingMbid: t.mbid || undefined,
    source: "lastfm",
  }
}

function cacheKey(track: Pick<Track, "artist" | "track">): string {
  return `${track.artist}|${track.track}`
}

// ── Capability state ───────────────────────────────────────────────────────
// Since 2026-12 Last.fm answers every non-scrobble method with
// `{"error":33,"message":"Pro Required"}` on a free key. isConfigured() still
// means "credentials exist"; this state means "the API actually works".

export type CapabilityState = "unknown" | "ok" | "unavailable"
const PROBE_RETRY_MS = 10 * 60 * 1000

let capability: CapabilityState = "unknown"
let capabilityAt = 0
let capabilityReason = ""
let probeInFlight: Promise<boolean> | null = null

export function getLastfmState(): { state: CapabilityState; reason: string } {
  return { state: capability, reason: capabilityReason }
}

function markOk(): void {
  capability = "ok"
  capabilityAt = Date.now()
  capabilityReason = ""
}

function markUnavailable(reason: string): void {
  if (capability !== "unavailable" || capabilityReason !== reason) {
    console.warn(`lastfm: unavailable (${reason})`)
  }
  capability = "unavailable"
  capabilityAt = Date.now()
  capabilityReason = reason
}

function isApiError(payload: unknown): string | null {
  const body = payload as { error?: number | string; message?: string } | null
  if (!body || body.error === undefined || body.error === null) return null
  return body.message ? `error ${body.error}: ${body.message}` : `error ${body.error}`
}

function callLastfm<T>(
  params: Record<string, string | number | undefined>,
): Promise<JsonResponse<T>> {
  return (async () => {
    if (!API_KEY || !USERNAME) {
      return { ok: false, status: 0, data: null, error: "credentials missing" }
    }
    const res = await httpGetJson<T>(
      `${BASE}?${queryString({ ...params, api_key: API_KEY, format: "json" })}`,
    )
    // Check the body before the status: Last.fm returns error payloads with
    // HTTP 403, and the payload is the only useful diagnosis.
    const apiError = isApiError(res.data)
    if (apiError) {
      markUnavailable(apiError)
      return { ok: false, status: res.status, data: null, error: apiError }
    }
    // A single transient failure (DNS, 5xx, one bad endpoint) must not
    // disable the whole provider; the probe is what decides availability.
    if (!res.ok) return res
    if (capability !== "ok") markOk()
    return res
  })()
}

// Capability probe: one cheap recent-tracks call. A failed probe keeps the
// provider out of auto-selection for PROBE_RETRY_MS, then retries.
export async function probeLastfm(): Promise<boolean> {
  if (!API_KEY || !USERNAME) {
    if (capability !== "unavailable" || capabilityReason !== "credentials missing") {
      markUnavailable("credentials missing")
    }
    return false
  }
  if (capability === "ok") return true
  if (capability === "unavailable" && Date.now() - capabilityAt < PROBE_RETRY_MS) {
    return false
  }
  if (probeInFlight) return probeInFlight

  probeInFlight = (async () => {
    const res = await callLastfm<RecentTracksResponse>({
      method: "user.getrecenttracks",
      user: USERNAME,
      limit: 1,
    })
    if (res.ok && res.data?.recenttracks) return true
    markUnavailable(res.error ?? "recenttracks unavailable")
    return false
  })()
  try {
    return await probeInFlight
  } finally {
    probeInFlight = null
  }
}

// ── Enrichment ─────────────────────────────────────────────────────────────

function applyInfo(track: Track, info: CachedInfo, fillMissingOnly: boolean): void {
  if (info.duration && (!fillMissingOnly || !track.duration)) track.duration = info.duration
  if (info.playcount && (!fillMissingOnly || !track.playcount)) track.playcount = info.playcount
  if (info.artistPlaycount && (!fillMissingOnly || !track.artistPlaycount)) {
    track.artistPlaycount = info.artistPlaycount
  }
}

export async function enrich(track: Track, fillMissingOnly = false): Promise<void> {
  const key = cacheKey(track)
  const cached = infoCache.get(key)
  if (cached) {
    applyInfo(track, cached, fillMissingOnly)
    // A complete entry is final; a partial one is retried on the next poll so
    // one failed request cannot permanently pin a song's metadata.
    if (!cached.partial) return
  }

  if (!(await probeLastfm())) return

  try {
    const [info, artist] = await Promise.all([
      callLastfm<TrackInfoResponse>({
        method: "track.getInfo",
        artist: track.artist,
        track: track.track,
        username: USERNAME,
      }),
      callLastfm<ArtistInfoResponse>({
        method: "artist.getInfo",
        artist: track.artist,
        username: USERNAME,
      }),
    ])

    // `duration` is seconds on this endpoint; keep the unit explicit.
    const infoTrack = info.data?.track
    const duration = infoTrack?.duration
      ? formatLastfmDuration(Number(infoTrack.duration))
      : undefined
    const playcount = infoTrack?.userplaycount
    const artistPlaycount = artist.data?.artist?.stats?.userplaycount

    const resolved: CachedInfo = {}
    if (duration) resolved.duration = duration
    if (playcount !== undefined && playcount !== null && String(playcount) !== "") {
      resolved.playcount = String(playcount)
    }
    if (
      artistPlaycount !== undefined &&
      artistPlaycount !== null &&
      String(artistPlaycount) !== ""
    ) {
      resolved.artistPlaycount = String(artistPlaycount)
    }

    applyInfo(track, resolved, fillMissingOnly)
    // Only cache a result that actually resolved something. A failed half is
    // marked partial so the next poll retries it.
    if (Object.keys(resolved).length > 0) {
      infoCache.set(key, {
        ...resolved,
        partial: !info.ok || !artist.ok,
      })
    }

    if (!track.image && infoTrack?.album?.image) {
      const image = await resolveArtwork({
        artist: track.artist,
        track: track.track,
        album: track.album,
        urls: pickImageUrls({ image: infoTrack.album.image }),
      })
      if (image) track.image = image
    }
  } catch (e) {
    console.error("lastfm enrich:", e)
  }
}

export async function enrichFeed(feed: ProviderFeed): Promise<ProviderFeed> {
  if (!(await probeLastfm())) return feed

  try {
    const tracks = await Promise.all(
      feed.tracks.map(async (track) => {
        const copy = { ...track }
        await enrich(copy, true)
        return copy
      }),
    )
    const nowPlaying = feed.nowPlaying
      ? tracks.find((track) => samePlay(track, feed.nowPlaying!)) ?? { ...feed.nowPlaying }
      : null
    if (nowPlaying && !tracks.some((track) => samePlay(track, nowPlaying))) {
      await enrich(nowPlaying, true)
    }
    return { ...feed, nowPlaying, tracks }
  } catch (error) {
    console.error("lastfm enrich feed:", error)
    return feed
  }
}

// ── Feed ──────────────────────────────────────────────────────────────────

async function fetchFeed(): Promise<ProviderFeed> {
  const res = await callLastfm<RecentTracksResponse>({
    method: "user.getrecenttracks",
    user: USERNAME,
    limit: 4,
  })
  if (!res.ok || !res.data?.recenttracks) {
    throw new Error(res.error ?? "recenttracks unavailable")
  }

  const raw = res.data.recenttracks.track
  if (!raw) return { nowPlaying: null, tracks: [], playback: "paused" }
  const items = Array.isArray(raw) ? raw : [raw]

  const urlsByKey = new Map<string, string[]>()
  const entries: Track[] = []
  for (const t of items.slice(0, 4)) {
    const track = normalize(t)
    if (!track) continue
    urlsByKey.set(playKey(track), pickImageUrls(t))
    entries.push(track)
  }

  const nowPlaying = entries.find((track) => track.nowPlaying) ?? null
  const recent = entries.filter((track) => !track.nowPlaying)
  const display = assembleFeed(nowPlaying, recent)

  // Artwork and enrichment run only for rows that survive MAX_TRACKS;
  // pruned entries must not trigger downloads.
  await Promise.all(
    display.map(async (track) => {
      track.image = await resolveArtwork({
        artist: track.artist,
        track: track.track,
        album: track.album,
        urls: urlsByKey.get(playKey(track)) ?? [],
      })
    }),
  )
  await Promise.all(display.map((track) => enrich(track)))

  return { nowPlaying, tracks: display, playback: nowPlaying ? "playing" : "paused" }
}

export const lastfm: MusicProvider = {
  id: "lastfm",
  label: "Last.fm",
  isConfigured: () => Boolean(API_KEY && USERNAME),
  probe: probeLastfm,
  fetchFeed,
}
