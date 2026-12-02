import { Gtk } from "ags/gtk4"
import { createState, createComputed, For } from "ags"
import { interval } from "ags/time"
import { fetch } from "ags/fetch"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { env, projectRoot, intervals } from "../config"
import { readFile, writeFile, execAsyncRaw } from "./util"

const API_KEY = env.WEATHER_API_KEY || "" // guard:allow
const ICON_DIR = `${projectRoot}/assets/icons/`
const LOCATION_CACHE = `${GLib.get_user_cache_dir()}/ags/weather/location.json`
// Older builds wrote the location to tmpfs, so it vanished on reboot. Keep
// reading that path once, then migrate it into the XDG cache above.
const LEGACY_LOCATION_CACHE = "/tmp/ags/weather/location.json"
const REQUEST_TIMEOUT_MS = 20_000
// Long enough to collapse the startup burst, short enough that a reconnect
// after a failed lookup still retries promptly.
const LOCATION_REFRESH_COOLDOWN_MS = 5_000
const STALE_AFTER_MS = 30 * 60_000

const CARDINALS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
                   "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
const ARROWS = ["↑", "↗", "→", "↘", "↓", "↙", "←", "↖"]

// ── Units ───────────────────────────────────────────────────────────────
// WEATHER_UNITS selects the OWM unit system. Anything unrecognised falls back
// to metric rather than silently producing Kelvin.
type Units = "metric" | "imperial" | "standard"

type UnitSpec = {
  temp: string
  wind: string
  windFactor: number       // API wind unit → displayed wind unit
  visibility: string
  visibilityFactor: number // metres → displayed visibility unit
}

const UNIT_SPECS: Record<Units, UnitSpec> = {
  metric: { temp: "°C", wind: "km/h", windFactor: 3.6, visibility: "km", visibilityFactor: 0.001 },
  imperial: { temp: "°F", wind: "mph", windFactor: 1, visibility: "mi", visibilityFactor: 1 / 1609.344 },
  // OWM standard is Kelvin + m/s; the widget renders that wind in km/h so the
  // only displayed wind units are the documented km/h and mph. Precipitation
  // is always mm in every system.
  standard: { temp: "K", wind: "km/h", windFactor: 3.6, visibility: "km", visibilityFactor: 0.001 },
}

function parseUnits(value: string | undefined): Units {
  const v = String(value ?? "").trim().toLowerCase()
  return v === "imperial" || v === "standard" ? v : "metric"
}

const UNITS = parseUnits(env.WEATHER_UNITS)
const U = UNIT_SPECS[UNITS]

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

const EMPTY_LABELS = new Set(["n/a", "na", "unknown", "none", "null", "undefined"])

function titleCase(value: string): string {
  const text = value.replace(/\b\w/g, (c) => c.toUpperCase()).trim()
  // Never let an API placeholder become rendered text.
  return EMPTY_LABELS.has(text.toLowerCase()) ? "" : text
}

// ── Location cache ──────────────────────────────────────────────────────
function readLocationCache(path: string): { city: string; country: string; lat: string; lon: string } | null {
  try {
    const raw = readFile(path)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (data && data.lat && data.lon) {
      return {
        city: providerCity(data.city),
        country: resolveCountry(data.country),
        lat: String(data.lat),
        lon: String(data.lon),
      }
    }
  } catch { /* ignore corrupt cache */ }
  return null
}

function loadCachedLocation(): { city: string; country: string; lat: string; lon: string } | null {
  const current = readLocationCache(LOCATION_CACHE)
  if (current) return current

  const legacy = readLocationCache(LEGACY_LOCATION_CACHE)
  if (legacy) {
    try {
      writeFile(LOCATION_CACHE, JSON.stringify(legacy))
      console.log("weather: migrated location cache to XDG")
    } catch (e) { console.error("weather cache migration:", e) }
  }
  return legacy
}

// An explicit city name pinned in .env. WEATHER_NAME is the preferred alias;
// WEATHER_CITY is still honoured because that is what older configs set.
//
// Placeholder values are normalised away to "" so callers can treat "" as "no
// real city pinned":
//   "Custom"  - legacy sentinel this file itself writes when only lat/lon are
//               pinned, so reading it back must not look like a city.
//   "Default" - the literal value carried in shipped .env templates. It is not
//               a place name, and geocoding it would both fail and suppress
//               OWM's municipality refinement for the live city.
const PIN_SENTINELS = new Set(["custom", "default"])

function pinnedCity(): string {
  const v = (env.WEATHER_NAME || env.WEATHER_CITY || "").trim()
  return PIN_SENTINELS.has(v.toLowerCase()) ? "" : v
}

function hasPinnedCoords(): boolean {
  return !!(String(env.WEATHER_LAT ?? "").trim() && String(env.WEATHER_LON ?? "").trim())
}

// `ags/fetch` parses URLs as unescaped, so send spaces as "+" instead of the
// "%20" that GLib would turn back into a literal space in the query.
function cityQuery(city: string): string {
  return encodeURIComponent(city).replace(/%20/g, "+")
}

// Every geo-IP provider and OWM itself report the country as an ISO 3166-1
// alpha-2 code ("KE"), which reads badly in the header. Expand it to a full
// name via Intl so the widget shows "Nairobi, Kenya". Values that are already
// full names pass straight through untouched.
function resolveCountry(value: unknown): string {
  const raw = String(value ?? "").trim()
  if (!raw) return ""
  // Only alpha-2 codes need expanding; nothing else is a code.
  if (!/^[A-Za-z]{2}$/.test(raw)) return raw
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(raw.toUpperCase())
    // Verified on this runtime (gjs 1.90.1): an unrecognised code resolves to
    // the literal string "Unknown Region" rather than echoing the code back.
    // Reject it (and any other echo) so the header never reads
    // "Nairobi, Unknown Region" or "Nairobi, KE".
    if (!name || name.length <= 2 || name === "Unknown Region") return ""
    return name
  } catch {
    return ""
  }
}

