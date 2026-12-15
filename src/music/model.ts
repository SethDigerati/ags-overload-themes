export type SourceId = "listenbrainz" | "lastfm"

export type PlaybackState = "playing" | "paused" | "unknown"

export type Track = {
  artist: string
  track: string
  album?: string
  duration?: string
  /** Numeric track length in ms, when the provider supplied one. Internal:
   * drives stale (presumably paused/ended) detection; `duration` is display. */
  durationMs?: number
  playcount?: string
  artistPlaycount?: string
  /** Unix seconds of the scrobble that produced this row. */
  listenedAt?: number
  /** Unix seconds the now-playing item started (provider `inserted_at`). */
  startedAt?: number
  /** This row is the live now-playing item, not a finished scrobble. */
  nowPlaying?: boolean
  recordingMbid?: string
  recordingMsid?: string
  source?: SourceId
  image: string
}

export type ProviderFeed = {
  nowPlaying: Track | null
  tracks: Track[]
  playback?: PlaybackState
  nowPlayingSince?: number
  /** The provider says something is playing but the row metadata is missing. */
  nowPlayingPending?: boolean
  /** The now-playing entry outlived its expected end (startedAt + duration +
   * grace) with no scrobble: presumably paused/stopped on the source device.
   * The row is kept, but playback is reported as paused. */
  nowPlayingStale?: boolean
}

export interface MusicProvider {
  id: SourceId
  label: string
  isConfigured(): boolean
  /**
   * Cheap capability check. Used to avoid auto-selecting a provider whose
   * credentials exist but whose API now rejects every call (Last.fm error 33).
   */
  probe?(): Promise<boolean>
  /**
   * Optional realtime hint. The callback must trigger a normal `fetchFeed()`
   * rather than publish provider payloads directly, so REST remains the
   * source of truth for assembly, artwork, and fallback polling.
   */
  subscribe?(onEvent: () => void): () => void
  fetchFeed(): Promise<ProviderFeed>
}

export const MAX_TRACKS = 3

// Last.fm reports `track.getInfo` duration as seconds; ListenBrainz reports
// `duration_ms`. Two formatters, two explicit units, no silent mixing.
export function formatDurationSec(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  const total = Math.floor(seconds)
  return `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, "0")}`
}

export function formatDurationMs(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return formatDurationSec(ms / 1000)
}

// Last.fm's documented unit is milliseconds, but some endpoints/mirrors hand
// back seconds. Anything past 10 000 cannot be a track length in seconds, so
// it is milliseconds; everything else is treated as seconds.
export function formatLastfmDuration(value: number): string | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value >= 10_000 ? formatDurationMs(value) : formatDurationSec(value)
}

