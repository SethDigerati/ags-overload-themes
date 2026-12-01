import { Gtk } from "ags/gtk4"
import { createState, createComputed, type Accessor } from "ags"
import { interval, timeout } from "ags/time"
import { fetch } from "ags/fetch"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { createWebSocketStream, type WebSocketStreamHandle } from "./util"
import { leftColumnWidgets, rightColumnWidgets } from "../config"

// null means "the API does not have this number" and must never render as 0.
type Pct = string | null

type Asset = {
  name: string
  cur: string
  pct1h: Pct
  pct1d: Pct
  pct1w: Pct
  pct1m: Pct
  pct1y: Pct
}

// Display order and the Binance market each row streams from.
const MARKETS: Array<[string, string]> = [
  ["BTCUSDT", "BTC"],
  ["ETHUSDT", "ETH"],
  ["SOLUSDT", "SOL"],
  ["XRPUSDT", "XRP"],
  ["DOGEUSDT", "DOGE"],
  ["ADAUSDT", "ADA"],
]
const SYMBOL_NAME: Record<string, string> = Object.fromEntries(MARKETS.map(([s, n]) => [s, n]))

// Coin ids, in the same order, for the historical 1h/1w/1m/1y columns.
const CG_IDS = ["bitcoin", "ethereum", "solana", "ripple", "dogecoin", "cardano"]

// Column budget for the 399px panel. Widths are measured from Iosevka 10.5pt
// at 96dpi (7px advance per character) rather than estimated, because a
// `widthRequest` is only a MINIMUM -- a label wider than its budget silently
// widens its box and shoves every column to the right of it out of line.
//
//   ASSET_W  32px  longest name "DOGE" = 4ch = 28px
//   PRICE_W  72px  DASH_W 9px + 9ch digits = 9 + 63
//   PCT_W    56px  ARROW_W 14px + 6ch "-12.3%" = 14 + 42
//   32 + 72 + (5 * 56) + (6 * 2) = 396px, inside the 399px container
const ASSET_W = 32
const PRICE_W = 72
const PCT_W = 56
const DASH_W = 9
// U+25B2/U+25BC are absent from Iosevka and fall back to a 14px-wide face,
// while U+2500 comes from Iosevka at 7px. Pinning the gutter to 14px keeps
// the arrow slot identical in all three states, so the percentage text that
// follows always starts at the same x.
const ARROW_W = 14
const ROW_SPACING = 2

// ── REST guard ──
// `ags/fetch` has no request/body timeout (and ignores AbortSignal), so a
// single hung socket would otherwise hold a polling cycle open forever. Each
// request is raced against a GLib deadline; a timeout rejects the wrapper and
// the caller's `.finally()` schedules the next poll. The stale request may
// linger inside libsoup, but it can no longer stall the poll loop.
type RestJson = { ok: boolean; status: number; data: any }
type RestText = { ok: boolean; status: number; text: string }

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

function getText(url: string, ms = 8000): Promise<RestText> {
  return raceTimeout((async () => {
    const res = await fetch(url)
    if (!res.ok) return { ok: false, status: res.status, text: "" }
    return { ok: true, status: res.status, text: await res.text() }
  })(), ms, url)
}

function getJson(url: string, init: any = {}, ms = 12000): Promise<RestJson> {
  return raceTimeout((async () => {
    const res = await fetch(url, init)
    if (!res.ok) return { ok: false, status: res.status, data: null }
    return { ok: true, status: res.status, data: await res.json() }
  })(), ms, url)
}