// Geocoder results carry both a municipality and a state/region. Join them
// only when the region adds information, so Narok does not become
// "Narok, Narok County" while a ward still reads "Olulunga, Narok County".
function joinPlace(name: unknown, region: unknown): string {
  const n = String(name ?? "").trim()
  const r = String(region ?? "").trim()
  if (!n) return r
  if (!r) return n
  const nl = n.toLowerCase()
  const rl = r.toLowerCase()
  if (rl === nl || rl.startsWith(`${nl} `)) return n
  return `${n}, ${r}`
}

function placeText(place: { city: string; country: string }): string {
  if (place.city && place.country) return `${place.city}, ${place.country}`
  return place.city || place.country || "—"
}

// A cache entry may only stand in for a pinned city when it was produced by
// resolving that same pin. Otherwise it is geo-IP residue for another town.
function cacheMatchesPin(cachedCity: string, pinned: string): boolean {
  const c = cachedCity.trim().toLowerCase()
  const p = pinned.trim().toLowerCase()
  return !!p && (c === p || c.startsWith(`${p},`))
}

// Precedence, matching .env.template: explicit WEATHER_LAT/LON (which "skips
// both geo-IP and geocoding") wins, then a pinned WEATHER_NAME/WEATHER_CITY
// (geocoded and never overridden by geo-IP), then auto-detection.
function seedLocation(): { city: string; country: string } {
  const pinned = pinnedCity()
  const cached = loadCachedLocation()
  if (hasPinnedCoords()) {
    return { city: pinned || "Custom", country: "" }
  }
  if (pinned) {
    if (cached && cacheMatchesPin(cached.city, pinned)) {
      return { city: cached.city || pinned, country: cached.country }
    }
    // Seed the name so the header never flashes a placeholder while the
    // geocoder runs.
    return { city: pinned, country: "" }
  }
  return cached ? { city: cached.city, country: cached.country } : { city: "Locating…", country: "" }
}

function seedLatLon(): { lat: string; lon: string } {
  if (hasPinnedCoords()) {
    return { lat: String(env.WEATHER_LAT).trim(), lon: String(env.WEATHER_LON).trim() }
  }
  const pinned = pinnedCity()
  const cached = loadCachedLocation()
  if (cached && (!pinned || cacheMatchesPin(cached.city, pinned))) {
    return { lat: cached.lat, lon: cached.lon }
  }
  return { lat: "", lon: "" }
}

const [location, setLocation] = createState(seedLocation())
const [latLon, setLatLon] = createState(seedLatLon())
export const [weatherReady, setWeatherReady] = createState(false)

// Null means "no value yet", never a fabricated number. The UI hides rows whose
// values are null instead of printing a placeholder.
type WeatherState = {
  temp: number | null
  feelsLike: number | null
  tempMin: number | null
  tempMax: number | null
  todayMin: number | null
  todayMax: number | null
  humidity: number | null
  pressure: number | null
  description: string
  windSpeed: number | null
  windDeg: number | null
  visibility: number | null // metres, as OWM always reports it
  precipitation: number | null // mm, as OWM always reports it
  pop: number | null
  icon: string | null
  observedAt: number | null // unix seconds from the API's dt
  timezone: number | null // city.timezone, seconds east of UTC
  status: "loading" | "ok" | "error"
}

const [weather, setWeather] = createState<WeatherState>({
  temp: null, feelsLike: null, tempMin: null, tempMax: null,
  todayMin: null, todayMax: null,
  humidity: null, pressure: null, description: "",
  windSpeed: null, windDeg: null,
  visibility: null, precipitation: null, pop: null,
  icon: null, observedAt: null, timezone: null,
  status: "loading",
})

type ForecastDay = {
  key: string
  day: string
  partial: boolean
  desc: string
  tempMin: number | null
  tempMax: number | null
  humidity: number | null
  wind: number | null
  precip: number
  pop: number | null
}

const [forecast, setForecast] = createState<ForecastDay[]>([])
const [forecastStatus, setForecastStatus] = createState<"loading" | "ok" | "error">("loading")

// A clock tick re-evaluates the moon phase, the observation freshness and the
// stale marker. Without it the widget would freeze all three until a reload.
const [clock, setClock] = createState(Date.now())
interval(60_000, () => setClock(Date.now()))

function mapWeatherIcon(code: number, isDay: boolean): string {
  const suffix = isDay ? "day" : "night"
  if (code >= 200 && code < 300) {
    if (code <= 202 || code >= 230) return "heavyrainandthunder"
    return "rainandthunder"
  }
  if (code >= 300 && code < 400) return "lightrain"
  if (code >= 500 && code < 600) {
    if (code <= 504) return code < 502 ? "rain" : "heavyrain"
    if (code === 511) return "sleet"
    if (code <= 522) return code < 522 ? `rainshowers_${suffix}` : `heavyrainshowers_${suffix}`
    return `rainshowers_${suffix}`
  }
  if (code >= 600 && code < 700) {
    if (code <= 602) return code < 601 ? "lightsnow" : code < 602 ? "snow" : "heavysnow"
    if (code <= 616) return "sleet"
    return code < 622 ? `snowshowers_${suffix}` : `heavysnowshowers_${suffix}`
  }
  if (code >= 700 && code < 800) return "fog"
  if (code === 800) return `clearsky_${suffix}`
  if (code >= 801 && code < 900) {
    if (code <= 802) return `partlycloudy_${suffix}`
    return "cloudy"
  }
  return "clearsky_day"
}

const moon = createComputed(() => {
  const phases = [
    { name: "New Moon", icon: "\u{1F311}" }, { name: "Waxing Crescent", icon: "\u{1F312}" },
    { name: "First Quarter", icon: "\u{1F313}" }, { name: "Waxing Gibbous", icon: "\u{1F314}" },
    { name: "Full Moon", icon: "\u{1F315}" }, { name: "Waning Gibbous", icon: "\u{1F316}" },
    { name: "Last Quarter", icon: "\u{1F317}" }, { name: "Waning Crescent", icon: "\u{1F318}" },
  ]
  const knownNewMoon = 947182440
  const lunarCycle = 29.53058867 * 86400
  const idx = Math.round(((clock() / 1000 - knownNewMoon) / lunarCycle % 1) * 8)
  return phases[((idx % 8) + 8) % 8]
})

