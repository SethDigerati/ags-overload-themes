import { createState } from "ags"
import { interval, timeout } from "ags/time"
import { readFile, setIfChanged, execAsyncFast, execAsyncRaw, sharedDecoder } from "./src/util"
import UPower from "gi://UPowerGlib?version=1.0"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { defaultInterface, rightColumnWidgets, leftColumnWidgets } from "./config"

const visible = new Set([...rightColumnWidgets, ...leftColumnWidgets])

const networkMonitor = Gio.NetworkMonitor.get_default()

export function getNetworkAvailable(): boolean {
  try { return networkMonitor.get_network_available() }
  catch { return true }
}

/** Interface that owns the IPv4 default route, read straight from the kernel. */
function detectDefaultIface(): string {
  let best = ""
  let bestMetric = Infinity
  for (const line of readSys("/proc/net/route").split("\n").slice(1)) {
    const p = line.trim().split(/\s+/)
    // Destination 00000000 + RTF_UP (0x1); lowest metric wins.
    if (p.length < 8 || p[1] !== "00000000") continue
    const flags = parseInt(p[3], 16) || 0
    if (!(flags & 0x1)) continue
    const metric = parseInt(p[6]) || 0
    if (metric < bestMetric) { bestMetric = metric; best = p[0] }
  }
  return best
}

const VIRTUAL_IFACE = /^(lo|virbr|docker|veth|br-|tap|tun|wg|zt)/

/** Last resort: a real NIC that is up, else any real NIC. */
function fallbackIface(): string {
  let candidate = ""
  for (const name of listDir("/sys/class/net")) {
    if (VIRTUAL_IFACE.test(name)) continue
    if (!GLib.file_test(`/sys/class/net/${name}/device`, GLib.FileTest.EXISTS)) continue
    if (linkUp(name)) return name
    if (!candidate) candidate = name
  }
  return candidate
}

/** Config override wins; otherwise follow the default route. */
function resolveNetIface(): string {
  return defaultInterface || detectDefaultIface() || fallbackIface()
}

/** Link state for the status/SSID rows. `operstate` alone lies for USB
 * tethering: usb0 reports "unknown" (the gadget side has no carrier
 * sense) while carrier=1 and it owns the default route. For the
 * "unknown" case, trust carrier, then default-route ownership. */
function linkUp(iface: string): boolean {
  if (!iface) return false
  const op = readSys(`/sys/class/net/${iface}/operstate`)
  if (op === "up") return true
  if (op === "down") return false
  if (readSys(`/sys/class/net/${iface}/carrier`) === "1") return true
  return detectDefaultIface() === iface
}

function isWirelessIface(iface: string): boolean {
  if (!iface) return false
  try {
    return GLib.file_test(`/sys/class/net/${iface}/wireless`, GLib.FileTest.EXISTS)
      || GLib.file_test(`/sys/class/net/${iface}/phy80211`, GLib.FileTest.EXISTS)
  } catch { return false }
}

function readSys(path: string): string {
  try { return readFile(path)?.trim() || "" }
  catch { return "" }
}

function listDir(path: string): string[] {
  const out: string[] = []
  try {
    const dir = GLib.Dir.open(path, 0)
    if (!dir) return out
    try {
      let name = dir.read_name()
      while (name !== null) {
        if (name !== "." && name !== "..") out.push(name)
        name = dir.read_name()
      }
    } finally { dir.close() }
  } catch { /* ignore */ }
  return out
}

/** Reproduce the `awk` tree that lsblk output used to be piped through. */
function dashes(n: number): string {
  return n > 0 ? "-".repeat(n) : ""
}

/** Decode the `\xNN` byte escapes that `iw` and `lsblk` emit for odd chars. */
function decodeEscapes(s: string): string {
  if (!s.includes("\\x")) return s
  const bytes: number[] = []
  const pushUtf8 = (cp: number) => {
    if (cp < 0x80) bytes.push(cp)
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    else bytes.push(
      0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
      0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f),
    )
  }
  for (let i = 0; i < s.length; i++) {
    const m = s.slice(i, i + 4).match(/^\\x([0-9a-f]{2})$/i)
    if (m) {
      bytes.push(parseInt(m[1], 16))
      i += 3
      continue
    }
    const cp = s.codePointAt(i) ?? 0
    pushUtf8(cp)
    if (cp > 0xffff) i++
  }
  try { return sharedDecoder.decode(new Uint8Array(bytes)) }
  catch { return s }
}

function formatLsblk(out: string): string {
  const lines: string[] = []
  for (const raw of out.split("\n")) {
    const parts = raw.trim().split(/\s+/)
    if (parts.length < 3) continue
    const [name, size, type] = parts
    if (type === "disk" || type === "rom") {
      let n = `->${name}`
      n += dashes(17 - n.length)
      lines.push(`${n}(${size})`)
    } else if (type === "part") {
      let mnt = parts[3] || ""
      if (mnt.length > 20) mnt = `${mnt.slice(0, 17)}...`
      let n = `  └─${name}`
      n += dashes(17 - n.length)
      const l = `${n}(${size})`
      lines.push(mnt ? `${l}${dashes(27 - l.length)}--${mnt}` : l)
    }
  }
  return lines.join("\n")
}

export const [cpuPerc, setCpuPerc] = createState(0)
export const [cpuPercNorm, setCpuPercNorm] = createState(0)
export const [cpuLoads, setCpuLoads] = createState("0.00 0.00 0.00")
export const [cpuModel, setCpuModel] = createState("")
export const [cpuFreq, setCpuFreq] = createState("")
export const [cpuMaxFreq, setCpuMaxFreq] = createState("")
export const [cpuTemp, setCpuTemp] = createState("")
export const [corePercs, setCorePercs] = createState<number[]>([])
export const [coreBars, setCoreBars] = createState<{ idx: number; h: number; cls: string }[]>([])
export const [coreRows, setCoreRows] = createState<{ idx: number; h: number; cls: string }[][]>([])
export const [topProcs, setTopProcs] = createState<Array<{ name: string; pid: string; threads: string; cpu: string }>>([])
export const [topMemProcs, setTopMemProcs] = createState<Array<{ name: string; pid: string; vsize: string; size: string }>>([])
const MAX_GRAPH = 60
const INIT_GRAPH = (): number[] => new Array(MAX_GRAPH).fill(0)
export const [cpuGraphData, setCpuGraphData] = createState<number[]>(INIT_GRAPH())
export const [netDownGraphData, setNetDownGraphData] = createState<number[]>(INIT_GRAPH())
export const [netUpGraphData, setNetUpGraphData] = createState<number[]>(INIT_GRAPH())
export const [diskReadGraphData, setDiskReadGraphData] = createState<number[]>(INIT_GRAPH())
export const [diskWriteGraphData, setDiskWriteGraphData] = createState<number[]>(INIT_GRAPH())

