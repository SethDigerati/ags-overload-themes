import { Gtk } from "ags/gtk4"
import { createState, createComputed, For } from "ags"
import { interval } from "ags/time"
import { fetch } from "ags/fetch"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { env, intervals } from "../config"

const API_KEY = env.NEWS_API_KEY || "" // guard:allow
const API_SOURCE = "FreeNewsApi.io"

type Article = { id: string; title: string; source: string; time: string }
type NewsState = {
  groups: Record<string, Article[]>
  error: string | null
  loaded: boolean
}

const categoryMap: Record<string, string> = {
  tech: "technology",
  science: "science",
  space: "space",
  climate: "environment",
}

const labels: Record<string, string> = {
  tech: "TECH",
  science: "SCIENCE",
  space: "SPACE",
  climate: "CLIMATE",
}

const categories = Object.keys(categoryMap)

function emptyGroups(): Record<string, Article[]> {
  const groups: Record<string, Article[]> = {}
  for (const cat of categories) groups[cat] = []
  return groups
}

// Importing this module must not touch the network: NewsBox is not mounted in
// either column, so the fetch loop only starts from start()/the component.
const [newsData, setNewsData] = createState<NewsState>({
  groups: emptyGroups(),
  error: null,
  loaded: false,
})

// Ready signal for the column Reveal cascade: loaded flips on the first
// successful category, the first error, or the missing-key early exit.
export const newsReady = createComputed(() => newsData().loaded)

let started = false
let paused = false // 401/403: retrying cannot help, keep the error visible
let blockedUntil = 0 // 429: back off for an hour
let warned = false
let catIdx = 0
const NEWS_BLOCK_MS = 60 * 60 * 1000

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

// Invalid or missing timestamps are omitted; never render "NaN:NaN".
function fmtTime(iso: string): string {
  if (!iso) return ""
  const d = new Date(iso.includes("T") ? iso : iso.replace(" ", "T"))
  if (Number.isNaN(d.getTime())) return ""
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function articleId(raw: any): string {
  const uuid = typeof raw?.uuid === "string" ? raw.uuid.trim() : ""
  if (uuid) return uuid
  const url = typeof raw?.url === "string" ? raw.url.trim() : ""
  if (url) return `url:${url}`
  return `title:${String(raw?.title ?? "").trim()}`
}

// Missing title → drop the article (no "N/A" placeholder). Missing publisher
// or date is allowed and simply omitted by the renderer.
function toArticle(raw: any): Article | null {
  const title = typeof raw?.title === "string" ? raw.title.trim() : ""
  if (!title || /^(n\/a|unknown|null|undefined)$/i.test(title)) return null
  const source = typeof raw?.publisher === "string" ? raw.publisher.trim() : ""
  const publishedAt = typeof raw?.published_at === "string" ? raw.published_at : ""
  return { id: articleId(raw), title, source, time: fmtTime(publishedAt) }
}

function publishError(message: string): void {
  const current = newsData()
  setNewsData({ ...current, error: message, loaded: true })
}

function clearError(groups: Record<string, Article[]>): void {
  setNewsData({ groups, error: null, loaded: true })
}

type RenderItem =
  | { type: "header"; label: string }
  | { type: "article"; source: string; time: string; title: string }

// Global dedupe by id (uuid/url/title) across categories: the same story can
// appear under more than one topic and must only be listed once.
const items = createComputed(() => {
  const groups = newsData().groups
  const seen = new Set<string>()
  const result: RenderItem[] = []
  for (const cat of categories) {
    const fresh: Article[] = []
    for (const article of groups[cat] ?? []) {
      if (seen.has(article.id)) continue
      seen.add(article.id)
      fresh.push(article)
    }
    if (!fresh.length) continue
    result.push({ type: "header", label: `── ${labels[cat] || cat.toUpperCase()} ──` })
    for (const article of fresh) {
      result.push({
        type: "article",
        source: article.source,
        time: article.time,
        title: article.title,
      })
    }
  }
  return result
})

const statusText = createComputed(() => {
  const state = newsData()
  if (state.error) return `⚠ ${state.error}`
  const unique = new Set<string>()
  for (const cat of categories) for (const a of state.groups[cat] ?? []) unique.add(a.id)
  if (unique.size > 0) return ""
  return state.loaded ? "No headlines available" : "… Checking sources"
})

async function fetchCategory(cat: string): Promise<void> {
  if (!API_KEY || paused) return
  if (Date.now() < blockedUntil) return
  try {
    const topic = categoryMap[cat]
    const res = await fetch(
      `https://api.freenewsapi.io/v1/news?language=en&topic=${topic}&page_size=2`,
      { headers: { "x-api-key": API_KEY } },
    )

    if (res.status === 401 || res.status === 403) {
      paused = true
      publishError("News API key rejected")
      if (!warned) {
        warned = true
        console.warn(`news: FreeNewsApi returned ${res.status}; fetching disabled until restart`)
      }
      return
    }
    if (res.status === 429) {
      blockedUntil = Date.now() + NEWS_BLOCK_MS
      publishError("News quota exceeded")
      if (!warned) {
        warned = true
        console.warn("news: FreeNewsApi quota exceeded (429). Pausing for 1 hour.")
      }
      return
    }
    if (!res.ok) {
      publishError(`News unavailable (HTTP ${res.status})`)
      console.error(`news ${cat}: HTTP ${res.status}`)
      return
    }

    let data: any
    try {
      data = await res.json()
    } catch {
      publishError("News feed unreadable")
      console.error(`news ${cat}: invalid JSON`)
      return
    }
    if (data?.error) {
      publishError("News feed error")
      console.error(`news ${cat}:`, data.error)
      return
    }

    const rawArticles = Array.isArray(data?.data) ? data.data : []
    const articles: Article[] = []
    for (const raw of rawArticles) {
      const article = toArticle(raw)
      if (article) articles.push(article)
      if (articles.length >= 2) break
    }

    const current = newsData()
    const groups = { ...current.groups, [cat]: articles }
    // A successful category clears a stale transient error, but the 401/429
    // paths return before this point so their message is never blanked.
    clearError(groups)
  } catch (e) {
    console.error(`news ${cat}:`, e)
    publishError("News unavailable")
  }
}

function fetchNext(): Promise<void> {
  if (!API_KEY || paused) return Promise.resolve()
  if (Date.now() < blockedUntil) return Promise.resolve()
  const cat = categories[catIdx % categories.length]
  catIdx++
  return fetchCategory(cat)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      resolve()
      return GLib.SOURCE_REMOVE
    })
  })
}