// OWM's geocoder and reverse geocoder answer with arrays; every other endpoint
// here answers with objects. Rejecting anything not starting with "{" silently
// broke both geocoders.
async function safeJson(res: any): Promise<any> {
  if (!res || res.ok === false) return null
  try {
    const text = await res.text()
    const trimmed = text.trim()
    if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

// gnim's fetch has no timeout option, so race every request against a timer.
// The loser is ignored; the caller always settles.
function fetchJson(url: string, init?: any): Promise<any> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      console.error("weather: request timed out:", url.split("?")[0])
      resolve(null)
    }, REQUEST_TIMEOUT_MS)
    fetch(url, init)
      .then((res) => safeJson(res))
      .then((value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      })
      .catch((e) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        console.error("weather: request failed:", e)
        resolve(null)
      })
  })
}

function persistLocation(city: string, country: string, lat: string, lon: string) {
  setLocation({ city, country })
  setLatLon({ lat, lon })
  try {
    writeFile(LOCATION_CACHE, JSON.stringify({ city, country, lat, lon }))
  } catch (e) { console.error("weather cache write:", e) }
}

// ── Where-am-i / GeoClue ───────────────────────────────────────────────
// GeoClue's where-am-i is the only "the system knows where I am" source that
// needs no extra service, so try it first. It is not installed on every system
// (it is a hard dependency of nothing here), so every path is allowed to miss
// and we fall through to the next tier.
const WHERE_AM_I = [
  "/usr/lib/geoclue-2.0/demos/where-am-i",
  "/usr/libexec/geoclue-2.0/demos/where-am-i",
  "where-am-i",
]

async function tryGeoclue(): Promise<{ lat: string; lon: string } | null> {
  for (const bin of WHERE_AM_I) {
    // execAsyncRaw resolves {ok:false} rather than throwing when the binary is
    // missing, so a missing candidate is just another miss.
    const { ok, out } = await execAsyncRaw([bin, "-t", "4", "-a", "4"])
    if (!ok || !out) continue
    const latM = out.match(/Latitude:\s*(-?[\d.]+)/i)
    const lonM = out.match(/Longitude:\s*(-?[\d.]+)/i)
    if (latM?.[1] && lonM?.[1]) return { lat: latM[1], lon: lonM[1] }
  }
  return null
}

// ── Connected Wi-Fi BSSID ───────────────────────────────────────────────
// nmcli (NetworkManager) is the better source because it enumerates
// *neighbouring* APs, but it is absent on wpa_supplicant/iwd systems and a raw
// scan needs CAP_NET_ADMIN, so in practice this yields the one AP we are
// currently joined to.
async function connectedBssids(): Promise<Array<{ macAddress: string; signalStrength?: number }>> {
  const aps: Array<{ macAddress: string; signalStrength?: number }> = []

  const nmcli = await execAsyncRaw([
    "nmcli", "-t", "-f", "BSSID,SIGNAL", "dev", "wifi", "list",
  ])
  if (nmcli.ok && nmcli.out) {
    for (const line of nmcli.out.split("\n")) {
      // nmcli -t escapes the colons inside a MAC as "\:"
      const m = line.trim().match(/^([0-9a-f]{2}(?::[0-9a-f]{2}){5}):(-?\d+)/i)
      if (m) {
        aps.push({ macAddress: m[1].toLowerCase(), signalStrength: Number(m[2]) })
        if (aps.length >= 8) break
      }
    }
    if (aps.length) return aps
  }

  const iface = env.WLAN_INTERFACE || "wlan0"
  const link = await execAsyncRaw(["iw", "dev", iface, "link"])
  if (!link.ok) return aps
  const bssid = link.out.match(/Connected to ([0-9a-f:]{17})/i)
  const sig = link.out.match(/signal:\s*(-?\d+)/i)
  if (bssid?.[1]) {
    aps.push({
      macAddress: bssid[1].toLowerCase(),
      signalStrength: sig?.[1] ? Number(sig[1]) : undefined,
    })
  }
  return aps
}

// ── BeaconDB (the open successor to Mozilla Location Service) ──────────
//
// Important: when BeaconDB does not recognise the submitted BSSIDs it does NOT
// fail. It answers 200 with `"fallback": "ipf"` and an IP-derived position that
// is typically tens of kilometres off. Accepting that would print a confident
// "located via Wi-Fi" line while having silently performed the very IP lookup
// this tier exists to avoid, so reject it explicitly.
const BEACONDB_MIN_ACCURACY = 2000   // metres

async function tryWifiPositioning(): Promise<{ lat: string; lon: string } | null> {
  const aps = await connectedBssids()
  if (!aps.length) {
    console.log("weather: no Wi-Fi BSSIDs available for positioning")
    return null
  }
  const data = await fetchJson("https://beacondb.net/v1/geolocate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wifiAccessPoints: aps }),
  })
  if (!data?.location?.lat || !data?.location?.lng) return null

  const bssids = aps.map((a) => a.macAddress).join(" ")
  if (data.fallback === "ipf") {
    console.log("weather: BeaconDB does not know these BSSIDs, ignoring its IP fallback:", bssids)
    return null
  }
  if (typeof data.accuracy === "number" && data.accuracy > BEACONDB_MIN_ACCURACY) {
    console.log("weather: BeaconDB accuracy", data.accuracy, "m is too coarse, rejecting")
    return null
  }
  console.log("weather: BeaconDB matched", bssids, "accuracy", data.accuracy, "m")
  return { lat: String(data.location.lat), lon: String(data.location.lng) }
}