export const [memPerc, setMemPerc] = createState(0)
export const [memUsed, setMemUsed] = createState("0")
export const [memFree, setMemFree] = createState("0")
export const [memTotal, setMemTotal] = createState("0")
export const [memEasyFree, setMemEasyFree] = createState("0")
export const [swapPerc, setSwapPerc] = createState(0)
export const [swapUsed, setSwapUsed] = createState("0")
export const [swapFree, setSwapFree] = createState("0")
export const [swapMax, setSwapMax] = createState("0")

export const [gpuModel, setGpuModel] = createState("")
export const [gpuDriver, setGpuDriver] = createState("")
export const [gpuType, setGpuType] = createState("")
export const [gpuMemUsed, setGpuMemUsed] = createState("")
export const [gpuMemTotal, setGpuMemTotal] = createState("")
export const [gpuFreqCur, setGpuFreqCur] = createState("")
export const [gpuFreqMax, setGpuFreqMax] = createState("")
export const [gpuTemp, setGpuTemp] = createState("")

export const [netIface, setNetIface] = createState(resolveNetIface())
export const [netStatus, setNetStatus] = createState("OFFLINE")
export const [netSSID, setNetSSID] = createState("")
export const [netBitrate, setNetBitrate] = createState("")
export const [netSignal, setNetSignal] = createState("0")
export const [netDownSpeed, setNetDownSpeed] = createState(0)
export const [netUpSpeed, setNetUpSpeed] = createState(0)
export const [netDownTotal, setNetDownTotal] = createState("0")
export const [netUpTotal, setNetUpTotal] = createState("0")
export const [netLocalIp, setNetLocalIp] = createState("")
export const [netLatency, setNetLatency] = createState("")
export const [netLoss, setNetLoss] = createState("0")
export const [netJitter, setNetJitter] = createState("")
export const [netISP, setNetISP] = createState("")
export const [netConnections, setNetConnections] = createState("0")
export const [netInbound, setNetInbound] = createState("0")
export const [netOutbound, setNetOutbound] = createState("0")

export const [diskUsed, setDiskUsed] = createState("0")
export const [diskFree, setDiskFree] = createState("0")
export const [diskTotal, setDiskTotal] = createState("0")
export const [diskPerc, setDiskPerc] = createState(0)
export const [diskReadSpeed, setDiskReadSpeed] = createState(0)
export const [diskWriteSpeed, setDiskWriteSpeed] = createState(0)
export const [storageDevices, setStorageDevices] = createState("")

export const [batteryPerc, setBatteryPerc] = createState(-1)
export const [batteryStatus, setBatteryStatus] = createState("")
export const [batteryTech, setBatteryTech] = createState("")
export const [batteryEnergy, setBatteryEnergy] = createState("")
export const [batteryEnergyFull, setBatteryEnergyFull] = createState("")
export const [batteryTime, setBatteryTime] = createState("")

export const [kernel, setKernel] = createState("")
export const [uptime, setUptime] = createState("")

/** Flips true once the one-time hardware discovery finishes. */
export const [hwReady, setHwReady] = createState(false)

/**
 * Finer ready signals so each widget's reveal waits only for the data it
 * actually shows, instead of the slowest discovery step (lspci/lsblk).
 * procReady: first /proc/stat+meminfo tick done (CPU/Memory/System uptime).
 * sysReady: kernel + CPU model/freq known (System header).
 * gpuReady: DRM discovery done (or no card present).
 * netReady: first iw/ip info pass done (SSID/IP/bitrate).
 */
export const [procReady, setProcReady] = createState(false)
export const [sysReady, setSysReady] = createState(false)
export const [gpuReady, setGpuReady] = createState(false)
export const [netReady, setNetReady] = createState(false)

let prevCpuIdle = 0, prevCpuTotal = 0
let prevCoreIdle: number[] = []
let prevCoreTotal: number[] = []
let _prevRx = 0, _prevTx = 0, _prevDiskRead = 0, _prevDiskWrite = 0
const NCPUS = (() => {
  try { return GLib.get_num_processors() || 1 } catch { return 1 }
})()
let _batteryPath = ""
let _card = ""
let _vendor = ""
const _thermalTypes: string[] = []

const cpuGraphBuf: number[] = INIT_GRAPH()
const netDownGraphBuf: number[] = INIT_GRAPH()
const netUpGraphBuf: number[] = INIT_GRAPH()
const diskReadGraphBuf: number[] = INIT_GRAPH()
const diskWriteGraphBuf: number[] = INIT_GRAPH()
function pushGraphBuf(buf: number[], val: number, setter: (v: number[]) => void) {
  // A flat buffer pushed with the same value is unchanged, so skip both the
  // allocation and the signal (idle disks/networks sit at all-zero for long
  // stretches). Scrolling resumes the moment the value actually moves.
  if (buf.every((v) => v === val)) return
  buf.push(val)
  buf.shift()
  setter([...buf])
}

function calcCpuPerc(stat: string): number {
  if (!stat) return 0
  const parts = stat.split("\n")[0].trim().split(/\s+/)
  const vals = parts.slice(1).map(Number)
  if (vals.length < 4) return 0
  const idle = vals[3] + (vals[4] || 0)
  const total = vals.reduce((a, b) => a + b, 0)
  if (prevCpuTotal === 0) { prevCpuIdle = idle; prevCpuTotal = total; return 0 }
  const dIdle = idle - prevCpuIdle
  const dTotal = total - prevCpuTotal
  prevCpuIdle = idle; prevCpuTotal = total
  return dTotal ? Math.round((1 - dIdle / dTotal) * 100) : 0
}