const countryCurrency: Record<string, string> = {
  US: "USD", IN: "INR", GB: "GBP", JP: "JPY",
  DE: "EUR", FR: "EUR", IT: "EUR", ES: "EUR",
  NL: "EUR", BE: "EUR", PT: "EUR", IE: "EUR",
  AT: "EUR", FI: "EUR", GR: "EUR",
  CA: "CAD", AU: "AUD", CH: "CHF", CN: "CNY",
  KR: "KRW", SG: "SGD", HK: "HKD", TW: "TWD",
  BR: "BRL", MX: "MXN", ZA: "ZAR", SE: "SEK",
  NO: "NOK", NZ: "NZD", RU: "RUB", TR: "TRY",
  AE: "AED", SA: "SAR", TH: "THB", MY: "MYR",
  PH: "PHP", ID: "IDR", VN: "VND", EG: "EGP",
  KE: "KES", TZ: "TZS", UG: "UGX", GH: "GHS",
  MA: "MAD", DZ: "DZD", TN: "TND", QA: "QAR",
  KW: "KWD", OM: "OMR", BH: "BHD", JO: "JOD",
  LB: "LBP", RO: "RON", BG: "BGN", RS: "RSD",
  HR: "HRK", IS: "ISK",
  AR: "ARS", CO: "COP", CL: "CLP", PE: "PEN",
  PL: "PLN", CZ: "CZK", HU: "HUF", DK: "DKK",
  IL: "ILS", PK: "PKR", BD: "BDT", NG: "NGN",
  LT: "EUR", LV: "EUR", EE: "EUR", SK: "EUR",
  SI: "EUR", CY: "EUR", MT: "EUR", LU: "EUR",
}
const currencySymbols: Record<string, string> = {
  USD: "$", INR: "₹", EUR: "€", JPY: "¥",
  GBP: "£", CAD: "C$", AUD: "A$", CHF: "Fr",
  CNY: "¥", KRW: "₩", SGD: "S$", HKD: "HK$",
  TWD: "NT$", BRL: "R$", MXN: "MX$", ZAR: "R",
  SEK: "kr", NOK: "kr", NZD: "NZ$", RUB: "₽",
  TRY: "₺", AED: "د.إ", SAR: "﷼", THB: "฿",
  KES: "KSh", TZS: "TSh", UGX: "USh", GHS: "GH₵",
  MAD: "MAD", DZD: "د.ج", TND: "د.ت", QAR: "ر.ق",
  KWD: "د.ك", OMR: "ر.ع", BHD: "د.ب", JOD: "د.ا",
  LBP: "ل.ل", RON: "lei", BGN: "лв", RSD: "дин",
  HRK: "kn", ISK: "kr",
  ARS: "$", COP: "$", CLP: "$", PEN: "S/",
  PLN: "zł", CZK: "Kč", HUF: "Ft", DKK: "kr",
  ILS: "₪", PKR: "₨", BDT: "৳", NGN: "₦",
}

