import { Gtk } from "ags/gtk4"
import { createComputed, createState } from "ags"
import { interval } from "ags/time"
import { fetch } from "ags/fetch"
import Gio from "gi://Gio?version=2.0"
import {
  netIface, netStatus, netSSID, netBitrate, netSignal,
  netDownSpeed, netUpSpeed, netDownTotal, netUpTotal,
  netLocalIp, netLatency, netLoss, netJitter,
  netConnections, netInbound, netOutbound, netISP,
  netDownGraphData, netUpGraphData,
  setNetISP, collectNetPing,
  formatSpeed,
} from "../data"
import { Graph } from "./Graph"
import { graphs } from "../config"

const netLabels = [
  "Status : ", "SSID : ", "Bitrate : ", "ISP : ", "Latency : ", "Loss : ",
  "Connections : ", "Total DL : ", "Down : ", "Up : ",
  "Local IP : ",
]
const netFieldWidth = Math.max(...netLabels.map(l => l.length)) * 7 + 10

const MAX_ISP_LEN = 50
const LOOKING_UP = "Looking up…"
const ISP_UNAVAILABLE = "ISP unavailable"

// "N/A", "Unknown" and "Loading..." are data-layer placeholders; treat them
// as absent so they never reach a label or get concatenated with a unit.
const EMPTY = /^(n\/?a|unknown|loading(\.{3}|…)?|not configured|—+|-+)$/i
function present(v: unknown): string {
  const s = String(v ?? "").trim()
  return !s || EMPTY.test(s) ? "" : s
}

// Only an actually-resolved ISP name is stored in netISP. Errors and HTTP
// failures keep the previous good value (or the fallback text below), so a
// 429 can never overwrite the row with "Rate limit exceeded".
const [ispFallback, setIspFallback] = createState(LOOKING_UP)

function sanitizeISP(value: string): string {
  const s = value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_ISP_LEN)
  if (!s || s.startsWith("<")) return ""
  if (/^(error\b|rate.?limit|too many requests)/i.test(s)) return ""
  return s
}

async function fetchISP() {
  try {
    try {
      if (!monitor.get_network_available()) { setIspFallback(ISP_UNAVAILABLE); return }
    } catch { /* assume online */ }
    // Only surfaces while netISP is still empty, so a cached name never
    // flickers back to "Looking up…" on the ten-minute poll.
    setIspFallback(LOOKING_UP)
    const res = await fetch("https://ipinfo.io/org")
    if (res.status === 429) {
      console.error("isp fetch: rate limit exceeded (429)")
      setIspFallback(ISP_UNAVAILABLE)
      return
    }
    if (!res.ok) {
      console.error(`isp fetch: HTTP ${res.status}`)
      setIspFallback(ISP_UNAVAILABLE)
      return
    }
    const raw = await res.text()
    if (!raw) { setIspFallback(ISP_UNAVAILABLE); return }
    const trimmed = raw.trim()
    if (trimmed.startsWith("{")) {
      // ipinfo returns JSON on errors (e.g. rate limit) — never parse it into
      // the ISP row.
      try {
        const data = JSON.parse(trimmed)
        const title = data?.error?.title || data?.error || ""
        console.error("isp fetch:", String(title || "json error"))
      } catch { console.error("isp fetch: unparseable json") }
      setIspFallback(ISP_UNAVAILABLE)
      return
    }
    const stripped = trimmed.replace(/^[Aa][Ss]\d+\s+/, "").replace(/^[A-Z]+[0-9]+\s+/, "")
    const clean = sanitizeISP(stripped)
    if (!clean) { setIspFallback(ISP_UNAVAILABLE); return }
    if (clean !== netISP()) setNetISP(clean)
    setIspFallback("")
  } catch (e) {
    console.error("isp fetch:", e)
    setIspFallback(ISP_UNAVAILABLE)
  }
}

const monitor = Gio.NetworkMonitor.get_default()

interval(600000, () => fetchISP().catch((e) => console.error("isp poll:", e)))
fetchISP().catch((e) => console.error("isp init:", e))

monitor.connect("network-changed", (_m: any, available: boolean) => {
  if (available) { fetchISP().catch(console.error); collectNetPing() }
})

function withUnit(v: unknown, unit: string): string {
  const s = present(v)
  if (!s) return "—"
  return /[a-z%]$/i.test(s) ? s : `${s}${unit}`
}

