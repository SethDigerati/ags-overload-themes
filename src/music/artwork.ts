import { fetch } from "ags/fetch"
import GLib from "gi://GLib?version=2.0"
import { writeFile, exec } from "../util"
import { getJson } from "./http"

export const DATA_DIR = "/tmp/ags/music"

// Pre-blurred placeholder tile: GTK's CSS engine has no backdrop blur and
// ignores `filter:`, so the frosted-glass background is a small SVG whose
// feGaussianBlur librsvg renders offscreen. GTK 4.22+ decodes SVG natively.
// Written once when missing; bump the filename version to force a refresh.
export const BLUR_PLACEHOLDER = `${DATA_DIR}/placeholder_blur_v4.svg`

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
    <circle cx="140" cy="50" r="55" fill="#FFE020" fill-opacity="0.65" />
    <circle cx="50" cy="145" r="50" fill="#E3C30D" fill-opacity="0.55" />

    <!-- Diagonal golden refraction lines that smear across the frosted glass -->
    <line x1="15" y1="30" x2="175" y2="190" stroke="#FFE020" stroke-width="14" stroke-opacity="0.55" stroke-linecap="round" />
    <line x1="50" y1="15" x2="190" y2="155" stroke="#FFE020" stroke-width="8" stroke-opacity="0.45" stroke-linecap="round" />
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

async function fetchItunesCover(artist: string, track: string, album: string): Promise<string> {
  try {
    const query = album && album !== "Unknown" ? `${artist} ${album}` : `${artist} ${track}`
    const data = await getJson<any>(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=1`,
    )
    const url = data?.results?.[0]?.artworkUrl100
    if (url) return String(url).replace("100x100bb", "300x300bb")
  } catch { /* ignore */ }
  return ""
}

async function downloadAndCache(url: string, dest: string): Promise<string> {
  if (!url) return ""
  try {
    const res = await fetch(url)
    if (!res || res.ok === false) return ""
    const bytes = await res.bytes()
    const arr = bytes?.toArray()
    if (arr && arr.length > 1024) {
      writeFile(dest, arr)
      return dest
    }
  } catch (e) {
    console.error("cover download error:", e)
  }
  return ""
}

export type ArtworkRequest = {
  artist: string
  track: string
  album: string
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

// Shared artwork pipeline: cached file -> provider URLs -> Cover Art Archive
// -> iTunes. CAA redirects are followed by libsoup; no custom redirect code.
export async function resolveArtwork(req: ArtworkRequest): Promise<string> {
  const dest = coverPathFor(req.artist, req.track)
  if (isValidImageFile(dest)) return dest

  for (const url of req.urls ?? []) {
    const path = await downloadAndCache(url, dest)
    if (path) return path
  }

  for (const url of caaUrls(req)) {
    const path = await downloadAndCache(url, dest)
    if (path) return path
  }

  const itunesUrl = await fetchItunesCover(req.artist, req.track, req.album)
  if (itunesUrl) {
    const path = await downloadAndCache(itunesUrl, dest)
    if (path) return path
  }

  return ""
}

// One-time migration: remove legacy fixed-name covers and superseded
// placeholder tile versions left by previous versions.
export function cleanupLegacy(): void {
  try {
    const currentTile = BLUR_PLACEHOLDER.slice(BLUR_PLACEHOLDER.lastIndexOf("/") + 1)
    const names = exec(["ls", DATA_DIR]).split("\n").map((n) => n.trim()).filter(Boolean)
    for (const n of names) {
      const staleCover = /^cover_\d\.jpg$/.test(n) || /^cover_\d+_\d+\.jpg$/.test(n)
      const staleTile = /^placeholder_blur_.*\.svg$/.test(n) && n !== currentTile
      if (staleCover || staleTile) {
        try { exec(["rm", "-f", `${DATA_DIR}/${n}`]) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}
