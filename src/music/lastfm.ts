import { env } from "../../config"
import { resolveArtwork } from "./artwork"
import { getJson, queryString } from "./http"
import {
  assembleFeed,
  formatDurationMs,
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
}

// track.getInfo / artist.getInfo are per-song constants, so fetch once per
// song instead of on every poll.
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

function normalize(t: LastfmTrack, image: string): Track {
  const uts = Number(t.date?.uts)
  return {
    artist: t.artist?.["#text"] || "Unknown",
    track: t.name || "Unknown",
    album: t.album?.["#text"] || "Unknown",
    image,
    listenedAt: Number.isFinite(uts) && uts > 0 ? uts : undefined,
    recordingMbid: t.mbid || undefined,
    source: "lastfm",
  }
}

function cacheKey(track: Pick<Track, "artist" | "track">): string {
  return `${track.artist}|${track.track}`
}

let enrichWarned = false

export async function enrich(track: Track, fillMissingOnly = false): Promise<void> {
  const key = cacheKey(track)
  const cached = infoCache.get(key)
  if (cached) {
    if (cached.duration && (!fillMissingOnly || !track.duration)) track.duration = cached.duration
    if (cached.playcount && (!fillMissingOnly || !track.playcount)) track.playcount = cached.playcount
    if (cached.artistPlaycount && (!fillMissingOnly || !track.artistPlaycount)) track.artistPlaycount = cached.artistPlaycount
    return
  }

  try {
    const infoUrl = `${BASE}?${queryString({
      method: "track.getInfo",
      artist: track.artist,
      track: track.track,
      api_key: API_KEY,
      format: "json",
    })}`
    const artistUrl = `${BASE}?${queryString({
      method: "artist.getInfo",
      artist: track.artist,
      user: USERNAME,
      api_key: API_KEY,
      format: "json",
    })}`
    const [info, artist] = await Promise.all([
      getJson<TrackInfoResponse>(infoUrl),
      getJson<ArtistInfoResponse>(artistUrl),
    ])
    if (!info && !artist) return

    const duration = formatDurationMs(Number(info?.track?.duration))
    if (duration && (!fillMissingOnly || !track.duration)) track.duration = duration

    const playcount = info?.track?.userplaycount
    if (playcount !== undefined && playcount !== null && String(playcount) !== "" && (!fillMissingOnly || !track.playcount)) {
      track.playcount = String(playcount)
    }

    const artistPlaycount = artist?.artist?.stats?.userplaycount
    if (artistPlaycount !== undefined && artistPlaycount !== null && String(artistPlaycount) !== "" && (!fillMissingOnly || !track.artistPlaycount)) {
      track.artistPlaycount = String(artistPlaycount)
    }

    if (!track.image && info?.track?.album?.image) {
      const image = await resolveArtwork({
        artist: track.artist,
        track: track.track,
        album: track.album,
        urls: pickImageUrls(info.track.album),
      })
      if (image) track.image = image
    }
  } catch (e) {
    console.error("lastfm enrich:", e)
  }

  infoCache.set(key, {
    duration: track.duration,
    playcount: track.playcount,
    artistPlaycount: track.artistPlaycount,
  })
}

export async function enrichFeed(feed: ProviderFeed): Promise<ProviderFeed> {
  if (!API_KEY || !USERNAME) {
    if (!enrichWarned) {
      enrichWarned = true
      console.warn("lastfm enrichment: skipped (credentials missing)")
    }
    return feed
  }

  try {
    const tracks = await Promise.all(feed.tracks.map(async (track) => {
      const copy = { ...track }
      await enrich(copy, true)
      return copy
    }))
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

async function fetchFeed(): Promise<ProviderFeed> {
  const url = `${BASE}?${queryString({
    method: "user.getrecenttracks",
    user: USERNAME,
    api_key: API_KEY,
    format: "json",
    limit: 4,
  })}`
  const data = await getJson<RecentTracksResponse>(url)
  if (!data?.recenttracks) throw new Error("lastfm recenttracks unavailable")

  const raw = data.recenttracks.track
  if (!raw) return { nowPlaying: null, tracks: [], playback: "paused" }
  const items = Array.isArray(raw) ? raw : [raw]

  const all = await Promise.all(
    items.slice(0, 4).map(async (t) => {
      const artist = t.artist?.["#text"] || "Unknown"
      const track = t.name || "Unknown"
      const album = t.album?.["#text"] || "Unknown"
      const image = await resolveArtwork({
        artist,
        track,
        album,
        urls: pickImageUrls(t),
      })
      return { track: normalize(t, image), nowPlaying: isNowPlaying(t) }
    }),
  )

  const nowPlaying = all.find((entry) => entry.nowPlaying)?.track ?? null
  const recent = all.filter((entry) => !entry.nowPlaying).map((entry) => entry.track)
  const display = assembleFeed(nowPlaying, recent)

  // Enrich only the tracks that will actually be rendered.
  await Promise.all(display.map(enrich))

  return { nowPlaying, tracks: display, playback: nowPlaying ? "playing" : "paused" }
}

export const lastfm: MusicProvider = {
  id: "lastfm",
  label: "Last.fm",
  isConfigured: () => Boolean(API_KEY && USERNAME),
  fetchFeed,
}