// ── Reverse geocoding: coordinates → the town you are actually in ───────
//
// Use api-bdc.io rather than api.bigdatacloud.net: the latter answers HTTP 307
// redirecting to the former, and `ags/fetch` does not follow redirects (nor does
// Soup.Session, and the wrapper does not even populate response headers), so the
// canonical host would simply fail.
//
// Note on Kenyan addresses: BigDataCloud's `city` is often a ward or estate
// (Narok's resolves to "Olulunga") while `principalSubdivision` is the town the
// user actually means. Pinning WEATHER_NAME remains the deterministic fix.
async function reverseGeocode(
  lat: string, lon: string,
): Promise<{ city: string; country: string } | null> {
  const data = await fetchJson(
    `https://api-bdc.io/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}` +
    `&longitude=${encodeURIComponent(lon)}&localityLanguage=en`,
  )
  if (data?.countryName) {
    const city = data.city || data.locality || data.principalSubdivision
    if (city) return { city, country: data.countryName }
  }

  // OWM's own reverse geocoder as a fallback; it also hands back a refined
  // municipality name for free. It answers with an array, which safeJson now
  // accepts.
  const owm = await fetchJson(
    `https://api.openweathermap.org/geo/1.0/reverse?lat=${lat}&lon=${lon}&limit=1&appid=${API_KEY}`,
  )
  const hit = Array.isArray(owm) ? owm[0] : null
  if (hit?.name) {
    return {
      city: joinPlace(hit.name, hit.state),
      country: resolveCountry(hit.country),
    }
  }
  return null
}

function providerCity(...values: unknown[]): string {
  for (const value of values) {
    const city = String(value ?? "").trim()
    if (city && !EMPTY_LABELS.has(city.toLowerCase())) return city
  }
  return ""
}

// Active location detection. Returns true when usable coordinates are set
// (including from the disk cache), false only when every applicable tier failed.
//
// Order matters. Precedence is documented in .env.template: explicit
// WEATHER_LAT/LON skips geocoding and geo-IP entirely, then a pinned city is
// resolved through OWM's geocoder and is never replaced by geo-IP, then the
// automatic tiers run. Geo-IP goes last because Kenyan cellular/fiber CGNAT
// routes through regional hubs: a subscriber in Narok is routinely reported as
// a Safaricom hub in Nairobi.
async function fetchLocation(): Promise<boolean> {
  const pinned = pinnedCity()

  // Tier 0: explicit coordinates from .env. Highest precedence and the only
  // tier that documents skipping geocoding.
  if (hasPinnedCoords()) {
    const lat = String(env.WEATHER_LAT).trim()
    const lon = String(env.WEATHER_LON).trim()
    console.log("weather: using manual override location", lat, lon)
    persistLocation(pinned || "Custom", "", lat, lon)
    return true
  }

  // Tier 1: .env city name. A matching cache is authoritative and avoids a
  // network round trip on every startup. Otherwise resolve through OWM's
  // geocoder, which answers with `[{ name, state, country, lat, lon }]`.
  // A pinned city is authoritative: if the geocoder fails, the current-weather
  // call below resolves the same city by name rather than falling back to the
  // ISP's hub via geo-IP.
  if (pinned) {
    const cached = loadCachedLocation()
    if (cached && cacheMatchesPin(cached.city, pinned)) {
      console.log("weather: using cached coordinates for pinned city", pinned)
      persistLocation(cached.city || pinned, cached.country, cached.lat, cached.lon)
      return true
    }

    console.log("weather: resolving .env city via OWM geocoder", pinned)
    const q = cityQuery(pinned)
    const data = await fetchJson(
      `https://api.openweathermap.org/geo/1.0/direct?q=${q}&limit=1&appid=${API_KEY}`,
    )
    // OWM geocoding answers with an array of matches; data[0] is its best hit.
    const hit = Array.isArray(data) ? data[0] : null
    const lat = num(hit?.lat)
    const lon = num(hit?.lon)
    if (lat !== null && lon !== null) {
      const country = resolveCountry(hit.country)
      const city = joinPlace(hit.name ?? pinned, hit.state) || pinned
      console.log("weather: got location (OWM geocoder)", city, country)
      persistLocation(city, country, String(lat), String(lon))
      return true
    }

    console.error("weather: pinned city geocoder failed; using city query fallback")
    setLocation({ city: pinned, country: "" })
    return false
  }

  // Tier 2: GeoClue's where-am-i — the desktop location daemon, when present.
  // It reports real coordinates rather than a CGNAT exit point, so it can
  // resolve a subscriber that geo-IP pins to a hub hundreds of km away.
  const geoclue = await tryGeoclue()
  if (geoclue) {
    console.log("weather: got coords from GeoClue", geoclue.lat, geoclue.lon)
    const place = await reverseGeocode(geoclue.lat, geoclue.lon)
    if (place) {
      console.log("weather: got location (GeoClue)", place.city, place.country)
      persistLocation(place.city, place.country, geoclue.lat, geoclue.lon)
      return true
    }
    console.log("weather: GeoClue coords did not reverse-geocode, falling through")
  }

  // Tier 3: Wi-Fi BSSID triangulation via BeaconDB.
  const wifi = await tryWifiPositioning()
  if (wifi) {
    console.log("weather: got coords from Wi-Fi BeaconDB", wifi.lat, wifi.lon)
    const place = await reverseGeocode(wifi.lat, wifi.lon)
    if (place) {
      console.log("weather: got location (Wi-Fi BeaconDB)", place.city, place.country)
      persistLocation(place.city, place.country, wifi.lat, wifi.lon)
      return true
    }
    console.log("weather: BeaconDB coords did not reverse-geocode, falling through")
  }

  // Tier 4: ipwho.is — terminates on the city a Kenyan ISP actually serves
  // more reliably than the commercial databases, and does not 429 anonymous
  // callers. country_code is the ISO code; country is the full name.
  console.log("weather: fetching location from ipwho.is")
  const ipwho = await fetchJson("https://ipwho.is/")
  if (ipwho?.success !== false && ipwho?.latitude && ipwho?.longitude) {
    const country = resolveCountry(ipwho.country_code || ipwho.country)
    const city = providerCity(ipwho.city, ipwho.region)
    console.log("weather: got location (ipwho.is)", city, country)
    persistLocation(city, country, String(ipwho.latitude), String(ipwho.longitude))
    return true
  }
  console.log("weather: ipwho.is failed, trying fallback")

  // Tier 5: ip-api.com — plain HTTP, generous quota, good Kenyan city coverage.
  console.log("weather: fetching location from ip-api.com")
  const ipapi = await fetchJson("http://ip-api.com/json/")
  if (ipapi?.status === "success" && ipapi?.latitude && ipapi?.longitude) {
    const country = resolveCountry(ipapi.countryCode || ipapi.country)
    const city = providerCity(ipapi.city, ipapi.regionName)
    console.log("weather: got location (ip-api.com)", city, country)
    persistLocation(city, country, String(ipapi.latitude), String(ipapi.longitude))
    return true
  }
  console.log("weather: ip-api.com failed, trying fallback")

  // Tier 6: ipapi.co — generous free tier.
  console.log("weather: fetching location from ipapi.co")
  const ipapico = await fetchJson("https://ipapi.co/json/")
  if (ipapico?.latitude && ipapico?.longitude) {
    const country = resolveCountry(ipapico.country_code || ipapico.country_name)
    const city = providerCity(ipapico.city, ipapico.region)
    console.log("weather: got location (ipapi.co)", city, country)
    persistLocation(city, country, String(ipapico.latitude), String(ipapico.longitude))
    return true
  }
  console.log("weather: ipapi.co failed, trying fallback")

  // Tier 7: freeipapi (note: canonical host is free.freeipapi.com)
  console.log("weather: fetching location from freeipapi")
  const freeip = await fetchJson("https://free.freeipapi.com/api/v1/json")
  if (freeip?.latitude && freeip?.longitude) {
    const country = resolveCountry(freeip.country_code || freeip.countryName)
    const city = providerCity(freeip.cityName, freeip.regionName)
    console.log("weather: got location (freeipapi)", city, country)
    persistLocation(city, country, String(freeip.latitude), String(freeip.longitude))
    return true
  }
  console.log("weather: freeipapi failed, trying fallback")

  // Tier 8: ipinfo.io — most likely to be rate-limited, so it goes last.
  console.log("weather: fetching location from ipinfo")
  const ipinfo = await fetchJson("https://ipinfo.io/json")
  if (ipinfo?.city && ipinfo?.loc) {
    const [lat, lon] = String(ipinfo.loc).split(",")
    if (lat && lon) {
      const country = resolveCountry(ipinfo.country_code || ipinfo.country)
      console.log("weather: got location (ipinfo)", ipinfo.city, country, ipinfo.loc)
      persistLocation(providerCity(ipinfo.city), country, lat.trim(), lon.trim())
      return true
    }
  }
  console.log("weather: ipinfo failed, trying fallback")

  // Tier 9: last known disk cache — the only non-network fallback. An older
  // cache may hold a bare country code, so normalise it on the way out.
  const cached = loadCachedLocation()
  if (cached) {
    console.log("weather: using cached location", cached.city, cached.lat, cached.lon)
    setLocation({ city: cached.city, country: cached.country })
    setLatLon({ lat: cached.lat, lon: cached.lon })
    return true
  }
  console.error("weather: all location tiers failed")
  setLocation({ city: "Location unavailable", country: "" })
  return false
}

