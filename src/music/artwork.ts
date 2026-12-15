import GLib from "gi://GLib?version=2.0"
import { colors } from "../../config"
import { writeFile } from "../util"
import { httpGet, httpGetJson, queryString } from "./http"

export const DATA_DIR = "/tmp/ags/music"

// Pre-blurred placeholder tile: GTK's CSS engine has no backdrop blur and
// ignores `filter:`, so the frosted-glass background is a small SVG whose
// feGaussianBlur librsvg renders offscreen. GTK 4.22+ decodes SVG natively.
// Written once when missing; bump the filename version to force a refresh.
export const BLUR_PLACEHOLDER = `${DATA_DIR}/placeholder_blur_v5_${hashStr(colors.yellow)}.svg`

export function ensureBlurPlaceholder(): void {
  try {
    if (GLib.file_test(BLUR_PLACEHOLDER, GLib.FileTest.IS_REGULAR)) return
    writeFile(BLUR_PLACEHOLDER, `<svg width="200" height="200" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <filter id="intense-blur" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="16" />
    </filter>
  </defs>
  <!-- Translucent frosted glass tint (transparent background, no black/blue) -->
  <rect width="200" height="200" fill="#FFFFFF" fill-opacity="0.05" />

  <g filter="url(#intense-blur)">
    <!-- Soft frosted white light blooms -->
    <circle cx="45" cy="45" r="50" fill="#FFFFFF" fill-opacity="0.45" />
    <circle cx="155" cy="155" r="55" fill="#FFFFFF" fill-opacity="0.30" />

    <!-- Theme gold blooms -->
    <circle cx="140" cy="50" r="55" fill="${colors.yellow}" fill-opacity="0.65" />
    <circle cx="50" cy="145" r="50" fill="${colors.yellow}" fill-opacity="0.55" />

    <!-- Diagonal golden refraction lines that smear across the frosted glass -->
    <line x1="15" y1="30" x2="175" y2="190" stroke="${colors.yellow}" stroke-width="14" stroke-opacity="0.55" stroke-linecap="round" />
    <line x1="50" y1="15" x2="190" y2="155" stroke="${colors.yellow}" stroke-width="8" stroke-opacity="0.45" stroke-linecap="round" />
    <line x1="15" y1="95" x2="115" y2="195" stroke="#FFFFFF" stroke-width="8" stroke-opacity="0.35" stroke-linecap="round" />
  </g>
</svg>`)
  } catch (e) {
    console.error("blur placeholder:", e)
  }
}

export function hashStr(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(16)
}

export function isValidImageFile(path: string): boolean {
  try {
    if (!GLib.file_test(path, GLib.FileTest.IS_REGULAR)) return false
    const [ok, bytes] = GLib.file_get_contents(path)
    if (!ok || !bytes || bytes.length < 1024) {
      try { GLib.unlink(path) } catch { /* ignore */ }
      return false
    }
    return true
  } catch {
    return false
  }
}

// Stable per-track filename: a new song gets a NEW path (the file currently
// on screen is never overwritten), a repeated song reuses its cached file.
export function coverPathFor(artist: string, track: string): string {
  return `${DATA_DIR}/cover_${hashStr(`${artist}|${track}`)}.jpg`
}

// Negative cache: an art-less track is polled every few minutes, and without
// this retried iTunes/CAA on each poll. TTL keeps a transient outage from
// disabling artwork for the rest of the session.
const artMisses = new Map<string, number>()
const ART_MISS_TTL_MS = 30 * 60 * 1000

function canRetryArt(dest: string): boolean {
  const missedAt = artMisses.get(dest)
  if (missedAt === undefined) return true
  if (Date.now() - missedAt < ART_MISS_TTL_MS) return false
  artMisses.delete(dest)
  return true
}