// Geo lookup for the local FX line. ipinfo's free endpoint answers 429 with a
// JSON/plaintext body, which used to be stored as if it were a country code.
// Only a validated ISO-3166 alpha-2 code is ever cached; otherwise fall back
// to Cloudflare's trace endpoint, then to the machine timezone/locale.
const TZ_COUNTRY: Record<string, string> = {
  "Africa/Nairobi": "KE", "Africa/Dar_es_Salaam": "TZ", "Africa/Kampala": "UG",
  "Africa/Accra": "GH", "Africa/Lagos": "NG", "Africa/Cairo": "EG",
  "Africa/Casablanca": "MA", "Africa/Algiers": "DZ", "Africa/Tunis": "TN",
  "Africa/Johannesburg": "ZA",
  "Asia/Kolkata": "IN", "Asia/Karachi": "PK", "Asia/Dhaka": "BD",
  "Asia/Dubai": "AE", "Asia/Riyadh": "SA", "Asia/Qatar": "QA",
  "Asia/Kuwait": "KW", "Asia/Muscat": "OM", "Asia/Bahrain": "BH",
  "Asia/Amman": "JO", "Asia/Beirut": "LB", "Asia/Bangkok": "TH",
  "Asia/Jakarta": "ID", "Asia/Manila": "PH", "Asia/Ho_Chi_Minh": "VN",
  "Asia/Singapore": "SG", "Asia/Tokyo": "JP", "Asia/Seoul": "KR",
  "Asia/Hong_Kong": "HK", "Asia/Taipei": "TW", "Asia/Shanghai": "CN",
  "Asia/Kuala_Lumpur": "MY",
  "Europe/London": "GB", "Europe/Berlin": "DE", "Europe/Paris": "FR",
  "Europe/Madrid": "ES", "Europe/Rome": "IT", "Europe/Amsterdam": "NL",
  "Europe/Brussels": "BE", "Europe/Lisbon": "PT", "Europe/Dublin": "IE",
  "Europe/Vienna": "AT", "Europe/Helsinki": "FI", "Europe/Athens": "GR",
  "Europe/Warsaw": "PL", "Europe/Prague": "CZ", "Europe/Budapest": "HU",
  "Europe/Copenhagen": "DK", "Europe/Oslo": "NO", "Europe/Stockholm": "SE",
  "Europe/Zurich": "CH", "Europe/Istanbul": "TR", "Europe/Moscow": "RU",
  "America/New_York": "US", "America/Chicago": "US", "America/Denver": "US",
  "America/Los_Angeles": "US", "America/Toronto": "CA", "America/Vancouver": "CA",
  "America/Mexico_City": "MX", "America/Sao_Paulo": "BR",
  "America/Argentina/Buenos_Aires": "AR", "America/Bogota": "CO",
  "America/Santiago": "CL", "America/Lima": "PE",
  "Australia/Sydney": "AU", "Australia/Melbourne": "AU",
  "Australia/Brisbane": "AU", "Australia/Perth": "AU",
  "Pacific/Auckland": "NZ",
}

let locationCountry = ""
let locationResolved = false

function validCountry(raw: unknown): string {
  const code = typeof raw === "string" ? raw.trim().toUpperCase() : ""
  // "XX"/"T1" are Cloudflare's unknown/Tor placeholders, not countries.
  return /^[A-Z]{2}$/.test(code) && code !== "XX" ? code : ""
}

function timezoneCountry(): string {
  let tz = ""
  try { tz = new Intl.DateTimeFormat().resolvedOptions().timeZone ?? "" } catch { /* no ICU */ }
  if (!tz) tz = GLib.getenv("TZ") ?? ""
  return TZ_COUNTRY[tz] ?? ""
}

function localeCountry(): string {
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const raw = GLib.getenv(key) ?? ""
    const m = /[_-]([A-Za-z]{2})(?:[.@]|$)/.exec(raw)
    const code = validCountry(m?.[1])
    if (code) return code
  }
  return ""
}

async function fetchLocation(): Promise<void> {
  if (locationResolved) return // cached for the session; never re-hit a 429

  try {
    const res = await getText("https://ipinfo.io/country", 6000)
    const code = validCountry(res.text)
    if (res.ok && code) { locationCountry = code; locationResolved = true; return }
  } catch { /* try the next source */ }

  try {
    const res = await getText("https://cloudflare.com/cdn-cgi/trace", 6000)
    if (res.ok) {
      const m = /^loc=([A-Za-z]{2})\s*$/m.exec(res.text)
      const code = validCountry(m?.[1])
      if (code) { locationCountry = code; locationResolved = true; return }
    }
  } catch { /* try the next source */ }

  // Timezone is more reliable than LANG (which is often en_US everywhere).
  const guess = timezoneCountry() || localeCountry()
  if (guess) { locationCountry = guess; locationResolved = true }
}

function placeholder(name: string): Asset {
  return { name, cur: "—", pct1h: null, pct1d: null, pct1w: null, pct1m: null, pct1y: null }
}

const [assets, setAssets] = createState<Asset[]>(MARKETS.map(([, n]) => placeholder(n)))
const [live, setLive] = createState(false)
const [hasFrames, setHasFrames] = createState(false)
const [stale, setStale] = createState(true)
const [forex, setForex] = createState("Connecting…")
/** Flips once either the ticker stream or the historical poll lands data. */
export const [marketReady, setMarketReady] = createState(false)