export function NetworkBox() {
  // A wired interface never reports an SSID, and a hidden WLAN reports none
  // either. Both deserve a readable line rather than an empty one.
  const ssid = createComputed(() => {
    const s = present(netSSID())
    if (s) return s
    if (netStatus() !== "ONLINE") return "Disconnected"
    if (present(netBitrate())) return "Hidden network"
    const iface = present(netIface())
    if (/^wl/.test(iface)) return "Hidden network"
    if (/^(en|eth)/.test(iface)) return `Wired · ${iface}`
    return iface ? `Connected · ${iface}` : "Wired connection"
  })
  const isp = createComputed(() => sanitizeISP(present(netISP())) || ispFallback() || ISP_UNAVAILABLE)
  const bitrate = createComputed(() => present(netBitrate()) || "—")
  const latency = createComputed(() => withUnit(netLatency(), "ms"))
  const loss = createComputed(() => withUnit(netLoss(), "%"))
  const jitter = createComputed(() => withUnit(netJitter(), "ms"))
  const localIp = createComputed(() => present(netLocalIp()) || "—")

  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label wrap xalign={0} ellipsize={3} maxWidthChars={50} class="section-header" label={createComputed(() => `NETWORK(${netIface()})`)} />
      <box class="hr-line" />
      <box>
        <label class="accent" label="Status : " widthRequest={netFieldWidth} xalign={1} />
        <label ellipsize={3} maxWidthChars={50} wrap hexpand xalign={0}
          label={createComputed(() => netStatus())}
          cssClasses={createComputed(() => [netStatus() === "ONLINE" ? "positive" : "negative"])} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="SSID : " />
        <label ellipsize={3} maxWidthChars={50} wrap class="gray2" xalign={0} hexpand
          label={ssid} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="ISP : " />
        <label ellipsize={3} maxWidthChars={50} lines={1} singleLineMode class="gray2" xalign={0} hexpand
          label={isp} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Bitrate : " />
        <label ellipsize={3} maxWidthChars={12} wrap class="gray2" xalign={0}
          label={bitrate} />
        <label hexpand />
        <label class="accent" label="Signal : " xalign={1} />
        <label ellipsize={3} maxWidthChars={6} wrap class="gray2" xalign={0}
          label={createComputed(() => netSignal())} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Latency : " />
        <label class="gray2" label="(8.8.8.8)" xalign={0} />
        <label hexpand />
        <label ellipsize={3} maxWidthChars={30} wrap class="gray2" xalign={1}
          label={latency} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Loss : " />
        <label ellipsize={3} maxWidthChars={6} wrap class="gray2" xalign={0}
          label={loss} />
        <label hexpand />
        <label class="accent" label="Jitter : " xalign={1} />
        <label ellipsize={3} maxWidthChars={10} wrap class="gray2" xalign={0}
          label={jitter} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Connections : " />
        <label ellipsize={3} maxWidthChars={6} wrap class="gray2" xalign={0}
          label={createComputed(() => netConnections())} />
        <label hexpand />
        <label class="accent" label="Inbound : " xalign={0} />
        <label ellipsize={3} maxWidthChars={6} wrap class="gray2" xalign={0}
          label={createComputed(() => netInbound())} />
        <label hexpand />
        <label class="accent" label="Outbound : " xalign={1} />
        <label ellipsize={3} maxWidthChars={6} wrap class="gray2" xalign={0}
          label={createComputed(() => netOutbound())} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Total DL : " />
        <label ellipsize={3} maxWidthChars={12} wrap class="gray2" xalign={0}
          label={createComputed(() => netDownTotal())} />
        <label hexpand />
        <label class="accent" label="Total UL : " xalign={1} />
        <label ellipsize={3} maxWidthChars={12} wrap class="gray2" xalign={0}
          label={createComputed(() => netUpTotal())} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Down : " />
        <label ellipsize={3} maxWidthChars={20} wrap class="gray2" xalign={0} hexpand
          label={createComputed(() => formatSpeed(netDownSpeed()))} />
      </box>
      {graphs.networkDown && <Graph data={netDownGraphData} width={399} height={40} />}
      {graphs.networkUp && <Graph data={netUpGraphData} width={399} height={40} reversed />}
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Up : " />
        <label ellipsize={3} maxWidthChars={20} wrap class="gray2" xalign={0} hexpand
          label={createComputed(() => formatSpeed(netUpSpeed()))} />
      </box>
      <box>
        <label class="accent" xalign={1} widthRequest={netFieldWidth} label="Local IP : " />
        <label ellipsize={3} maxWidthChars={50} wrap class="gray2" xalign={0} hexpand
          label={localIp} />
      </box>
    </box>
  )
}