// When a pinned city has no coordinates yet, OWM's current and forecast
// responses still carry them. Cache the first pair we see so later polls can
// use the normal lat/lon endpoints.
function adoptCoordinates(coord: any, city: string, country: string) {
  if (latLon().lat) return
  const lat = num(coord?.lat)
  const lon = num(coord?.lon)
  if (lat === null || lon === null) return
  const resolvedCity = city || pinnedCity() || "Custom"
  const resolvedCountry = resolveCountry(country) || location().country
  console.log("weather: coordinates resolved from city lookup", lat, lon)
  persistLocation(resolvedCity, resolvedCountry, String(lat), String(lon))
}

async function fetchWeather() {
  if (!API_KEY) {
    setWeather({ ...weather(), status: "error", description: "Weather unavailable — no API key" })
    return
  }
  const { lat, lon } = latLon()
  const pinned = pinnedCity()
  const usingCity = !lat && !!pinned
  if (!lat && !pinned) { console.log("weather: no latLon, skipping fetch"); return }
  const url = usingCity
    ? `https://api.openweathermap.org/data/2.5/weather?q=${cityQuery(pinned)}` +
      `&appid=${API_KEY}&units=${UNITS}`
    : `https://api.openweathermap.org/data/2.5/weather?lat=${encodeURIComponent(lat)}` +
      `&lon=${encodeURIComponent(lon)}&appid=${API_KEY}&units=${UNITS}`
  if (usingCity) console.log("weather: fetching current weather by pinned city", pinned)
  else console.log("weather: fetching weather for", lat, lon)
  const data = await fetchJson(url)
  if (!data || Array.isArray(data) || Number(data.cod) !== 200) {
    console.error("weather: empty/invalid current response", data?.cod, data?.message)
    // Keep the last good observation visible; the footer marks it stale.
    if (weather().temp === null) {
      setWeather({ ...weather(), status: "error", description: "Weather unavailable — retrying" })
    }
    return
  }

  if (usingCity) adoptCoordinates(data.coord, location().city || pinned, data.sys?.country)

  // OpenWeatherMap returns the exact meteorological municipality in
  // data.name and the ISO code in data.sys.country, which is more precise
  // than any IP-geolocation guess. Adopt it unless the user pinned a city by
  // hand.
  if (data.name && !pinnedCity()) {
    const country = resolveCountry(data.sys?.country) || location().country
    if (data.name !== location().city || country !== location().country) {
      console.log("weather: location synced from OWM", data.name, country)
      setLocation({ city: data.name, country })
    }
  }

  const main = data.main ?? {}
  const w = Array.isArray(data.weather) ? data.weather[0] : null
  const speed = num(data.wind?.speed)
  const rain = num(data.rain?.["1h"]) ?? num(data.rain?.["3h"]) ?? 0
  const iconCode = num(w?.id)
  console.log("weather: got data", main.temp, w?.description)

  // Refresh every field on every poll. An earlier early-return keyed on rounded
  // temperature + description left humidity, wind, pressure, visibility,
  // precipitation, min/max and the observation timestamp frozen for hours.
  setWeather({
    ...weather(),
    status: "ok",
    temp: num(main.temp),
    feelsLike: num(main.feels_like),
    tempMin: num(main.temp_min),
    tempMax: num(main.temp_max),
    humidity: num(main.humidity),
    pressure: num(main.pressure),
    description: titleCase(String(w?.description ?? w?.main ?? "")),
    windSpeed: speed === null ? null : speed * U.windFactor,
    windDeg: num(data.wind?.deg),
    visibility: num(data.visibility),
    precipitation: rain,
    icon: iconCode === null ? weather().icon
      : mapWeatherIcon(iconCode, String(w?.icon ?? "01d").endsWith("d")),
    observedAt: num(data.dt),
    timezone: num(data.timezone),
  })
  setWeatherReady(true)
}