// One accessor per row: a ticker for one symbol re-renders only that row's
// labels instead of rebuilding the whole table several times a second.
const rows: Accessor<Asset>[] = MARKETS.map(([, name]) =>
  createComputed(() => assets().find(a => a.name === name) ?? placeholder(name)),
)

function thousands(int: string): string {
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

// Digits only -- the "$" lives in its own fixed column so every row's dollar
// sign lands on the exact same pixel column. Precision adapts to the 9-digit
// budget: a six-figure BTC price ("118,432") fits, while sub-$100k keeps cents.
function formatPrice(raw: unknown): string {
  const n = typeof raw === "number" ? raw : parseFloat(String(raw))
  if (!Number.isFinite(n) || n < 0) return "—"
  if (n >= 100000) return thousands(n.toFixed(0))
  if (n >= 1000) return thousands(n.toFixed(2))
  if (n >= 1) return n.toFixed(2)
  return n.toFixed(4)
}

// Missing history is NOT zero: CoinGecko sends null for 38/250 coins in the
// 1h/1y buckets. Return null so the cell can render an em dash instead of a
// fabricated 0.0%. The value cell holds 5 characters before "%", so precision
// drops only when the rounded one-decimal form would overflow ("-100.0%").
function fmtPct(raw: unknown): Pct {
  if (raw === null || raw === undefined) return null
  const n = typeof raw === "number" ? raw : parseFloat(String(raw))
  if (!Number.isFinite(n)) return null
  const one = n.toFixed(1)
  return one.length <= 5 ? one : n.toFixed(0)
}

// ── Live prices: Binance ticker stream ──
// Zero API keys, sub-second updates, and no REST polling to rate-limit.

const BINANCE_URL =
  `wss://stream.binance.com:9443/stream?streams=${MARKETS.map(([s]) => `${s.toLowerCase()}@ticker`).join("/")}`

let stream: WebSocketStreamHandle | null = null
let lastFrameAt = 0

function onTicker(raw: string): void {
  let payload: { data?: Record<string, unknown> }
  try { payload = JSON.parse(raw) }
  catch { return } // one malformed frame must not kill the stream

  const d = payload?.data
  if (!d) return
  const name = SYMBOL_NAME[String(d.s)] ?? String(d.s ?? "").replace(/USDT$/, "")
  const idx = assets().findIndex(a => a.name === name)
  if (idx < 0) return

  const next = assets().slice()
  next[idx] = {
    ...next[idx],
    cur: formatPrice(d.c),
    pct1d: fmtPct(d.P),
  }
  setAssets(next)
  lastFrameAt = Date.now()
  if (!hasFrames()) setHasFrames(true)
  if (stale()) setStale(false)
  setMarketReady(true)
}

function startStream(): void {
  stream?.close()
  stream = createWebSocketStream(
    BINANCE_URL,
    onTicker,
    (e) => console.error("market stream:", e?.message ?? e),
    (connected) => setLive(connected),
  )
}

// ── History: CoinGecko, relaxed to 10 minutes with backoff ──

const CG_INTERVAL = 600000
const CG_BACKOFF_MIN = 10000
const CG_BACKOFF_MAX = 600000
const CG_BLOCK_MS = 30 * 60 * 1000

let cgBlockedUntil = 0
let cgBackoff = 0

async function fetchCoinGecko(): Promise<void> {
  if (Date.now() < cgBlockedUntil) return
  const url =
    `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${CG_IDS.join(",")}` +
    `&price_change_percentage=1h,24h,7d,30d,1y&order=market_cap_desc`
  try {
    const res = await getJson(url, { headers: { "User-Agent": "ags-overload-themes/1.0" } })
    if (res.status === 429) {
      cgBlockedUntil = Date.now() + CG_BLOCK_MS
      console.warn("market: coingecko rate limited, pausing for 30min")
      return
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)

    const data = res.data
    if (!Array.isArray(data) || !data.length) return

    const next = assets().slice()
    let changed = false
    for (const entry of data) {
      const i = next.findIndex(a => a.name === String(entry.symbol).toUpperCase())
      if (i < 0) continue
      const prev = next[i]
      next[i] = {
        ...prev,
        // cur and pct1d stay owned by the ticker stream
        pct1h: fmtPct(entry.price_change_percentage_1h_in_currency),
        pct1w: fmtPct(entry.price_change_percentage_7d_in_currency),
        pct1m: fmtPct(entry.price_change_percentage_30d_in_currency),
        pct1y: fmtPct(entry.price_change_percentage_1y_in_currency),
      }
      changed = true
    }
    if (!changed) return
    setAssets(next)
    cgBackoff = 0
    setMarketReady(true)
  } catch (e) {
    cgBackoff = Math.min(cgBackoff ? cgBackoff * 2 : CG_BACKOFF_MIN, CG_BACKOFF_MAX)
    console.error("market: coingecko failed:", e)
  }
}

// ── Forex: fiat rates move too slowly to justify anything tighter ──

async function fetchForex(): Promise<void> {
  try {
    const res = await getJson("https://open.er-api.com/v6/latest/USD", {}, 10000)
    const rates = res.ok ? res.data?.rates : null
    if (!rates || typeof rates !== "object") { setForex("FX unavailable"); return }

    // Never print the USD self-rate, and never repeat a code when the local
    // currency happens to be EUR/JPY.
    const localCode = countryCurrency[locationCountry] || "USD"
    const codes = [...new Set([localCode, "EUR", "JPY"])]
    const parts: string[] = []
    for (const code of codes) {
      if (code === "USD") continue
      const rate = rates[code]
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) continue
      parts.push(`${rate.toFixed(2)} ${currencySymbols[code] || code}`)
    }
    setForex(parts.length > 0 ? `1 USD = ${parts.join(" · ")}` : "FX unavailable")
  } catch (e) {
    console.error("market forex:", e)
    setForex("FX unavailable")
  }
}