async function initAll(): Promise<void> {
  for (const cat of categories) {
    if (paused || !API_KEY) return
    await fetchCategory(cat)
    await delay(1500)
  }
}

/** Mount hook: starts timers and the first fetch. Idempotent. */
export function start(): void {
  if (started) return
  started = true

  if (!API_KEY) {
    publishError("News API key missing")
    console.warn("news: NEWS_API_KEY missing; news stays idle")
    return
  }

  initAll().catch((e) => console.error("news init:", e))
  interval(intervals.news, () => {
    fetchNext().catch((e) => console.error("news poll:", e))
  })
  Gio.NetworkMonitor.get_default()?.connect(
    "network-changed",
    (_m: any, online: boolean) => {
      if (!online) {
        publishError("Offline")
        return
      }
      fetchNext().catch((e) => console.error("news poll:", e))
    },
  )
}

export function NewsBox() {
  start()
  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label wrap xalign={0} class="section-header" label="NEWS" />
      <box class="hr-line" />
      <label wrap ellipsize={3} maxWidthChars={30} class="white" label={`SOURCE : ${API_SOURCE}`} xalign={0} />
      <label
        wrap
        ellipsize={3}
        maxWidthChars={40}
        class="white"
        xalign={0}
        visible={createComputed(() => statusText() !== "")}
        label={createComputed(() => statusText())}
      />
      <For each={items}>
        {(item) =>
          item.type === "header"
            ? <label wrap ellipsize={3} maxWidthChars={30} class="accent" xalign={0.5} label={item.label} />
            : <box orientation={Gtk.Orientation.VERTICAL}>
                {item.source || item.time ? (
                  <box>
                    {item.source ? (
                      <label xalign={0} maxWidthChars={50} useMarkup class="white" label={`<b>[${esc(item.source)}]</b>`} />
                    ) : null}
                    <box hexpand valign={Gtk.Align.CENTER} class="hr-inline" />
                    {item.time ? <label ellipsize={3} maxWidthChars={8} class="white" label={`[${item.time}]`} /> : null}
                  </box>
                ) : null}
                <label wrap maxWidthChars={50} class="white" xalign={0} label={item.title} />
              </box>
        }
      </For>
    </box>
  )
}