// Forecast grouping keys must be local dates, not UTC dates: a 21:00 UTC
// observation in Nairobi belongs to the next local day. OWM supplies the
// city's fixed offset in city.timezone (seconds east of UTC).
function localDayKey(ts: number, tz: number): string {
  const d = new Date((ts + tz) * 1000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function dayLabel(key: string): string {
  const [y, m, d] = key.split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en", {
    weekday: "short",
    timeZone: "UTC",
  })
}

function buildForecastDay(key: string, items: any[], tz: number, partial: boolean): ForecastDay {
  let min = Infinity
  let max = -Infinity
  let humSum = 0
  let humN = 0
  let windSum = 0
  let windN = 0
  let precip = 0
  let pop = 0
  let popSeen = false
  let best: any = null
  let bestDistance = Infinity

  for (const item of items) {
    const main = item?.main ?? {}
    const temp = num(main.temp)
    const lo = num(main.temp_min) ?? temp
    const hi = num(main.temp_max) ?? temp
    if (lo !== null) min = Math.min(min, lo)
    if (hi !== null) max = Math.max(max, hi)

    const humidity = num(main.humidity)
    if (humidity !== null) { humSum += humidity; humN++ }

    const wind = num(item?.wind?.speed)
    if (wind !== null) { windSum += wind; windN++ }

    precip += num(item?.rain?.["3h"]) ?? num(item?.rain?.["1h"]) ?? 0
    const probability = num(item?.pop)
    if (probability !== null) { popSeen = true; pop = Math.max(pop, probability) }

    // Pick the description nearest local noon so it describes the day rather
    // than an arbitrary pre-dawn slot. `dt_txt` is UTC and cannot be used.
    const dt = num(item?.dt)
    if (dt !== null) {
      const hour = ((((dt + tz) / 3600) % 24) + 24) % 24
      const distance = Math.abs(hour - 12)
      if (distance < bestDistance) { bestDistance = distance; best = item }
    }
  }

  const representative = best ?? items[0]
  const wx = representative?.weather?.[0]
  return {
    key,
    day: dayLabel(key),
    partial,
    desc: titleCase(String(wx?.description ?? wx?.main ?? "")) || "—",
    tempMin: min === Infinity ? null : min,
    tempMax: max === -Infinity ? null : max,
    humidity: humN ? Math.round(humSum / humN) : null,
    wind: windN ? (windSum / windN) * U.windFactor : null,
    precip: Math.round(precip * 10) / 10,
    pop: popSeen ? Math.round(pop * 100) : null,
  }
}

function forecastRange(items: any[]): { min: number | null; max: number | null } {
  let min = Infinity
  let max = -Infinity
  for (const item of items) {
    const temp = num(item?.main?.temp)
    const lo = num(item?.main?.temp_min) ?? temp
    const hi = num(item?.main?.temp_max) ?? temp
    if (lo !== null) min = Math.min(min, lo)
    if (hi !== null) max = Math.max(max, hi)
  }
  return { min: min === Infinity ? null : min, max: max === -Infinity ? null : max }
}

async function fetchForecast() {
  if (!API_KEY) { setForecastStatus("error"); return }
  const { lat, lon } = latLon()
  const pinned = pinnedCity()
  const usingCity = !lat && !!pinned
  if (!lat && !pinned) { console.log("weather: no latLon for forecast"); return }
  const url = usingCity
    ? `https://api.openweathermap.org/data/2.5/forecast?q=${cityQuery(pinned)}` +
      `&appid=${API_KEY}&units=${UNITS}`
    : `https://api.openweathermap.org/data/2.5/forecast?lat=${encodeURIComponent(lat)}` +
      `&lon=${encodeURIComponent(lon)}&appid=${API_KEY}&units=${UNITS}`
  console.log(usingCity ? "weather: fetching forecast by pinned city" : "weather: fetching forecast")
  const data = await fetchJson(url)
  if (!data || !Array.isArray(data.list) || !data.list.length) {
    console.error("weather: forecast no list", data?.cod, data?.message)
    if (forecast().length === 0) setForecastStatus("error")
    return
  }

  if (usingCity) adoptCoordinates(data.city?.coord, location().city || pinned, data.city?.country)

  const tz = num(data.city?.timezone) ?? weather().timezone
    ?? -new Date().getTimezoneOffset() * 60

  const buckets = new Map<string, any[]>()
  for (const item of data.list) {
    const dt = num(item?.dt)
    if (dt === null) continue
    const key = localDayKey(dt, tz)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(item)
    else buckets.set(key, [item])
  }
  const ordered = [...buckets.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  if (!ordered.length) {
    console.error("weather: forecast grouped to no days")
    setForecastStatus("error")
    return
  }

  // Today's real range feeds the TEMP row when the current observation reports
  // identical min/max, and today's first probability feeds the ODDS row.
  const today = forecastRange(ordered[0][1])
  const todayPop = num(ordered[0][1][0]?.pop)
  setWeather({
    ...weather(),
    todayMin: today.min,
    todayMax: today.max,
    pop: todayPop === null ? null : Math.round(todayPop * 100),
  })

  // The first bucket is the in-progress local day at the start of the window.
  // Render only complete days (8 three-hour slots) so no row shows a half day.
  // If four complete days precede the horizon's final partial day, keep that
  // fifth row instead of dropping it or mislabelling it as complete.
  const firstComplete = ordered[0][1].length >= 8
  const candidates = firstComplete ? ordered : ordered.slice(1)
  const days: ForecastDay[] = []
  for (let i = 0; i < candidates.length && days.length < 5; i++) {
    const [key, items] = candidates[i]
    const last = i === candidates.length - 1
    // Every bucket except the horizon's last one is fully covered. Counting
    // eight slots is only meaningful for the boundary bucket: local-day
    // grouping is fixed-offset, so an interior day normally has eight but a
    // DST edge can legitimately have seven.
    const complete = items.length >= 8 || !last
    if (!complete) {
      if (days.length === 4) days.push(buildForecastDay(key, items, tz, true))
      break
    }
    days.push(buildForecastDay(key, items, tz, false))
  }

  if (!days.length) {
    console.error("weather: no complete forecast days available")
    setForecastStatus("error")
    return
  }
  // Always replace the array: humidity, wind, precipitation and icons must
  // refresh even when the day names and ranges are unchanged.
  setForecast(days)
  setForecastStatus("ok")
  setWeatherReady(true)
}

// ── Polling ─────────────────────────────────────────────────────────────
// `refreshLocation` exists because latLon may be pre-seeded from disk, which
// makes `!latLon().lat` false even though the cached position is old. Callers
// that need live detection pass true.
//
// A single in-flight update is shared by every caller. Startup otherwise fired
// three location refreshes nearly simultaneously (explicit init, the interval's
// immediate tick and the NetworkMonitor event), each racing the others.
let updateInFlight: Promise<void> | null = null
let activeRefresh = false
let queuedRefresh = false
let lastLocationRefresh = 0

// A failed poll should recover on its own, not wait for the ten-minute
// interval. Back off so a genuinely offline host does not hammer OWM.
const RETRY_BASE_MS = 60_000
const RETRY_MAX_MS = 5 * 60_000
let retryTimer: any = null
let retryDelay = RETRY_BASE_MS

function clearRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  retryDelay = RETRY_BASE_MS
}