// Chained rather than interval-driven, so a failed cycle can back off without
// ever stacking timers on top of the poll period.
let remoteTimer: { cancel(): void } | null = null

async function pollRemote(): Promise<void> {
  await Promise.all([fetchCoinGecko(), fetchForex()])
}

function scheduleRemote(delay: number): void {
  remoteTimer?.cancel()
  remoteTimer = timeout(delay, () => {
    pollRemote()
      .catch((e) => console.error("market poll:", e))
      // Always chain the next cycle, including after a timed-out request.
      .finally(() => scheduleRemote(cgBackoff ? cgBackoff : CG_INTERVAL))
  })
}

function PctHead({ label }: { label: string }) {
  return (
    <box widthRequest={PCT_W} spacing={0}>
      {/* Blank arrow gutter so the header text lines up with the cell values. */}
      <box widthRequest={ARROW_W} />
      <label class="accent" label={label} xalign={0} />
    </box>
  )
}

function PctCell({ val }: { val: Accessor<Pct> }) {
  const text = createComputed(() => {
    const raw = val()
    // A null from the API means "no such measurement", never a zero.
    if (raw === null) return { arrow: "", cls: "gray3", text: "—" }
    const n = parseFloat(raw)
    if (!Number.isFinite(n)) return { arrow: "", cls: "gray3", text: "—" }
    if (n > 0) return { arrow: "▲", cls: "positive", text: `${raw}%` }
    if (n < 0) return {
      arrow: "▼",
      cls: "negative",
      text: `${raw.startsWith("-") ? raw.slice(1) : raw}%`,
    }
    return { arrow: "─", cls: "gray2", text: "0.0%" }
  })

  return (
    <box widthRequest={PCT_W} spacing={0}>
      <label
        class={createComputed(() => text().cls)}
        label={createComputed(() => text().arrow)}
        xalign={0}
        // No max-width-chars here: it would cap the label at one advance (7px)
        // and slice the 14px triangles in half. widthRequest alone is enough --
        // it dominates the narrower U+2500 and exactly fits the wider ones.
        widthRequest={ARROW_W}
      />
      <label
        ellipsize={3}
        maxWidthChars={6}
        class="gray2"
        label={createComputed(() => text().text)}
        xalign={0}
      />
    </box>
  )
}

