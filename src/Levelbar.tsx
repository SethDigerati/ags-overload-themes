import { Gtk } from "ags/gtk4"
import { createEffect } from "ags"
import Cairo from "gi://cairo"
import { accentRgb, orangeRgb } from "./theme"

export function Levelbar({ value }: { value: () => number }) {
  const area = new Gtk.DrawingArea()
  area.set_size_request(200, 10)
  area.hexpand = true
  area.valign = Gtk.Align.CENTER

  // Reuse the gradient until the fill width actually moves; rebuilding a
  // Cairo.LinearGradient on every draw was pure allocation churn (Graph
  // already caches this way).
  let cachedFillW = -1
  let cachedGradient: any = null

  area.set_draw_func((_self: Gtk.DrawingArea, cr: any, w: number, h: number) => {
    const v = Math.min(1, Math.max(0, value()))
    const fillW = Math.max(0, v * w)

    if (fillW > 1) {
      if (fillW !== cachedFillW || !cachedGradient) {
        cachedFillW = fillW
        cachedGradient = new Cairo.LinearGradient(0, 0, fillW, 0)
        cachedGradient.addColorStopRGBA(0, accentRgb[0], accentRgb[1], accentRgb[2], 0)
        cachedGradient.addColorStopRGBA(1, accentRgb[0], accentRgb[1], accentRgb[2], 1)
      }
      cr.setSource(cachedGradient)
      cr.rectangle(0, 0, fillW, h)
      cr.fill()

      cr.moveTo(fillW, 0)
      cr.lineTo(fillW, h)
      cr.setLineWidth(1)
      cr.setSourceRGBA(orangeRgb[0], orangeRgb[1], orangeRgb[2], 1)
      cr.stroke()
    }
  })

  let last = -1
  createEffect(() => {
    const v = value()
    if (Math.abs(v - last) < 0.005) return
    last = v
    area.queue_draw()
  })

  return area
}