function scheduleRetry(): void {
  if (retryTimer) return
  const delay = retryDelay
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
  console.log("weather: retrying in", Math.round(delay / 1000), "s")
  retryTimer = setTimeout(() => {
    retryTimer = null
    updateWeather(!latLon().lat).catch((e) => console.error("weather retry:", e))
  }, delay)
}

async function updateWeather(refreshLocation = false): Promise<void> {
  if (updateInFlight) {
    // If the running update already includes location detection, a second
    // forced request would only repeat it.
    if (refreshLocation && !activeRefresh) queuedRefresh = true
    return updateInFlight
  }

  activeRefresh = refreshLocation || !latLon().lat

  updateInFlight = (async () => {
    const recentlyRefreshed = lastLocationRefresh > 0
      && Date.now() - lastLocationRefresh < LOCATION_REFRESH_COOLDOWN_MS
    let locate = refreshLocation
    if (locate && recentlyRefreshed) {
      console.log("weather: location was just refreshed, reusing it")
      locate = false
    }
    // With no coordinates at all, detection is the only useful work. Skip it
    // when a detection attempt just failed, so a burst of startup callers does
    // not turn into a burst of geocoder requests.
    if (!latLon().lat && !recentlyRefreshed) locate = true

    if (locate) {
      lastLocationRefresh = Date.now()
      await fetchLocation()
    }

    if (!latLon().lat && !pinnedCity()) {
      const current = weather()
      if (current.temp === null) {
        setWeather({ ...current, status: "error", description: "Weather unavailable — retrying" })
      }
      if (forecast().length === 0) setForecastStatus("error")
      console.error("weather: no coordinates and no pinned city, skipping fetch")
      return
    }

    await Promise.all([fetchWeather(), fetchForecast()])
  })()

  try {
    await updateInFlight
  } finally {
    updateInFlight = null
    activeRefresh = false
    if (queuedRefresh) {
      queuedRefresh = false
      updateWeather(true).catch((e) => console.error("weather refresh:", e))
    } else if (API_KEY && (weather().status === "error" || forecastStatus() === "error")) {
      scheduleRetry()
    } else {
      clearRetry()
    }
  }
}

interval(intervals.weather, () => { updateWeather(false).catch((e) => console.error("weather poll:", e)) })
Gio.NetworkMonitor.get_default()?.connect("network-changed", (_m: any, online: boolean) => {
  if (!online) return
  // A reconnect is exactly when the cached coordinates are most likely stale,
  // so always re-query active location.
  console.log("weather: network reconnect, forcing location refresh")
  updateWeather(true).catch((e) => console.error("weather reconnect:", e))
})
updateWeather(true).catch((e) => console.error("weather location init:", e))

// ── Display helpers ─────────────────────────────────────────────────────
function tempText(value: number | null): string {
  return value === null ? "" : `${Math.round(value)}${U.temp}`
}

function rangeFor(min: number | null, max: number | null): string | null {
  if (min === null || max === null || Math.round(min) === Math.round(max)) return null
  return `${Math.round(min)}-${Math.round(max)}${U.temp}`
}

function tempRangeText(): string {
  const w = weather()
  // Current min == max is common and rendered a degenerate "28-28°C". Fall
  // back to today's forecast range, then to feels-like.
  return rangeFor(w.tempMin, w.tempMax)
    ?? rangeFor(w.todayMin, w.todayMax)
    ?? (w.feelsLike === null ? "" : `Feels ${tempText(w.feelsLike)}`)
}

function descriptionText(): string {
  const w = weather()
  if (w.description) return w.description
  return w.status === "error" ? "Weather unavailable — retrying" : ""
}

function windDirText(): string {
  const deg = weather().windDeg
  if (deg === null) return ""
  const normalized = ((deg % 360) + 360) % 360
  return `${ARROWS[Math.round(normalized / 45) % 8]} ${CARDINALS[Math.round(normalized / 22.5) % 16]}`
}

function visibilityText(): string {
  const metres = weather().visibility
  if (metres === null) return ""
  return `${(metres * U.visibilityFactor).toFixed(1)} ${U.visibility}`
}

function observedText(): string {
  const w = weather()
  if (w.observedAt === null) return "Not updated yet"
  // Observation time in the city's own timezone, not the fetch time and not
  // this machine's timezone.
  const tz = w.timezone ?? -new Date().getTimezoneOffset() * 60
  const local = new Date((w.observedAt + tz) * 1000)
  const stamp = `${pad2(local.getUTCHours())}:${pad2(local.getUTCMinutes())}`
  const stale = clock() - w.observedAt * 1000 > STALE_AFTER_MS
  return `Observed ${stamp}${stale ? " · stale" : ""}`
}