function AssetRow({ row }: { row: Accessor<Asset> }) {
  return (
    <box widthRequest={399} spacing={ROW_SPACING}>
      <label ellipsize={3} maxWidthChars={4} xalign={0} class="gray2"
        label={createComputed(() => row().name)} widthRequest={ASSET_W} />
      {/* Dedicated fixed-width "$" column, then left-aligned digits directly
          against it. */}
      <box widthRequest={PRICE_W} spacing={0}>
        <label class="price-dash" label="$" widthRequest={DASH_W} xalign={0} />
        <label ellipsize={3} maxWidthChars={9} xalign={0} class="gray2"
          label={createComputed(() => row().cur)} />
      </box>
      <PctCell val={createComputed(() => row().pct1h)} />
      <PctCell val={createComputed(() => row().pct1d)} />
      <PctCell val={createComputed(() => row().pct1w)} />
      <PctCell val={createComputed(() => row().pct1m)} />
      <PctCell val={createComputed(() => row().pct1y)} />
    </box>
  )
}

// LIVE means frames are actually arriving, not merely that the socket is up.
// A connected-but-silent feed goes stale after 15s without a ticker frame.
const streamState = createComputed(() => {
  if (live() && hasFrames() && !stale()) return { text: "● LIVE", cls: "positive" }
  if (hasFrames() || marketReady()) return { text: "○ STALE", cls: "gray3" }
  return { text: "○ OFF", cls: "gray3" }
})

export function MarketBox() {
  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <box>
        <label wrap xalign={0} hexpand class="section-header" label="MARKET" />
        <label
          xalign={1}
          label={createComputed(() => streamState().text)}
          cssClasses={createComputed(() => [streamState().cls])}
        />
      </box>
      <box class="hr-line" />
      <box spacing={ROW_SPACING}>
        <label class="accent" label="ASSET" xalign={0} widthRequest={ASSET_W} />
        <box widthRequest={PRICE_W} spacing={0}>
          <label class="accent" label="PRICE" xalign={0} />
        </box>
        <PctHead label="1h" />
        <PctHead label="1d" />
        <PctHead label="1w" />
        <PctHead label="1m" />
        <PctHead label="1y" />
      </box>
      <box class="hr-line" />
      <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
        {rows.map((row, i) => <AssetRow key={String(i)} row={row} />)}
      </box>
      <box class="hr-line" />
      <label ellipsize={3} maxWidthChars={48} wrap class="gray3" label={createComputed(() => forex())} xalign={0.5} />
    </box>
  )
}

const visible = new Set([...rightColumnWidgets, ...leftColumnWidgets]).has("MarketBox")

if (visible) {
  startStream()
  // Frames normally land every second; 15s of silence means the badge must
  // stop claiming LIVE even if the socket has not noticed the drop yet.
  interval(5000, () => {
    const silent = lastFrameAt === 0 || Date.now() - lastFrameAt > 15000
    if (stale() !== silent) setStale(silent)
  })
  Gio.NetworkMonitor.get_default()?.connect("network-changed", (_m: any, online: boolean) => {
    if (!online) return
    // The stream owns its own reconnect; only the REST side needs nudging.
    fetchLocation()
      .then(() => pollRemote())
      .catch((e) => console.error("market reconnect:", e))
  })
  // Geo-IP is optional context for the forex line and must never gate the
  // price/history fetch, so the two run independently and forex re-renders
  // once the country is known.
  pollRemote().catch((e) => console.error("market init:", e))
  fetchLocation()
    .then(() => fetchForex())
    .catch((e) => console.error("market location:", e))
  scheduleRemote(CG_INTERVAL)
}