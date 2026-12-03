import { Gtk } from "ags/gtk4"
import { createState, createComputed } from "ags"
import { interval } from "ags/time"
import { fetch } from "ags/fetch"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { readFile, writeFile } from "./util"
import { colors, env, intervals } from "../config"
const API_KEY = env.ZENQUOTES_API_KEY || "" // guard:allow

// ZenQuotes keys are a path segment: /api/today/<key>. `?token=` is not part
// of their documented API and was silently ignored on the free endpoint.
const API_URL = API_KEY
  ? `https://zenquotes.io/api/today/${encodeURIComponent(API_KEY)}`
  : "https://zenquotes.io/api/today"

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
// ZenQuotes reports quota/rate-limit failures as regular quote objects.
const NOTICE_RE = /too many requests|rate.?limit|api[\s_-]*key|quota|zenquotes\.io\/key|invalid key/i
const BAD_TEXT_RE = /^\s*(loading|fetching|unknown|n\/a|quote unavailable)\b/i

const CACHE_ROOT = (() => {
  try {
    const dir = GLib.get_user_cache_dir()
    if (dir) return dir
  } catch { /* fall back to /tmp below */ }
  return "/tmp"
})()
const DATA_DIR = `${CACHE_ROOT}/ags/quote`
const CACHE_FILE = `${DATA_DIR}/data.json`

type Quote = {
  text: string
  author: string
  date: string
  fetchedAt: number
}

type Phase = "fetching" | "fresh" | "cached" | "offline" | "unavailable"

const EMPTY_QUOTE: Quote = { text: "", author: "", date: "", fetchedAt: 0 }

function hashStr(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return h.toString(16)
}

function todayLocal(): string {
  try { return GLib.DateTime.new_now_local().format("%Y-%m-%d") ?? "" }
  catch { return "" }
}

function isImageBytes(bytes: Uint8Array | null | undefined): boolean {
  if (!bytes || bytes.length < 500) return false
  // PNG, JPEG, GIF, WEBP -- anything else would only make GTK complain.
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return true
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true
  return false
}

function isValidImageFile(path: string): boolean {
  try {
    if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR)) return false
    const [ok, bytes] = GLib.file_get_contents(path)
    if (!ok || !isImageBytes(bytes as Uint8Array)) {
      if (path.startsWith(DATA_DIR)) {
        try { GLib.unlink(path) } catch { /* ignore */ }
      }
      return false
    }
    return true
  } catch {
    return false
  }
}

// Stable per-author filename: a new author gets a NEW path (forcing both the
// reactive signal and GTK's texture cache to update), a repeated author
// reuses its cached avatar instantly without re-fetching.
function authorImagePath(author: string): string {
  return `${DATA_DIR}/author_${hashStr(author)}.png`
}

// ── REST guard ──
// `ags/fetch` exposes no timeout and ignores AbortSignal, so each request is
// raced against a GLib deadline. A hung socket rejects the wrapper instead of
// pinning `fetchQuote` forever.
function raceTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      if (settled) return GLib.SOURCE_REMOVE
      settled = true
      reject(new Error(`${label}: timeout after ${ms}ms`))
      return GLib.SOURCE_REMOVE
    })
    work.then(
      (value) => {
        if (settled) return
        settled = true
        GLib.source_remove(timer)
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        GLib.source_remove(timer)
        reject(err)
      },
    )
  })
}

function getJson(url: string, ms = 12000): Promise<{ ok: boolean; status: number; data: any }> {
  return raceTimeout((async () => {
    const res = await fetch(url)
    if (!res.ok) return { ok: false, status: res.status, data: null }
    return { ok: true, status: res.status, data: await res.json() }
  })(), ms, url)
}

function getBytes(url: string, ms = 12000): Promise<{ ok: boolean; bytes: Uint8Array | null }> {
  return raceTimeout((async () => {
    const res = await fetch(url)
    if (!res.ok) return { ok: false, bytes: null }
    const bytes = await res.bytes()
    return { ok: true, bytes: bytes ? bytes.toArray() : null }
  })(), ms, url)
}