export function WeatherBox() {
  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label wrap xalign={0} class="section-header" label="WEATHER" />
      <box class="hr-line" />
      {/* Row 1: active location, full width */}
      <box>
        <label
          ellipsize={3}
          maxWidthChars={50}
          wrap
          class="gray1"
          hexpand
          xalign={0}
          label={createComputed(() => placeText(location()))}
        />
      </box>

      {/* Row 2: conditions on the left, moon phase on the right */}
      <box>
        <label
          ellipsize={3}
          maxWidthChars={24}
          wrap
          xalign={0}
          hexpand
          class="weather-desc"
          label={createComputed(descriptionText)}
        />
        <label
          ellipsize={3}
          maxWidthChars={20}
          class="gray2 moon-name"
          valign={Gtk.Align.CENTER}
          label={createComputed(() => moon().name)}
        />
        <label
          ellipsize={3}
          maxWidthChars={3}
          class="moon-icon"
          valign={Gtk.Align.CENTER}
          label={createComputed(() => moon().icon)}
        />
      </box>
      <box visible={createComputed(() => weather().temp !== null)}>
        <box class="weather-row">
          <image class="weather-icon" marginStart={10} file={createComputed(() => `${ICON_DIR}${weather().icon ?? "clearsky_day"}.png`)} pixelSize={100} />
          <label maxWidthChars={8} class="weather-temp" label={createComputed(() => tempText(weather().temp))} xalign={0} />
        </box>
          <box marginStart={15} orientation={Gtk.Orientation.VERTICAL}>
          <box visible={createComputed(() => tempRangeText() !== "")}>
            <label class="accent" label="TEMP: " />
            <label ellipsize={3} maxWidthChars={15} label={createComputed(tempRangeText)} />
          </box>
          <box visible={createComputed(() => weather().precipitation !== null)}>
            <label class="accent" label="PRECIPITATION: " />
            <label ellipsize={3} maxWidthChars={10} label={createComputed(() => `${(weather().precipitation ?? 0).toFixed(1)} mm`)} />
            <label hexpand />
            <box visible={createComputed(() => weather().pop !== null)}>
              <label class="accent" label="ODDS: " />
              <label ellipsize={3} maxWidthChars={6} label={createComputed(() => `${Math.round(weather().pop ?? 0)}%`)} />
            </box>
          </box>
          <box visible={createComputed(() => weather().humidity !== null)}>
            <label class="accent" label="HUMIDITY: " />
            <label ellipsize={3} maxWidthChars={6} label={createComputed(() => `${weather().humidity ?? 0}%`)} />
          </box>
          <box visible={createComputed(() => weather().pressure !== null)}>
            <label class="accent" label="PRESSURE: " />
            <label ellipsize={3} maxWidthChars={10} label={createComputed(() => `${weather().pressure ?? 0} hPa`)} />
          </box>
          <box visible={createComputed(() => weather().windSpeed !== null)}>
            <label class="accent" label="WINDS: " />
            <label ellipsize={3} maxWidthChars={10} label={createComputed(() => `${(weather().windSpeed ?? 0).toFixed(1)} ${U.wind}`)} />
            <label hexpand />
            <box visible={createComputed(() => weather().windDeg !== null)}>
              <label class="accent" label="DIRECTION: " />
              <label ellipsize={3} maxWidthChars={10} label={createComputed(windDirText)} />
            </box>
          </box>
          <box visible={createComputed(() => weather().visibility !== null)}>
            <label class="accent" label="VISIBILITY: " />
            <label ellipsize={3} maxWidthChars={10} label={createComputed(visibilityText)} />
          </box>
        </box>
      </box>
      <box orientation={Gtk.Orientation.VERTICAL}>
        <label wrap xalign={0} class="section-header" label="5-DAY FORECAST" />
        <box class="hr-line" />
        <box class="forecast-header">
          <label class="accent" label="Day" widthRequest={50} xalign={0} />
          <label class="accent weather-col" label="Weather" widthRequest={100} xalign={0} />
          <label class="accent temp-col" label="Temp" widthRequest={55} xalign={0} />
          <label class="accent hmd-col" label="Hmd" widthRequest={50} xalign={0} />
          <label class="accent wind-col" label="Wind" widthRequest={55} xalign={0} />
          <label class="accent prec-col" label="Prec" widthRequest={55} xalign={0} />
          <label class="accent" label="Rain%" xalign={1} hexpand />
        </box>
        <box class="hr-line" />
        <For each={forecast}>
          {(item) => (
            <box>
              <label ellipsize={3} maxWidthChars={5} label={item.day} widthRequest={50} xalign={0} />
              <label class="gray2 weather-col" ellipsize={3} maxWidthChars={15} label={item.desc} widthRequest={100} xalign={0} />
              <label ellipsize={3} maxWidthChars={8} class="temp-col" label={rangeFor(item.tempMin, item.tempMax) ?? "—"} widthRequest={55} xalign={0} />
              <label ellipsize={3} maxWidthChars={5} class="hmd-col" label={item.humidity === null ? "—" : `${item.humidity}%`} widthRequest={50} xalign={0} />
              <label ellipsize={3} maxWidthChars={8} class="wind-col" label={item.wind === null ? "—" : `${item.wind.toFixed(1)}${U.wind}`} widthRequest={55} xalign={0} />
              <label ellipsize={3} maxWidthChars={6} class="prec-col" label={`${item.precip.toFixed(1)}mm`} widthRequest={55} xalign={0} />
              <label ellipsize={3} maxWidthChars={5} label={item.pop === null ? "—" : `${item.pop}%`} xalign={1} hexpand />
            </box>
          )}
        </For>
        <label
          class="gray2"
          xalign={0}
          label="Forecast unavailable"
          visible={createComputed(() => forecastStatus() === "error" && forecast().length === 0)}
        />
      </box>
      <box class="hr-line" />
      <label ellipsize={3} maxWidthChars={30} class="green" label={createComputed(observedText)} xalign={0} />
    </box>
  )
}