// Lowercase, strip accents and punctuation, collapse spaces. Parenthetical
// version tags are intentionally NOT stripped: "Creep (Acoustic)" is a
// different recording from "Creep" and must not supply the requested cover.
function normalized(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

type ItunesResult = {
  artistName?: string
  trackName?: string
  collectionName?: string
  artworkUrl100?: string
}

async function searchItunes(term: string, limit: number): Promise<ItunesResult[]> {
  const url = `https://itunes.apple.com/search?${queryString({ term, entity: "song", limit })}`
  const res = await httpGetJson<{ results?: ItunesResult[] }>(url)
  return res.ok ? res.data?.results ?? [] : []
}

function upscaleArtwork(url: string): string {
  return url.replace("100x100bb", "300x300bb")
}

// iTunes is the last-resort source, so it must not return another song's
// cover. Search artist+track first and require both names to match exactly
// after normalization; only fall back to the album query when the result is
// from the requested release (same normalized album title).
async function fetchItunesCover(
  artist: string,
  track: string,
  album: string,
): Promise<string> {
  try {
    const wantArtist = normalized(artist)
    const wantTrack = normalized(track)
    if (!wantArtist || !wantTrack) return ""

    const songs = await searchItunes(`${artist} ${track}`, 8)
    const exact = songs.find(
      (r) =>
        normalized(r.artistName ?? "") === wantArtist &&
        normalized(r.trackName ?? "") === wantTrack &&
        Boolean(r.artworkUrl100),
    )
    if (exact?.artworkUrl100) return upscaleArtwork(exact.artworkUrl100)

    const wantAlbum = normalized(album)
    if (!wantAlbum) return ""
    const release = await searchItunes(`${artist} ${album}`, 8)
    const sameRelease = release.find(
      (r) =>
        normalized(r.artistName ?? "") === wantArtist &&
        normalized(r.collectionName ?? "") === wantAlbum &&
        Boolean(r.artworkUrl100),
    )
    return sameRelease?.artworkUrl100 ? upscaleArtwork(sameRelease.artworkUrl100) : ""
  } catch { /* ignore */ }
  return ""
}

async function downloadAndCache(url: string, dest: string): Promise<string> {
  if (!url) return ""
  try {
    // Binary fetch goes through Soup as well: an iTunes artwork URL can carry
    // escaped path segments, which `ags/fetch` would mangle into a 400.
    const res = await httpGet(url)
    if (!res.ok || !res.bytes || res.bytes.length <= 1024) return ""
    writeFile(dest, res.bytes)
    return dest
  } catch (e) {
    console.error("cover download error:", e)
  }
  return ""
}

export type ArtworkRequest = {
  artist: string
  track: string
  album?: string
  urls?: string[]
  caaId?: number
  caaReleaseMbid?: string
  releaseMbid?: string
}

function caaUrls(req: ArtworkRequest): string[] {
  const urls: string[] = []
  if (req.caaId && req.caaReleaseMbid) {
    urls.push(`https://coverartarchive.org/release/${req.caaReleaseMbid}/${req.caaId}-250.jpg`)
  }
  if (req.releaseMbid) {
    urls.push(`https://coverartarchive.org/release/${req.releaseMbid}/front-250`)
  }
  return urls
}

// Shared artwork pipeline: cached file -> Cover Art Archive -> provider URLs
// -> verified iTunes lookup. CAA is first because it is release-scoped, so it
// cannot drift to a different recording the way a plain text search can.
// CAA redirects are followed by libsoup; no custom redirect code.
export async function resolveArtwork(req: ArtworkRequest): Promise<string> {
  const dest = coverPathFor(req.artist, req.track)
  if (isValidImageFile(dest)) return dest
  if (!canRetryArt(dest)) return ""

  for (const url of caaUrls(req)) {
    const path = await downloadAndCache(url, dest)
    if (path) return path
  }

  for (const url of req.urls ?? []) {
    const path = await downloadAndCache(url, dest)
    if (path) return path
  }

  const itunesUrl = await fetchItunesCover(req.artist, req.track, req.album ?? "")
  if (itunesUrl) {
    const path = await downloadAndCache(itunesUrl, dest)
    if (path) return path
  }

  artMisses.set(dest, Date.now())
  return ""
}

// One-time migration: remove legacy fixed-name covers and superseded
// placeholder tile versions left by previous versions. In-process directory
// scan + unlink: this runs synchronously at startup, and forking `ls`/`rm`
// per stale file put subprocess latency on the first-paint path.
export function cleanupLegacy(): void {
  try {
    const currentTile = BLUR_PLACEHOLDER.slice(BLUR_PLACEHOLDER.lastIndexOf("/") + 1)
    const dir = GLib.Dir.open(DATA_DIR, 0)
    if (!dir) return
    try {
      let name = dir.read_name()
      while (name !== null) {
        if (name !== "." && name !== "..") {
          const staleCover = /^cover_\d\.jpg$/.test(name) || /^cover_\d+_\d+\.jpg$/.test(name)
          const staleTile = /^placeholder_blur_.*\.svg$/.test(name) && name !== currentTile
          if (staleCover || staleTile) {
            try { GLib.unlink(`${DATA_DIR}/${name}`) } catch { /* ignore */ }
          }
        }
        name = dir.read_name()
      }
    } finally { dir.close() }
  } catch { /* ignore */ }
}