// Validate q/a/date. Returns null for malformed payloads and for the
// rate-limit/quota notices ZenQuotes sends as if they were quotes.
function parseEntry(raw: any): { text: string; author: string; date: string } | null {
  if (!raw || typeof raw !== "object") return null
  const text = typeof raw.q === "string" ? raw.q.trim() : ""
  const author = typeof raw.a === "string" ? raw.a.trim() : ""
  if (text.length < 8 || text.length > 600) return null
  if (!author || author.length > 120) return null
  if (NOTICE_RE.test(text) || NOTICE_RE.test(author)) return null
  if (BAD_TEXT_RE.test(text) || BAD_TEXT_RE.test(author)) return null
  if (raw.date !== undefined && (typeof raw.date !== "string" || !DATE_RE.test(raw.date))) return null
  return { text, author, date: raw.date ?? todayLocal() }
}

// Write to a sibling temp file and rename, so a crash mid-write cannot leave
// a truncated cache behind. GLib.rename() returns 0 on success.
function writeCache(quote: Quote, image: string): void {
  const payload = JSON.stringify({
    text: quote.text,
    author: quote.author,
    date: quote.date,
    fetchedAt: quote.fetchedAt,
    image,
  })
  const tmp = `${CACHE_FILE}.${Date.now()}-${Math.floor(Math.random() * 1000000)}.tmp`
  try {
    writeFile(tmp, payload)
    if (GLib.rename(tmp, CACHE_FILE) !== 0) throw new Error("rename failed")
  } catch (e) {
    try { GLib.unlink(tmp) } catch { /* ignore */ }
    console.error("quote cache write:", e)
    try { writeFile(CACHE_FILE, payload) } catch { /* cache is best effort */ }
  }
}

// Seed from cache so the panel never flashes a placeholder when a good quote
// is already on disk. A missing/invalid date is accepted as stale, not fresh.
let initialQuote: Quote = { ...EMPTY_QUOTE }
let initialImage = ""
let hadCache = false
try {
  const cached = readFile(CACHE_FILE)
  if (cached) {
    const parsed = JSON.parse(cached)
    const entry = parseEntry({ q: parsed?.text, a: parsed?.author })
    const dateOk = parsed?.date === undefined ||
      (typeof parsed.date === "string" && DATE_RE.test(parsed.date))
    if (entry && dateOk) {
      initialQuote = {
        text: entry.text,
        author: entry.author,
        date: dateOk && typeof parsed.date === "string" ? parsed.date : "",
        fetchedAt: Number(parsed?.fetchedAt) > 0 ? Number(parsed.fetchedAt) : 0,
      }
      hadCache = true
      const own = authorImagePath(entry.author)
      if (isValidImageFile(own)) initialImage = own
      else if (typeof parsed?.image === "string" && isValidImageFile(parsed.image)) {
        initialImage = parsed.image
      }
    }
  }
} catch { /* corrupt cache is ignored, the network path takes over */ }

const [quote, setQuote] = createState(initialQuote)
const [authorImage, setAuthorImage] = createState(initialImage)
const [phase, setPhase] = createState<Phase>(hadCache ? "cached" : "fetching")

async function resolveAuthorImage(author: string, remoteUrl?: string): Promise<string> {
  if (!author) return ""
  const dest = authorImagePath(author)
  if (isValidImageFile(dest)) return dest

  const adopt = (bytes: Uint8Array | null): string => {
    if (!isImageBytes(bytes)) return ""
    try {
      writeFile(dest, bytes as Uint8Array)
      return dest
    } catch (e) {
      console.error("quote avatar write:", e)
      return ""
    }
  }

  // 1. Author image supplied by the API, when there is one.
  if (remoteUrl) {
    try {
      const res = await getBytes(remoteUrl)
      if (res.ok) {
        const path = adopt(res.bytes)
        if (path) return path
      }
    } catch { /* fall through to the initials avatar */ }
  }

  // 2. Fallback to UI-Avatars with the theme accent on dark (#1a1a1a).
  // `ags/fetch` decodes %XX before the request, so keep the name ASCII and
  // use "+" for spaces instead of percent-escaping it (the API accepts both).
  try {
    const safeName = author.normalize("NFKD").replace(/[^\x20-\x7E]/g, "")
      .trim().replace(/\s+/g, "+") || "Author"
    const avatarUrl = `https://ui-avatars.com/api/?name=${safeName}&size=80&background=1a1a1a&color=${colors.yellow.slice(1)}`
    const res = await getBytes(avatarUrl)
    if (res.ok) {
      const path = adopt(res.bytes)
      if (path) return path
    }
  } catch (e) {
    console.error("quote avatar fetch error:", e)
  }

  return ""
}

