import { Gtk } from "ags/gtk4"
import { createComputed, createState } from "ags"
import { interval } from "ags/time"
import GLib from "gi://GLib?version=2.0"
import { kernel, uptime, batteryPerc, batteryStatus, batteryTech, batteryEnergy, batteryEnergyFull, batteryTime } from "../data"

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
  setWeekday(dt.format("%A") ?? "")
  setTimeStr(dt.format("%H:%M") ?? "")
  setDateStr(dt.format("%B %d") ?? "")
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
      <box>
        <label ellipsize={3} maxWidthChars={7} wrap class="weekday" label={weekday} xalign={0} hexpand />
        <box orientation={Gtk.Orientation.VERTICAL}>
          <label ellipsize={3} maxWidthChars={12} wrap class="date-large" label={dateStr} xalign={1} valign={Gtk.Align.START} />
          <label wrap ellipsize={3} maxWidthChars={8} class="clock-large" label={timeStr} xalign={1} valign={Gtk.Align.END} />
        </box>
      </box>
      <box>
        <label ellipsize={3} maxWidthChars={30} wrap class="gray1" label={createComputed(() => present(kernel()) || "—")} xalign={0} hexpand />
        <label ellipsize={3} maxWidthChars={30} wrap class="gray1" label={createComputed(() => present(uptime()) || "—")} xalign={1} />
      </box>
      <label wrap xalign={0} class="section-header" label="BATTERY" visible={hasBattery} />
      <box class="hr-line" visible={hasBattery} />
      <label ellipsize={3} maxWidthChars={50} wrap class="gray1" label={batteryText} xalign={0} visible={hasBattery} />
    </box>
  )
}
