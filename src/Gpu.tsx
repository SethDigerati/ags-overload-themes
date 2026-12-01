import { Gtk } from "ags/gtk4"
import { createComputed } from "ags"

import {
  gpuModel, gpuDriver, gpuType, gpuMemUsed, gpuMemTotal, gpuFreqCur, gpuFreqMax, gpuTemp,
} from "../data"

// Discovery placeholders ("Loading...", "N/A") are data-layer states, not
// values. They collapse to "" so the row hides instead of showing a fake one.
const EMPTY = /^(n\/?a|unknown|loading(\.{3}|…)?|not configured|—+|-+)$/i
function present(v: unknown): string {
  const s = String(v ?? "").trim()
  return !s || EMPTY.test(s) ? "" : s
}

const gpuLabels = ["Model : ", "Type : ", "Driver : ", "Memory : ", "Frequency : "]
const gpuFieldWidth = Math.max(...gpuLabels.map(l => l.length)) * 7 + 10

export function GpuBox() {
  const model = createComputed(() => present(gpuModel()))
  const type = createComputed(() => present(gpuType()))
  const driver = createComputed(() => present(gpuDriver()))
  const integrated = createComputed(() => type().toLowerCase() === "integrated")

  const header = createComputed(() => {
    const t = present(gpuTemp())
    if (!t) return "GPU"
    return `GPU (${/°c$/i.test(t) ? t : `${t}°C`})`
  })

  const memory = createComputed(() => {
    const used = present(gpuMemUsed())
    const total = present(gpuMemTotal())
    // Intel iGPUs have no dedicated VRAM readout: gpuMemUsed stays empty and
    // gpuMemTotal carries the shared system-memory pool.
    if (used && total) return `${used}/${total} MiB`
    if (total) return integrated() ? `Shared · ${total}` : `${total} MiB`
    if (used) return `${used} MiB`
    return integrated() ? "Shared memory" : ""
  })

  const freq = createComputed(() => {
    const cur = present(gpuFreqCur())
    const max = present(gpuFreqMax())
    if (cur && max) return `${cur}/${max} MHz`
    if (cur) return `${cur} MHz`
    if (max) return `max ${max} MHz`
    return ""
  })

  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399} overflow={Gtk.Overflow.HIDDEN}>
      <label wrap xalign={0} ellipsize={3} maxWidthChars={50} class="section-header" label={header} />
      <box class="hr-line" />
      <box visible={createComputed(() => model() !== "")}>
        <label class="accent" xalign={1} widthRequest={gpuFieldWidth} label="Model : " />
        <box widthRequest={300}>
          <label ellipsize={3} maxWidthChars={42} singleLineMode class="gray2" xalign={0} hexpand
            label={model} />
        </box>
      </box>
      <box visible={createComputed(() => type() !== "")}>
        <label class="accent" xalign={1} widthRequest={gpuFieldWidth} label="Type : " />
        <label ellipsize={3} maxWidthChars={42} class="gray2" xalign={0} hexpand
          label={type} />
      </box>
      <box visible={createComputed(() => driver() !== "")}>
        <label class="accent" xalign={1} widthRequest={gpuFieldWidth} label="Driver : " />
        <label ellipsize={3} maxWidthChars={42} class="gray2" xalign={0} hexpand
          label={driver} />
      </box>
      <box visible={createComputed(() => memory() !== "")}>
        <label class="accent" xalign={1} widthRequest={gpuFieldWidth} label="Memory : " />
        <label ellipsize={3} maxWidthChars={42} class="gray2" xalign={0} hexpand
          label={memory} />
      </box>
      <box visible={createComputed(() => freq() !== "")}>
        <label class="accent" xalign={1} widthRequest={gpuFieldWidth} label="Frequency : " />
        <label ellipsize={3} maxWidthChars={42} class="gray2" xalign={0} hexpand
          label={freq} />
      </box>
    </box>
  )
}