export function formatRelativeTime(unixSeconds: number, nowMs: number): string {
  if (!Number.isFinite(unixSeconds)) return "just now"
  const deltaSec = Math.floor((nowMs - unixSeconds * 1000) / 1000)
  if (!Number.isFinite(deltaSec) || deltaSec < 60) return "just now"
  const minutes = Math.floor(deltaSec / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

// Provider payloads use literal placeholder strings for missing metadata.
// They must never reach the widget: rows are suppressed instead of showing
// "Unknown"/"N/A".
const EMPTY_NAMES = new Set(["unknown", "n/a", "na", "null", "undefined", "-", "—"])

export function cleanName(value?: string | null): string | undefined {
  const text = (value ?? "").trim()
  if (!text) return undefined
  if (EMPTY_NAMES.has(text.toLowerCase())) return undefined
  return text
}

export type DisplayField = "duration" | "played" | "plays" | "artist_plays"

export const ALL_DISPLAY_FIELDS: DisplayField[] = ["duration", "played", "plays", "artist_plays"]

let warnedDisplayField = false

export const DEFAULT_DISPLAY_FIELDS: DisplayField[] = ["duration", "played"]
export function parseDisplayFields(raw: string | undefined): Set<DisplayField> {
  if (raw === undefined) return new Set(DEFAULT_DISPLAY_FIELDS)
  const fields = raw.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean)
  const result = new Set<DisplayField>()
  for (const field of fields) {
    if ((ALL_DISPLAY_FIELDS as string[]).includes(field)) {
      result.add(field as DisplayField)
    } else if (!warnedDisplayField) {
      warnedDisplayField = true
      console.warn(`music options: unknown MUSIC_SHOW field "${field}"`)
    }
  }
  return result
}

export function playKey(track: Pick<Track, "artist" | "track">): string {
  const norm = (s: string) => s.toLowerCase().trim().replace(/\s+/g, " ")
  return `${norm(track.artist)}|${norm(track.track)}`
}

// Identity only: no timestamp window. This is what tells a now-playing row
// apart from a scrobble of the same recording versus a replay of an old one.
export function sameRecording(a: Track, b: Track): boolean {
  if (a.recordingMsid && b.recordingMsid && a.recordingMsid === b.recordingMsid) return true
  if (a.recordingMbid && b.recordingMbid && a.recordingMbid === b.recordingMbid) return true
  return playKey(a) === playKey(b)
}

export type NowPlayingResolution = {
  nowPlaying: Track | null
  scrobbled: boolean
}

// ListenBrainz can keep `playing_now: true` for a moment after a scrobble.
// Only clear the live row when a recent scrobble of the same recording was
// listened to at/after the local first-seen time. An older matching scrobble
// is a replay and must not erase the live row.
export function resolveNowPlaying(
  nowPlaying: Track | null,
  recent: Track[],
  firstSeen?: number,
  toleranceSec = 30,
): NowPlayingResolution {
  if (!nowPlaying || firstSeen == null) return { nowPlaying, scrobbled: false }
  for (const track of recent) {
    if (!sameRecording(nowPlaying, track)) continue
    if (track.listenedAt == null) continue
    if (track.listenedAt + toleranceSec >= firstSeen) {
      return { nowPlaying: null, scrobbled: true }
    }
  }
  return { nowPlaying, scrobbled: false }
}

export const NOW_PLAYING_STALE_GRACE_SEC = 120

// ListenBrainz has no pause event: a playing-now entry just sits in Redis
// until it expires or is scrobbled. Once the expected end (start + duration)
// plus grace has passed with no scrobble, the entry is stale — the source
// device presumably paused, stopped, or skipped without scrobbling. Without
// a known duration there is no honest expiry, so the entry is trusted as-is.
export function isNowPlayingStale(
  startedAt: number | undefined,
  durationMs: number | undefined,
  nowSeconds: number,
  graceSec = NOW_PLAYING_STALE_GRACE_SEC,
): boolean {
  if (!startedAt || startedAt <= 0 || !Number.isFinite(startedAt)) return false
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs <= 0) return false
  return nowSeconds > startedAt + durationMs / 1000 + graceSec
}

// Two entries are the same play when they identify the same recording (or the
// same normalized artist/track) and fall inside the dedupe window. A missing
// timestamp on either side counts as the same play so a now-playing row still
// suppresses its recently-scrobbled twin.
export const DEDUPE_WINDOW_SEC = 180

export function samePlay(a: Track, b: Track): boolean {
  if (!sameRecording(a, b)) return false
  if (a.listenedAt != null && b.listenedAt != null) {
    return Math.abs(a.listenedAt - b.listenedAt) <= DEDUPE_WINDOW_SEC
  }
  return true
}

// One display order for every provider: now-playing first, then recent
// scrobbles with the now-playing track removed, capped at MAX_TRACKS. The
// kept list also removes duplicate recent rows, which is what stops a
// multi-scrobbler or importer loop from filling the widget with one play.
export function assembleFeed(
  nowPlaying: Track | null,
  recent: Track[],
  max = MAX_TRACKS,
): Track[] {
  const out: Track[] = []
  if (nowPlaying) out.push(nowPlaying)
  for (const track of recent) {
    if (out.length >= max) break
    if (out.some((kept) => samePlay(kept, track))) continue
    out.push(track)
  }
  return out
}

// Change detector for the poll loop. Artwork paths and optional metadata are
// included because a late-resolved cover must still trigger a publish.
export function feedSignature(
  nowPlaying: Track | null,
  tracks: Track[],
  playback: PlaybackState = "unknown",
  nowPlayingSince?: number,
  nowPlayingPending = false,
  nowPlayingStale = false,
): string {
  const fields = (t: Track) => [
    t.artist,
    t.track,
    t.album ?? "",
    t.image,
    t.duration ?? "",
    t.durationMs ?? "",
    t.playcount ?? "",
    t.artistPlaycount ?? "",
    t.recordingMbid ?? "",
    t.recordingMsid ?? "",
    t.source ?? "",
    t.listenedAt ?? 0,
    t.startedAt ?? 0,
    t.nowPlaying ? 1 : 0,
  ]
  return JSON.stringify({
    nowPlaying: nowPlaying ? fields(nowPlaying) : null,
    tracks: tracks.map(fields),
    playback,
    nowPlayingSince: nowPlayingSince ?? 0,
    nowPlayingPending,
    nowPlayingStale,
  })
}