let inFlight = false
// GIO's get_network_available() can report false on systems with a working
// connection, so only trust explicit network-changed events; default to stale
// (not "offline") when we have no event to go on.
let networkUp = true

async function fetchQuote(): Promise<void> {
  if (inFlight) return
  inFlight = true
  try {
    if (!quote().text) setPhase("fetching")

    const res = await getJson(API_URL)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const raw = Array.isArray(res.data) ? res.data[0] : res.data
    const entry = parseEntry(raw)

    if (!entry) {
      // Rate-limit/quota notice or malformed body: keep the last good quote.
      console.warn("quote: rejected response")
      setPhase(quote().text ? (networkUp ? "cached" : "offline") : "unavailable")
      return
    }

    const next: Quote = { ...entry, fetchedAt: Date.now() }
    const previous = quote()
    const changed = next.text !== previous.text || next.author !== previous.author

    setQuote(next)
    let image = authorImage()
    if (changed) {
      // Never show the previous author's face next to the new quote.
      image = ""
      setAuthorImage("")
    }
    if (!image || !isValidImageFile(image)) image = ""
    writeCache(next, image)
    setPhase("fresh")

    // Avatars resolve after the text so a slow image host cannot delay the
    // quote. Only commit it if the same quote is still on screen.
    if (changed || !image) {
      resolveAuthorImage(next.author, typeof raw?.i === "string" ? raw.i : undefined)
        .then((path) => {
          if (quote().text !== next.text || quote().author !== next.author) return
          setAuthorImage(path)
          if (path) writeCache(next, path)
        })
        .catch((e) => console.error("quote avatar:", e))
    }
  } catch (e) {
    console.error("quote fetch:", e)
    setPhase(quote().text ? (networkUp ? "cached" : "offline") : "unavailable")
  } finally {
    inFlight = false
  }
}

interval(intervals.quote, () => fetchQuote().catch((e) => console.error("quote poll:", e)))
Gio.NetworkMonitor.get_default()?.connect("network-changed", (_m: any, online: boolean) => {
  networkUp = online
  if (online) {
    fetchQuote().catch((e) => console.error("quote poll:", e))
  } else if (quote().text) {
    setPhase("offline")
  }
})
fetchQuote().catch((e) => console.error("quote init:", e))

const quoteText = createComputed(() => {
  if (quote().text) return quote().text
  return phase() === "fetching" ? "Fetching today’s quote…" : "Quote unavailable"
})

// Only claim a cached quote when the fetch path failed; "fresh" is silent.
const statusText = createComputed(() => {
  if (!quote().text) return ""
  switch (phase()) {
    case "fresh": return ""
    case "offline": return "Cached · offline"
    case "fetching": return "Refreshing…"
    default: return "Cached · stale"
  }
})

export function QuoteBox() {
  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label wrap xalign={0} class="section-header" label="QUOTE" />
      <box class="hr-line" />
      <box spacing={8}>
        {/* 84 = 80px avatar + 2px padding on all four sides. Hidden outright
            when there is no avatar yet, so the quote text stays flush left. */}
        <box
          class="cover-frame"
          widthRequest={84}
          heightRequest={84}
          overflow={Gtk.Overflow.HIDDEN}
          halign={Gtk.Align.START}
          valign={Gtk.Align.START}
          visible={createComputed(() => !!authorImage())}
        >
          <image
            class="cover-art"
            file={createComputed(() => authorImage())}
            pixelSize={80}
            halign={Gtk.Align.CENTER}
            valign={Gtk.Align.CENTER}
          />
        </box>
        <label wrap maxWidthChars={40} class="gray1" label={quoteText} xalign={0} hexpand valign={Gtk.Align.CENTER} />
      </box>
      <label
        wrap
        ellipsize={3}
        maxWidthChars={40}
        class="quote-author"
        label={createComputed(() => (quote().author ? `~${quote().author}~` : ""))}
        visible={createComputed(() => !!quote().author)}
        xalign={0}
      />
      <box spacing={6}>
        <label class="gray3" xalign={0} hexpand label={statusText} />
        <label class="gray3" xalign={1} label="via ZenQuotes.io" />
      </box>
    </box>
  )
}
