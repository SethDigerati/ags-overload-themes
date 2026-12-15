import { Gtk } from "ags/gtk4"
import { createComputed, createState } from "ags"
import { interval } from "ags/time"
import GLib from "gi://GLib?version=2.0"
import Pango from "gi://Pango"
import { kernel, uptime, batteryPerc, batteryStatus, batteryTech, batteryEnergy, batteryEnergyFull, batteryTime } from "../data"
import { setIfChanged } from "./util"

// ── Dynamic weekday size ──────────────────────────────────────────────────
// The weekday glyphs' ink height is kept exactly equal to the span from the
// top of the month/date glyphs down to the base of the time glyphs (spacing
// between the two lines included), and positioned so its cap-top sits on the
// span top. The span is measured live from the date/clock labels, so this
// holds in every display mode. Smash Stadium cap ink is 0.7979em tall
// (measured), i.e. 0.7979 * 96/72 px per pt.
const INK_PX_PER_PT = 1.06387
const MODE_DEFAULT_PT: Record<string, number> = { Normal: 38, Compact: 30, Short: 24 }

const head: Record<string, any> = {}
let weekdayCss: any = null
let curMode = ""
let baseline: { spanTop0: number; spanBottom0: number; span0: number; inkYBase: number } | null = null
let appliedF = 0

function headMode(): string {
  const win = head.overlay?.get_ancestor(Gtk.Window)
  if (!win) return ""
  const ctx = win.get_style_context()
  return ctx.has_class("Short") ? "Short" : ctx.has_class("Compact") ? "Compact" : "Normal"
}

// Ink top/bottom of a label relative to its parent, from allocation + layout.
function inkEdges(w: any): { top: number; bottom: number; inkY: number } | null {
  const l = w?.get_layout?.()
  if (!l) return null
  const S = Pango.SCALE
  const a = w.get_allocation()
  const [ink, log] = l.get_extents()
  // GTK4 allocations already sit inside the margins, so no margin terms here.
  const blockTop = w.get_yalign() * (a.height - log.height / S)
  const top = a.y + blockTop + ink.y / S
  return { top, bottom: top + ink.height / S, inkY: ink.y / S }
}

function applyWeekdayFont(pt: number) {
  if (!head.day) return
  if (!weekdayCss) {
    weekdayCss = new Gtk.CssProvider()
    head.day.get_style_context().add_provider(weekdayCss, Gtk.STYLE_PROVIDER_PRIORITY_USER)
  }
  const css = pt > 0 ? `label.weekday { font-size: ${pt.toFixed(2)}pt; }` : ""
  try {
    weekdayCss.load_from_string(css)
  } catch {
    weekdayCss.load_from_data(css, css.length)
  }
  appliedF = pt
}

function resetWeekdaySizing() {
  if (head.day) {
    head.day.set_yalign(0.5)
    head.day.set_margin_top(0)
    head.day.set_size_request(-1, 0)
  }
  if (head.clock) head.clock.set_margin_bottom(0)
  if (appliedF !== 0) applyWeekdayFont(0)
  baseline = null
}

function dynamicWeekdayTick() {
  const { overlay, day, date, clock, stack } = head
  if (!overlay || !day || !date || !clock || !stack) return
  try {
    const mode = headMode()
    if (!mode) return
    if (mode !== curMode) {
      curMode = mode
      resetWeekdaySizing()
      return
    }
    if ((overlay.get_allocation().height ?? 0) <= 10) return
    const stackY = stack.get_allocation().y
    const dateInk = inkEdges(date)
    const clockInk = inkEdges(clock)
    const dayInk = inkEdges(day)
    if (!dateInk || !clockInk || !dayInk) return
    const spanTop = dateInk.top + stackY
    const spanBottom = clockInk.bottom + stackY

    if (!baseline) {
      const span0 = spanBottom - spanTop
      baseline = { spanTop0: spanTop, spanBottom0: spanBottom, span0, inkYBase: dayInk.inkY }
      const fontPt = span0 / INK_PX_PER_PT
      const inkYAtFont = dayInk.inkY * (fontPt / (MODE_DEFAULT_PT[mode] ?? 38))
      const margin = Math.min(40, Math.max(0, Math.round(baseline.spanTop0 - inkYAtFont)))
      day.set_yalign(0)
      day.set_size_request(-1, overlay.get_allocation().height)
      day.set_margin_top(margin)
      clock.set_margin_bottom(margin)
      if (Math.abs(fontPt - appliedF) > 0.02) applyWeekdayFont(fontPt)
      return
    }

    // Feedback: nudge the weekday down/up onto the span top, and pull the
    // clock back onto the span base if the overlay height moved with it.
    const errTop = baseline.spanTop0 - dayInk.top
    if (Math.abs(errTop) > 0.1) {
      const next = Math.min(40, Math.max(0, Math.round(day.get_margin_top() + errTop)))
      if (next !== day.get_margin_top()) {
        day.set_margin_top(next)
      }
    }
    const errBot = spanBottom - baseline.spanBottom0
    if (Math.abs(errBot) > 0.1) {
      const next = Math.min(40, Math.max(0, Math.round(clock.get_margin_bottom() + errBot)))
      if (next !== clock.get_margin_bottom()) {
        clock.set_margin_bottom(next)
      }
    }
  } catch {
    // Measurement is best-effort; the CSS sizes remain as fallback.
  }
}