function calcCorePercs(stat: string): number[] {
  if (!stat) return []
  const cores: number[] = []
  const idle: number[] = []
  const total: number[] = []
  for (const line of stat.split("\n")) {
    if (!line.startsWith("cpu") || line.startsWith("cpu ")) continue
    const vals = line.trim().split(/\s+/).slice(1).map(Number)
    if (vals.length >= 4) {
      idle.push(vals[3] + (vals[4] || 0))
      total.push(vals.reduce((a, b) => a + b, 0))
    }
  }
  if (prevCoreIdle.length === 0 || prevCoreTotal.length === 0 || prevCoreIdle.length !== idle.length) {
    prevCoreIdle = idle; prevCoreTotal = total; return idle.map(() => 0)
  }
  for (let i = 0; i < idle.length; i++) {
    const dIdle = idle[i] - prevCoreIdle[i]
    const dTotal = total[i] - prevCoreTotal[i]
    cores.push(dTotal ? Math.round((1 - dIdle / dTotal) * 100) : 0)
  }
  prevCoreIdle = idle; prevCoreTotal = total
  return cores
}

function parseMem() {
  const mem = readSys("/proc/meminfo")
  if (!mem) return
  const d: Record<string, number> = {}
  for (const l of mem.split("\n")) { const m = l.match(/^(\w+):\s+(\d+)/); if (m) d[m[1]] = parseInt(m[2]) * 1024 }
  if (!d.MemTotal) return
  const total = d.MemTotal
  // Match free(1)/htop: available memory is the usable headroom, not just
  // free+buffers+cached. This keeps Used + Free == Total on every host.
  const available = (d.MemAvailable && d.MemAvailable > 0)
    ? d.MemAvailable
    : d.MemFree + (d.Buffers || 0) + (d.Cached || 0)
  const used = total - available
  const perc = Math.round((used / total) * 100)
  setIfChanged(memPerc, setMemPerc, perc)
  setIfChanged(memTotal, setMemTotal, formatBytes(total))
  setIfChanged(memUsed, setMemUsed, formatBytes(used))
  setIfChanged(memFree, setMemFree, formatBytes(available))
  setIfChanged(memEasyFree, setMemEasyFree, formatBytes(available))
  if (d.SwapTotal && d.SwapTotal > 0) {
    const su = d.SwapTotal - d.SwapFree
    setIfChanged(swapPerc, setSwapPerc, Math.round((su / d.SwapTotal) * 100))
    setIfChanged(swapUsed, setSwapUsed, formatBytes(su))
    setIfChanged(swapFree, setSwapFree, formatBytes(d.SwapFree))
    setIfChanged(swapMax, setSwapMax, formatBytes(d.SwapTotal))
  }
}

function findBattery(): string {
  for (const e of listDir("/sys/class/power_supply")) {
    if (readSys(`/sys/class/power_supply/${e}/type`) === "Battery")
      return `/sys/class/power_supply/${e}`
  }
  return ""
}

/** The DRM card's sysfs path plus its PCI address (e.g. `0000:00:02.0`). */
function findDrmCard(): { path: string; pci: string } | null {
  for (let i = 0; i < 8; i++) {
    const base = `/sys/class/drm/card${i}`
    if (!readSys(`${base}/device/vendor`)) continue
    let pci = ""
    try {
      const name = (GLib.file_read_link(`${base}/device`) || "").split("/").pop() || ""
      if (/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$/i.test(name)) pci = name
    } catch { /* no PCI address exposed */ }
    return { path: base, pci }
  }
  return null
}

/** Kernel driver bound to a PCI device, via its `device/driver` symlink. */
function readDriverName(devicePath: string): string {
  try {
    const link = GLib.file_read_link(`${devicePath}/driver`) || ""
    return link.split("/").filter(Boolean).pop() || ""
  } catch { return "" }
}

// Only real GPU drivers. `x86_pkg_temp` used to be here and made the GPU
// header show the CPU package temperature, which on this host has no GPU zone.
const GPU_THERMAL_HINTS = ["amdgpu", "i915", "nouveau", "nvidia"]

function readGpuThermal(): number | null {
  for (const entry of listDir("/sys/class/thermal")) {
    if (!entry.startsWith("thermal_zone")) continue
    const base = `/sys/class/thermal/${entry}`
    const type = readSys(`${base}/type`).toLowerCase()
    if (!GPU_THERMAL_HINTS.some(h => type.includes(h))) continue
    const t = parseFloat(readSys(`${base}/temp`))
    if (Number.isFinite(t) && t > 0) return t / 1000
  }
  return null
}

/** GPU drivers expose temps through hwmon when thermal zones are absent. */
function readGpuHwmon(): number | null {
  for (const entry of listDir("/sys/class/hwmon")) {
    const base = `/sys/class/hwmon/${entry}`
    const name = readSys(`${base}/name`).toLowerCase()
    if (!GPU_THERMAL_HINTS.some(h => name.includes(h))) continue
    for (const file of listDir(base)) {
      if (!/^temp\d+_input$/.test(file)) continue
      const t = parseFloat(readSys(`${base}/${file}`))
      if (Number.isFinite(t) && t > 0) return t / 1000
    }
  }
  return null
}

function readAnyGpuTemp(): number | null {
  return readGpuThermal() ?? readGpuHwmon()
}

let _gpuBusy = false

