export type SourceId = "listenbrainz" | "lastfm"

export type Track = {
  artist: string
  track: string
  album: string
  duration?: string
  playcount?: string
  artistPlaycount?: string
  listenedAt?: number
  recordingMbid?: string
  source?: SourceId
  image: string
}

export type ProviderFeed = {
  nowPlaying: Track | null
  tracks: Track[]
}

export interface MusicProvider {
  id: SourceId
  label: string
  isConfigured(): boolean
  fetchFeed(): Promise<ProviderFeed>
}

export const MAX_TRACKS = 3

export function formatDurationMs(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, "0")}`
}

export function playKey(track: Pick<Track, "artist" | "track">): string {
  const norm = (s: string) => s.toLowerCase().trim().replace(/\s+/g, " ")
  return `${norm(track.artist)}|${norm(track.track)}`
}

// One display order for every provider: now-playing first, then recent
// scrobbles with the now-playing track removed, capped at MAX_TRACKS.
export function assembleFeed(
  nowPlaying: Track | null,
  recent: Track[],
  max = MAX_TRACKS,
): Track[] {
  const out: Track[] = []
  if (nowPlaying) out.push(nowPlaying)
  const nowKey = nowPlaying ? playKey(nowPlaying) : ""
  for (const track of recent) {
    if (out.length >= max) break
    if (nowKey && playKey(track) === nowKey) continue
    out.push(track)
  }
  return out
}

// Change detector for the poll loop. Artwork paths and optional metadata are
// included because a late-resolved cover must still trigger a publish.
export function feedSignature(nowPlaying: Track | null, tracks: Track[]): string {
  const fields = (t: Track) => [
    t.artist,
    t.track,
    t.album,
    t.image,
    t.duration ?? "",
    t.playcount ?? "",
    t.artistPlaycount ?? "",
    t.recordingMbid ?? "",
    t.source ?? "",
    t.listenedAt ?? 0,
  ]
  return JSON.stringify({
    nowPlaying: nowPlaying ? fields(nowPlaying) : null,
    tracks: tracks.map(fields),
  })
}