// Battery fields start as "N/A" until UPower answers. They are treated as
// absent here rather than printed, so the row never shows "… | N/A".
const EMPTY = /^(n\/?a|unknown|loading(\.{3}|…)?|not configured|—+|-+)$/i
function present(v: unknown): string {
  const s = String(v ?? "").trim()
  return !s || EMPTY.test(s) ? "" : s
}

const [weekday, setWeekday] = createState("")
const [timeStr, setTimeStr] = createState("")
const [dateStr, setDateStr] = createState("")

function tickClock() {
  const dt = GLib.DateTime.new_now_local()
  // Displayed at minute precision: setting state every second re-evaluated
  // every bound label 60x more often than the text could change.
  setIfChanged(weekday, setWeekday, dt.format("%A") ?? "")
  setIfChanged(timeStr, setTimeStr, dt.format("%H:%M") ?? "")
  setIfChanged(dateStr, setDateStr, dt.format("%B %d") ?? "")
  dynamicWeekdayTick()
}
interval(1000, tickClock)
tickClock()

export function SystemBox() {
  const hasBattery = createComputed(() => {
    const p = Number(batteryPerc())
    return Number.isFinite(p) && p >= 0
  })

  const batteryText = createComputed(() => {
    const p = Number(batteryPerc())
    if (!Number.isFinite(p) || p < 0) return ""
    const parts: string[] = []
    const status = present(batteryStatus())
    parts.push(status ? `${status} (${p}%)` : `${p}%`)
    const tech = present(batteryTech())
    if (tech) parts.push(tech)
    const energy = present(batteryEnergy())
    const full = present(batteryEnergyFull())
    const energyText = energy && full ? `${energy}/${full} Wh` : energy ? `${energy} Wh` : full ? `${full} Wh` : ""
    if (energyText) parts.push(energyText)
    // On AC (or on a battery that does not report a runtime) this is empty;
    // joining only what exists keeps the row free of a trailing "| N/A".
    const time = present(batteryTime())
    if (time) parts.push(time)
    return parts.join(" | ")
  })

  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label wrap xalign={0} class="section-header" label="SYSTEM" />
      <box class="hr-line" />
      <overlay class="system-head" $={(self: any) => { head.overlay = self }}>
        <label class="weekday" label={weekday} xalign={0} hexpand $={(self: any) => { head.day = self }} />
        <box $type="overlay" orientation={Gtk.Orientation.VERTICAL} halign={Gtk.Align.END} valign={Gtk.Align.FILL} $={(self: any) => { head.stack = self }}>
          <label class="date-large" label={dateStr} xalign={1} $={(self: any) => { head.date = self }} />
          <label class="clock-large" label={timeStr} xalign={1} vexpand valign={Gtk.Align.END} $={(self: any) => { head.clock = self }} />
        </box>
      </overlay>
      <box>
        <label ellipsize={3} maxWidthChars={30} wrap class="white" label={createComputed(() => present(kernel()) || "—")} xalign={0} hexpand />
        <label ellipsize={3} maxWidthChars={30} wrap class="white" label={createComputed(() => present(uptime()) || "—")} xalign={1} />
      </box>
      <label wrap xalign={0} class="section-header" label="BATTERY" visible={hasBattery} />
      <box class="hr-line" visible={hasBattery} />
      <label ellipsize={3} maxWidthChars={50} wrap class="white" label={batteryText} xalign={0} visible={hasBattery} />
    </box>
  )
}