async function collectGpuAsync(): Promise<void> {
  if (!_card || _gpuBusy) return
  _gpuBusy = true
  try {
    let smiTemp: number | null = null
    const cur = readSys(`${_card}/gt_cur_freq_mhz`) || readSys(`${_card}/gt_act_freq_mhz`) || ""
    if (cur) setGpuFreqCur(cur.trim())
    if (_vendor === "0x10de") {
      const smi = await execAsyncFast([
        "nvidia-smi", "--query-gpu=memory.used,memory.total,temperature.gpu",
        "--format=csv,noheader,nounits",
      ])
      const m = smi.match(/([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/)
      if (m) { setGpuMemUsed(m[1]); setGpuMemTotal(m[2]) }
      const smiT = m?.[3] ? parseFloat(m[3]) : NaN
      if (Number.isFinite(smiT) && smiT > 0) smiTemp = smiT
    } else if (_vendor === "0x1002") {
      const vramUsed = readSys(`${_card}/device/mem_info_vram_used`)
      if (vramUsed) setGpuMemUsed(String(Math.round(parseInt(vramUsed) / 1048576)))
    }
    // No GPU thermal zone on this host (Intel iGPU): publish "" rather than
    // borrowing the CPU package temperature from x86_pkg_temp.
    const t = readAnyGpuTemp() ?? smiTemp
    setIfChanged(gpuTemp, setGpuTemp, t === null ? "" : String(Math.round(t)))
  } catch (e) { console.error("collect gpu:", e) }
  finally { _gpuBusy = false }
}

// ── Push battery updates from UPower signals (no poll) ──
let upClient: any = null
try { upClient = UPower.Client.new() } catch { upClient = null }
const _UP_BATTERY_KIND = Number((UPower as any)?.DeviceKind?.BATTERY ?? 2)
const _hookedBatteries = new Set<object>()
let _upBattery: any = null

// UPower DeviceState: 0 unknown, 1 charging, 2 discharging, 3 empty,
// 4 fully-charged, 5 pending-charge, 6 pending-discharge.
function upStateLabel(state: number): string {
  switch (state) {
    case 0: return "Idle"
    case 1: return "Charging"
    case 2: return "Discharging"
    case 3: return "Empty"
    case 4: return "Full"
    case 5: return "Pending charge"
    case 6: return "Pending discharge"
    default: return ""
  }
}

/** Whole minutes, truncated — 3570s is 0h 59m, not 0h 60m. */
function formatUpTime(secs: number): string {
  const mins = Math.floor(secs / 60)
  return `${Math.floor(mins / 60)}h ${mins % 60}m`
}

/** Is the mains adapter supplying power right now? */
function acOnline(): boolean {
  for (const name of ["AC", "AC0", "ACAD", "ADP1"]) {
    const v = readSys(`/sys/class/power_supply/${name}/online`)
    if (v) return v === "1"
  }
  return false
}

/** The battery time field is always a sentence or empty — never "N/A". */
function batteryTimeLabel(state: number, tte: number, ttf: number): string {
  const ac = acOnline()
  switch (state) {
    case 3: return "Empty"
    case 4: return ac ? "Full · on AC" : "Full"
    case 5: return ttf > 0 ? `Pending charge · ${formatUpTime(ttf)}` : "Pending charge"
    case 6: return tte > 0 ? `Pending discharge · ${formatUpTime(tte)}` : "Pending discharge"
    case 1: return ttf > 0 ? formatUpTime(ttf) : "Charging"
    case 2: return tte > 0 ? formatUpTime(tte) : "Discharging"
    case 0: return tte > 0 ? formatUpTime(tte) : ttf > 0
      ? formatUpTime(ttf) : (ac ? "Idle · on AC" : "Idle")
    default: return tte > 0 ? formatUpTime(tte) : ttf > 0 ? formatUpTime(ttf) : ""
  }
}

function isUpBattery(d: any): boolean {
  try {
    if (Number(d.kind) !== _UP_BATTERY_KIND) return false
    if (d.is_present === false) return false
    return true
  } catch { return false }
}

function findUpowerBattery(): any {
  if (!upClient) return null
  try {
    if (_upBattery && isUpBattery(_upBattery)) return _upBattery
  } catch { /* stale ref */ }
  _upBattery = null
  try {
    // get_devices() keeps objects alive; get_devices2() hands back
    // already-finalized wrappers on this UPower, so avoid it.
    const devs: any[] = upClient.get_devices?.() ?? []
    for (const d of devs || []) {
      if (isUpBattery(d)) { _upBattery = d; return d }
    }
  } catch { /* ignore */ }
  try {
    const disp = upClient.get_display_device?.()
    if (disp && isUpBattery(disp)) { _upBattery = disp; return disp }
  } catch { /* ignore */ }
  return null
}

function readBatteryFullWh(base: string): string {
  const ef = readSys(`${base}/energy_full`)
  if (ef) {
    const n = parseInt(ef)
    if (Number.isFinite(n) && n > 0) return (n / 1000000).toFixed(2)
  }
  // Some batteries only expose charge in µAh; convert with the measured or
  // design voltage: Wh = µAh × µV / 1e12.
  const cf = readSys(`${base}/charge_full`)
  const volt = readSys(`${base}/voltage_now`) || readSys(`${base}/voltage_min_design`)
  const c = parseInt(cf)
  const v = parseInt(volt)
  if (Number.isFinite(c) && c > 0 && Number.isFinite(v) && v > 0) return ((c * v) / 1e12).toFixed(2)
  return ""
}

function hookBatterySignals(b: any) {
  try {
    if (_hookedBatteries.has(b)) return
    _hookedBatteries.add(b)
    const resync = () => syncBattery(b)
    for (const sig of ["notify::percentage", "notify::state", "notify::energy", "notify::energy-full", "notify::time-to-empty", "notify::time-to-full"]) {
      try { b.connect(sig, resync) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function syncBattery(dev?: any) {
  try {
    let b: any = dev
    if (b && !isUpBattery(b)) b = null
    if (!b) b = findUpowerBattery()
    if (!b) {
      try {
        if (!_batteryPath) _batteryPath = findBattery()
        if (_batteryPath) {
          const cap = readSys(`${_batteryPath}/capacity`)
          if (cap) setIfChanged(batteryPerc, setBatteryPerc, parseInt(cap) || 0)
          const st = readSys(`${_batteryPath}/status`)
          if (st) setIfChanged(batteryStatus, setBatteryStatus, st)
          const fullWh = readBatteryFullWh(_batteryPath)
          if (fullWh) setIfChanged(batteryEnergyFull, setBatteryEnergyFull, fullWh)
          if (cap || st) return
        }
      } catch { /* sysfs fallback best-effort */ }
      setIfChanged(batteryPerc, setBatteryPerc, -1); return
    }
    hookBatterySignals(b)
    setIfChanged(batteryPerc, setBatteryPerc, Math.round(Number(b.percentage) || 0))
    setIfChanged(batteryStatus, setBatteryStatus, upStateLabel(Number(b.state)))
    const energy = Number(b.energy)
    if (Number.isFinite(energy)) setIfChanged(batteryEnergy, setBatteryEnergy, energy.toFixed(2))
    const energyFull = Number(b.energy_full)
    if (Number.isFinite(energyFull) && energyFull > 0) {
      setIfChanged(batteryEnergyFull, setBatteryEnergyFull, energyFull.toFixed(2))
    }
    const state = Number(b.state)
    const tte = Number(b.time_to_empty) || 0
    const ttf = Number(b.time_to_full) || 0
    // Unconditional: a stale estimate must disappear when UPower reports 0.
    setIfChanged(batteryTime, setBatteryTime, batteryTimeLabel(state, tte, ttf))
  } catch (e) { console.error("battery sync:", e) }
}

if (upClient) {
  try { upClient.connect("device-changed", (_c: any, dev: any) => syncBattery(dev)) } catch { /* no device-changed on this UPower: per-device notify covers changes */ }
  try { upClient.connect("device-added", (_c: any, dev: any) => { _upBattery = null; syncBattery(dev) }) } catch { /* older UPower without device-added */ }
  try { upClient.connect("device-removed", () => { _upBattery = null; syncBattery() }) } catch { /* older UPower without device-removed */ }
}
syncBattery()
// Belt-and-braces: some UPower stacks are silent on AC/full-charge
// transitions, so refresh the values on a slow poll too.
interval(30000, () => syncBattery())

function collectNet() {
  // Follow the default route dynamically (Wi-Fi <-> tether <-> wired):
  // Gio's network-changed can miss link switches, which left the widget
  // pinned to a dead iface reporting OFFLINE while another was online.
  refreshNetIface()
  const iface = netIface()
  if (!iface) { setIfChanged(netStatus, setNetStatus, "OFFLINE"); return }
  setIfChanged(netStatus, setNetStatus, linkUp(iface) ? "ONLINE" : "OFFLINE")
  const dev = readSys("/proc/net/dev")
  if (!dev) return
  for (const l of dev.split("\n")) {
    if (!l.trim().startsWith(iface + ":")) continue
    const p = l.trim().split(/\s+/)
    const rx = parseInt(p[1]) || 0; const tx = parseInt(p[9]) || 0
    if (_prevRx === 0) { _prevRx = rx; _prevTx = tx; return }
    setIfChanged(netDownSpeed, setNetDownSpeed, Math.max(0, Math.round((rx - _prevRx) / 1024)))
    setIfChanged(netUpSpeed, setNetUpSpeed, Math.max(0, Math.round((tx - _prevTx) / 1024)))
    setIfChanged(netDownTotal, setNetDownTotal, (rx / 1073741824).toFixed(2) + "GiB")
    setIfChanged(netUpTotal, setNetUpTotal, (tx / 1073741824).toFixed(2) + "GiB")
    _prevRx = rx; _prevTx = tx
    break
  }
  const wl = readSys("/proc/net/wireless")
  if (wl) {
    for (const l of wl.split("\n")) {
      if (!l.trim().startsWith(iface + ":")) continue
      const p = l.trim().split(/\s+/)
      if (p.length >= 4) {
        const link = parseInt(p[2]) || 0
        setIfChanged(netSignal, setNetSignal, `${link}/70`)
      }
      break
    }
  }
}

let _netInfoBusy = false

async function collectNetInfoAsync(): Promise<void> {
  if (_netInfoBusy) return
  _netInfoBusy = true
  try {
    refreshNetIface()
    const iface = netIface()
    if (!iface) {
      setIfChanged(netSSID, setNetSSID, "Disconnected"); setIfChanged(netBitrate, setNetBitrate, ""); setIfChanged(netLocalIp, setNetLocalIp, ""); setIfChanged(netSignal, setNetSignal, "0")
      setIfChanged(netReady, setNetReady, true)
      return
    }

    // A down link has no SSID/IP and must not keep stale values on screen.
    if (!linkUp(iface)) {
      setIfChanged(netSSID, setNetSSID, "Disconnected"); setIfChanged(netBitrate, setNetBitrate, ""); setIfChanged(netLocalIp, setNetLocalIp, ""); setIfChanged(netSignal, setNetSignal, "0")
      setIfChanged(netReady, setNetReady, true)
      return
    }

    const wireless = isWirelessIface(iface)
    // `iwgetid` is not installed everywhere (rc 127); `iw dev <if> link`
    // already prints `SSID: <name>` and works on a bare iw build.
    const [linkRes, addr] = await Promise.all([
      wireless ? execAsyncRaw(["iw", "dev", iface, "link"]) : Promise.resolve(null),
      execAsyncFast(["ip", "-4", "addr", "show", iface]),
    ])

    if (wireless) {
      const link = linkRes?.out || ""
      const linkErr = linkRes?.err || ""
      const notConnected = /not connected/i.test(link) || /not connected/i.test(linkErr)
      const m = link.match(/^\s*SSID:\s*(.+)$/m)
      let name = m ? decodeEscapes(m[1]).trim() : ""
      if (notConnected) name = "Disconnected"
      else if (!name && /Connected to/i.test(link)) name = "Hidden network"
      setIfChanged(netSSID, setNetSSID, name || (linkRes?.ok === false ? `Wireless (${iface})` : "Disconnected"))

      const rate = link.match(/tx bitrate:\s*([\d.]+)\s*(M|K|G)Bit\/s/i)
      if (rate) {
        const mul = rate[2].toUpperCase() === "G" ? 1000 : rate[2].toUpperCase() === "K" ? 0.001 : 1
        const mbit = parseFloat(rate[1]) * mul
        setIfChanged(netBitrate, setNetBitrate, `${mbit.toFixed(mul === 1 ? 1 : 2)} Mb/s`)
      } else {
        setIfChanged(netBitrate, setNetBitrate, "")
      }
    } else {
      setIfChanged(netSSID, setNetSSID, `Wired (${iface})`)
      const mbps = parseInt(readSys(`/sys/class/net/${iface}/speed`))
      setIfChanged(netBitrate, setNetBitrate, Number.isFinite(mbps) && mbps > 0 ? `${mbps} Mb/s` : "")
    }

    const ip = addr.match(/inet\s+([\d.]+)/)
    setIfChanged(netLocalIp, setNetLocalIp, ip ? ip[1] : "")
    setIfChanged(netReady, setNetReady, true)
  } catch (e) {
    console.error("collect net info:", e)
    // A failed first pass must still release the NetworkBox reveal.
    setIfChanged(netReady, setNetReady, true)
  }
  finally { _netInfoBusy = false }
}

function collectNetConns() {
  const tcp = readSys("/proc/net/tcp")
  if (!tcp) return
  let total = 0, inbound = 0, outbound = 0
  for (const l of tcp.split("\n")) {
    const p = l.trim().split(/\s+/)
    if (p.length < 4 || p[0] === "sl") continue
    total++
    const localPort = parseInt(p[1].split(":")[1], 16)
    if (localPort <= 32767) inbound++
    else outbound++
  }
  setIfChanged(netConnections, setNetConnections, String(total))
  setIfChanged(netInbound, setNetInbound, String(inbound))
  setIfChanged(netOutbound, setNetOutbound, String(outbound))
}

let _pingTime = 0
let _pingBusy = false
const PING_INTERVAL = 15000

export async function collectNetPingAsync(): Promise<void> {
  if (_pingBusy) return
  try {
    if (!getNetworkAvailable()) {
      setNetLatency("Offline"); setNetLoss("100"); setNetJitter("")
      return
    }
  } catch { /* assume online */ }
  const now = Date.now()
  if (now - _pingTime < PING_INTERVAL) return
  _pingTime = now
  _pingBusy = true
  try {
    // `-w` caps the whole run at 2s. `ping` exits non-zero on partial packet
    // loss but still prints valid rtt/loss figures, so the stdout is read
    // regardless of the exit status.
    const { out, err } = await execAsyncRaw(["ping", "-c", "2", "-w", "2", "-q", "8.8.8.8"])
    // Jitter must stay numeric-or-empty: the widget only appends "ms" to a
    // numeric value, so a word here would render as "Timed outms".
    if (/not permitted|permission denied|operation not allowed/i.test(err)) {
      setNetLatency("ICMP blocked"); setNetLoss("0"); setNetJitter(""); return
    }
    if (!out) {
      setNetLatency("Timed out"); setNetLoss("100"); setNetJitter(""); return
    }
    const lossM = out.match(/([\d.]+)% packet loss/)
    const rttM = out.match(/[\d.]+\/([\d.]+)\/[\d.]+\/([\d.]+)/)
    if (lossM) setNetLoss(lossM[1])
    if (rttM) {
      setNetLatency(`${rttM[1]}ms ± ${rttM[2]}ms`)
      setNetJitter(rttM[2])
    } else {
      const loss = lossM ? parseFloat(lossM[1]) : 100
      setNetLatency(loss >= 100 ? "Timed out" : "ICMP blocked")
      setNetJitter("")
    }
  } catch (e) { console.error("ping:", e) }
  finally { _pingBusy = false }
}

/** Kept for src/Network.tsx, which fires this when connectivity returns. */
export function collectNetPing(): void {
  void collectNetPingAsync()
}

function resetNetCounters(): void {
  _prevRx = 0
  _prevTx = 0
  setIfChanged(netDownSpeed, setNetDownSpeed, 0)
  setIfChanged(netUpSpeed, setNetUpSpeed, 0)
  setIfChanged(netDownTotal, setNetDownTotal, "0")
  setIfChanged(netUpTotal, setNetUpTotal, "0")
}

/** Re-resolve the interface (config override first) and drop stale readings. */
function refreshNetIface(): void {
  const next = resolveNetIface()
  if (!next || next === netIface()) return
  setNetIface(next)
  resetNetCounters()
  setIfChanged(netSSID, setNetSSID, "")
  setIfChanged(netBitrate, setNetBitrate, "")
  setIfChanged(netLocalIp, setNetLocalIp, "")
  setIfChanged(netSignal, setNetSignal, "0")
  setIfChanged(netStatus, setNetStatus, "OFFLINE")
}

function collectDiskSpeeds() {
  const stat = readSys("/proc/diskstats")
  if (stat) {
    for (const l of stat.split("\n")) {
      const p = l.trim().split(/\s+/)
      if (p.length >= 14 && p[2] !== "loop" && !p[2].startsWith("ram") && !p[2].startsWith("zram") && /^[a-z]/.test(p[2])) {
        const r = parseInt(p[5]) || 0; const w = parseInt(p[9]) || 0
        if (_prevDiskRead === 0) { _prevDiskRead = r; _prevDiskWrite = w; break }
        setIfChanged(diskReadSpeed, setDiskReadSpeed, Math.max(0, Math.round((r - _prevDiskRead) * 512 / 1024)))
        setIfChanged(diskWriteSpeed, setDiskWriteSpeed, Math.max(0, Math.round((w - _prevDiskWrite) * 512 / 1024)))
        _prevDiskRead = r; _prevDiskWrite = w; break
      }
    }
  }
}

async function collectDiskUsage(): Promise<void> {
  // `-P -B1` gives POSIX one-line-per-filesystem output in raw bytes, so the
  // numbers can be formatted with the same helper the memory rows use.
  const out = await execAsyncFast(["df", "-P", "-B1", "/"])
  if (!out) return
  const line = out.split("\n").find(l => l.trim().endsWith(" /")) || ""
  const p = line.trim().split(/\s+/)
  if (p.length < 6) return
  setIfChanged(diskTotal, setDiskTotal, formatBytes(parseInt(p[1]) || 0))
  setIfChanged(diskUsed, setDiskUsed, formatBytes(parseInt(p[2]) || 0))
  setIfChanged(diskFree, setDiskFree, formatBytes(parseInt(p[3]) || 0))
  setIfChanged(diskPerc, setDiskPerc, parseInt(p[4].replace("%", "")) || 0)
}

function collectSys() {
  const ut = readSys("/proc/uptime")
  if (ut) { const s = parseInt(ut.split(" ")[0]); const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); setIfChanged(uptime, setUptime, d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`) }
}

function collectTemps() {
  for (let i = 0; i < _thermalTypes.length; i++) {
    const raw = readSys(`/sys/class/thermal/thermal_zone${i}/temp`)
    if (raw) {
      const t = parseFloat(raw) / 1000
      const tl = _thermalTypes[i]
      if (tl.includes("x86_pkg") || tl.includes("cpu")) setIfChanged(cpuTemp, setCpuTemp, String(Math.round(t)))
      else if (tl.includes("acpitz")) { if (!cpuTemp()) setIfChanged(cpuTemp, setCpuTemp, String(Math.round(t))) }
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + "GiB"
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(0) + "MiB"
  return (bytes / 1024).toFixed(0) + " KiB"
}

export function formatSpeed(kib: number): string {
  if (kib >= 1048576) return (kib / 1048576).toFixed(2) + "GiB/s"
  if (kib >= 1024) return (kib / 1024).toFixed(1) + "MiB/s"
  return Math.round(kib) + "KiB/s"
}

const TOP_N = 10

let _topCpuSig = ""
let _topMemSig = ""

interface ParsedProc {
  pid: string
  threads: string
  cpuNum: number
  cpu: string
  memNum: number
  vsize: string
  size: string
  name: string
}

// One ps invocation feeds both the CPU and the Memory task tables.
//
// Both lists are cut from the same snapshot, so the two tables can never
// disagree with each other, and we fork ps once per tick instead of twice.
async function collectProcesses(): Promise<void> {
  if (!visible.has("CpuBox") && !visible.has("MemoryBox")) return

  // No --sort: letting procps sort forces it to materialise and sort the whole
  // table before printing, and (see below) it makes ps far more likely to
  // report a bogus CPU figure for itself. Sorting 300 parsed rows here is
  // microseconds and keeps the columns identical between the two tables.
  const out = await execAsyncFast([
    "ps", "-eo", "pid,nlwp,%cpu,%mem,vsize,rss,comm", "--no-headers",
  ])
  if (!out) return

  const procs: ParsedProc[] = []
  for (const line of out.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 7) continue

    // comm is the last column and may itself contain spaces
    const name = parts.slice(6).join(" ") || "?"

    // ps reports its %CPU as (its own CPU time) / (its own elapsed time).
    // Because it lives for only a few milliseconds that ratio is a multiple of
    // a whole core — measured on this box, 13 of 25 invocations claimed 100% or
    // 200% — and with --sort=-%cpu it therefore put itself at the top of the
    // very table we were about to read. Never surface the collector or its
    // helpers; they are measurement artefacts, not real load.
    if (name === "ps" || name === "top" || name === "sleep") continue

    const cpuNum = parseFloat(parts[2]) || 0
    const memNum = parseFloat(parts[3]) || 0
    const vsizeKB = parseInt(parts[4]) || 0
    const rssKB = parseInt(parts[5]) || 0

    procs.push({
      pid: parts[0] || "",
      threads: parts[1] || "0",
      cpuNum,
      // normalise across cores: ps reports up to 100 * NCPUS
      cpu: (cpuNum / NCPUS).toFixed(1),
      memNum,
      vsize: vsizeKB > 0 ? formatBytes(vsizeKB * 1024) : "0",
      size: rssKB > 0 ? formatBytes(rssKB * 1024) : "0",
      name,
    })
  }
  if (!procs.length) return

  if (visible.has("CpuBox")) {
    procs.sort((a, b) => b.cpuNum - a.cpuNum)
    const rows = procs.slice(0, TOP_N).map((p) => ({
      pid: p.pid,
      name: p.name,
      threads: p.threads,
      cpu: p.cpu,
    }))
    const sig = rows.map((r) => `${r.pid}:${r.name}:${r.threads}:${r.cpu}`).join("|")
    if (sig !== _topCpuSig) { _topCpuSig = sig; setTopProcs(rows) }
  }

  if (visible.has("MemoryBox")) {
    procs.sort((a, b) => b.memNum - a.memNum)
    const rows = procs.slice(0, TOP_N).map((p) => ({
      pid: p.pid,
      name: p.name,
      vsize: p.vsize,
      size: p.size,
    }))
    const sig = rows.map((r) => `${r.pid}:${r.name}:${r.vsize}:${r.size}`).join("|")
    if (sig !== _topMemSig) { _topMemSig = sig; setTopMemProcs(rows) }
  }
}

let _coreSig = ""

// tick A (offset 0ms): cpu stat + mem + sys
function fastUpdateA() {
  try {
    const stat = readSys("/proc/stat")
    const p = calcCpuPerc(stat)
    setIfChanged(cpuPerc, setCpuPerc, p)
    setIfChanged(cpuPercNorm, setCpuPercNorm, p / 100)
    pushGraphBuf(cpuGraphBuf, p, setCpuGraphData)
    const cores = calcCorePercs(stat)
    // calcCorePercs returns a fresh array every tick; publishing it (and the
    // derived bars/rows) unconditionally re-renders every core bar + row
    // even when the rounded values are identical. Publish only on change.
    const coreSig = cores.join(",")
    setIfChanged(procReady, setProcReady, true)
    if (coreSig !== _coreSig) {
      _coreSig = coreSig
      setCorePercs(cores)
      const bars = cores.map((c, idx) => ({
        idx, h: Math.max(1, Math.round((c / 100) * 20)),
        cls: "cpu-yellow",
      }))
      setCoreBars(bars)
      const rows: typeof bars[] = []
      for (let i = 0; i < Math.min(bars.length, 32); i += 8) {
        rows.push(bars.slice(i, i + 8))
        if (rows.length >= 4) break
      }
      setCoreRows(rows)
    }
    collectSys()
    parseMem()
  } catch (e) { console.error("fast update A:", e) }
}

// tick B (offset 500ms): net + disk speeds + graph pushes
function fastUpdateB() {
  try {
    collectNet()
    collectDiskSpeeds()
    pushGraphBuf(netDownGraphBuf, netDownSpeed(), setNetDownGraphData)
    pushGraphBuf(netUpGraphBuf, netUpSpeed(), setNetUpGraphData)
    pushGraphBuf(diskReadGraphBuf, diskReadSpeed(), setDiskReadGraphData)
    pushGraphBuf(diskWriteGraphBuf, diskWriteSpeed(), setDiskWriteGraphData)
  } catch (e) { console.error("fast update B:", e) }
}

let _fetching = false

async function slowUpdate(): Promise<void> {
  if (_fetching) return
  _fetching = true
  try {
    if (visible.has("CpuBox") || visible.has("SystemBox")) {
      collectTemps()
      const f = readSys("/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq")
      if (f) setIfChanged(cpuFreq, setCpuFreq, (parseInt(f) / 1000000).toFixed(1) + "GHz")
      const l = readSys("/proc/loadavg")
      if (l) setIfChanged(cpuLoads, setCpuLoads, l.split(" ").slice(0, 3).join(" "))
    }
    // Independent branches (GPU sysfs/nvidia-smi, Network iw+ip, ps) run
    // concurrently instead of serialising behind each other; the `_fetching`
    // gate above still prevents overlap with the next 5s tick.
    const jobs: Promise<void>[] = []
    if (visible.has("GpuBox")) jobs.push(collectGpuAsync())
    if (visible.has("NetworkBox")) {
      collectNetConns()
      jobs.push(collectNetInfoAsync())
    }
    if (visible.has("CpuBox") || visible.has("MemoryBox")) {
      jobs.push(collectProcesses())
    }
    await Promise.allSettled(jobs)
  } catch (e) { console.error("slow update:", e) }
  finally { _fetching = false }
}

async function verySlowUpdate() {
  try {
    if (!visible.has("MemoryBox")) return
    await collectDiskUsage()
  } catch (e) { console.error("very slow update:", e) }
}

// ── One-time hardware discovery ──
// Everything here runs off the critical path: the module finishes evaluating
// with empty placeholders in place and the UI paints immediately, so an
// undiscovered value renders as a blank instead of a stale "N/A"/"Loading".
async function initHardwareAsync(): Promise<void> {
  const _bp = findBattery()
  if (_bp) {
    _batteryPath = _bp
    setBatteryTech(readSys(`${_bp}/technology`) || "")
    // UPower already published the authoritative full energy during module
    // init; the sysfs charge×voltage estimate must not clobber it.
    const fullWh = readBatteryFullWh(_bp)
    const knownFull = parseFloat(batteryEnergyFull())
    if (fullWh && !(Number.isFinite(knownFull) && knownFull > 0)) setBatteryEnergyFull(fullWh)
  }

  const release = readSys("/proc/sys/kernel/osrelease")
  setKernel(release ? `Linux ${release}` : "")

  const model = readSys("/proc/cpuinfo").match(/^model name\s*:\s*(.+)$/m)
  if (model) setCpuModel(model[1].trim())

  const mf = readSys("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq")
  if (mf) setCpuMaxFreq((parseInt(mf) / 1000000).toFixed(1) + "GHz")
  setIfChanged(sysReady, setSysReady, true)

  // lsblk is independent of GPU discovery; start it now so it overlaps the
  // lspci fork below instead of queueing behind it.
  const blocksP = execAsyncFast(["lsblk", "-ro", "NAME,SIZE,TYPE,MOUNTPOINTS"])

  const card = findDrmCard()
  if (card) {
    _card = card.path
    _vendor = readSys(`${card.path}/device/vendor`) || ""
    const drv = readDriverName(`${card.path}/device`)
    if (drv) setGpuDriver(drv)
    const mf2 = readSys(`${card.path}/gt_max_freq_mhz`) || readSys(`${card.path}/gt_RP0_freq_mhz`) || ""
    if (mf2) setGpuFreqMax(mf2.trim())

    // A single `lspci -v` covers both the device name and, on Intel, the
    // prefetchable memory window.
    let info = ""
    if (card.pci) info = await execAsyncFast(["lspci", "-v", "-s", card.pci])
    const name = info.match(/VGA compatible controller:\s*(.+)/i)
    if (name) setGpuModel(name[1].replace(/\s*\(rev.*$/i, "").trim())

    if (_vendor === "0x8086") {
      setGpuType("Integrated")
      // Intel iGPUs have no dedicated VRAM; the 256 MiB prefetchable BAR is a
      // stolen-memory window, not the GPU's memory. Report system RAM as the
      // shared pool and leave `gpuMemUsed` empty so the widget renders
      // "Shared · <RAM>" instead of a fake used/total pair.
      const memTotal = readSys("/proc/meminfo").match(/^MemTotal:\s+(\d+)\s+kB/m)
      setGpuMemUsed("")
      setGpuMemTotal(memTotal ? formatBytes(parseInt(memTotal[1]) * 1024) : "")
    } else if (_vendor === "0x10de") {
      setGpuType("Discrete")
    } else if (_vendor === "0x1002") {
      setGpuType("Discrete")
      const vt = readSys(`${card.path}/device/mem_info_vram_total`)
      if (vt) setGpuMemTotal(String(Math.round(parseInt(vt) / 1048576)))
    }
  }
  setIfChanged(gpuReady, setGpuReady, true)

  for (let i = 0; i < 10; i++) {
    const typ = readSys(`/sys/class/thermal/thermal_zone${i}/type`)
    if (!typ) break
    _thermalTypes.push(typ.trim().toLowerCase())
  }

  const blocks = await blocksP
  setStorageDevices(formatLsblk(blocks) || "No block devices")

  // Temperatures and GPU stats depend on the discovery above
  collectTemps()
  await collectGpuAsync()
  setHwReady(true)
}

// Initial interface selection (config override, else default-route owner) and
// a fresh counter baseline. Also re-run whenever the system switches links,
// e.g. Wi-Fi -> Ethernet.
setNetIface(resolveNetIface())
resetNetCounters()
try {
  networkMonitor.connect("network-changed", () => {
    refreshNetIface()
    collectNet()
    void collectNetInfoAsync()
    collectNetPing()
  })
} catch (e) { console.error("network monitor:", e) }

interval(1000, fastUpdateA)
timeout(500, () => interval(1000, fastUpdateB))
interval(5000, () => { slowUpdate().catch((e) => console.error("slow update:", e)) })
interval(30000, () => { verySlowUpdate().catch((e) => console.error("very slow update:", e)) })
interval(PING_INTERVAL, collectNetPing)
fastUpdateA()
fastUpdateB()
initHardwareAsync().catch((e) => console.error("hardware init:", e))
slowUpdate().catch((e) => console.error("slow init:", e))
verySlowUpdate().catch((e) => console.error("very slow init:", e))
collectNetPing()
