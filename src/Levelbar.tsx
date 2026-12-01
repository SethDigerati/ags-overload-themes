import { Gtk } from "ags/gtk4"
import { createEffect } from "ags"
import Cairo from "gi://cairo"

// Half a 1.5px marker stroke, so the marker at 100% is still on-screen.
const INSET = 0.75

export function Levelbar({ value }: { value: () => number }) {
  const area = new Gtk.DrawingArea()
  area.set_size_request(200, 10)
  area.hexpand = true
  area.valign = Gtk.Align.CENTER

  area.set_draw_func((_self: Gtk.DrawingArea, cr: any, w: number, h: number) => {
    const raw = Number(value())
    const v = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0
    const fillW = Math.max(0, v * w)

    // Faint track: without it a 0% bar is indistinguishable from an empty
    // widget, and the drawing area has no border of its own.
    cr.setSourceRGBA(1, 0.878, 0.125, 0.12)
    cr.rectangle(0, 0, w, h)
    cr.fill()

    if (fillW > 0) {
      // The old gradient started at alpha 0, so the first pixels of every
      // fill were invisible. Start at 0.6 so even a 1-2% bar reads as filled.
      const gradient = new Cairo.LinearGradient(0, 0, Math.max(fillW, 1), 0)
      gradient.addColorStopRGBA(0, 1, 0.878, 0.125, 0.6)
      gradient.addColorStopRGBA(1, 1, 0.878, 0.125, 1)
      cr.setSource(gradient)
      cr.rectangle(0, 0, fillW, h)
      cr.fill()
      cr.setSourceRGBA(1, 1, 1, 0)
    }

    // Marker stays visible at both ends: at 100% a line centred on x = w
    // would be half clipped by the edge.
    const markerX = Math.min(w - INSET, Math.max(INSET, fillW))
    cr.moveTo(markerX, 0)
    cr.lineTo(markerX, h)
    cr.setLineWidth(1.5)
    cr.setSourceRGBA(1, 1, 1, 1)
    cr.stroke()
  })

  let last = -1
  createEffect(() => {
    const raw = Number(value())
    const v = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0
    if (Math.abs(v - last) < 0.005) return
    last = v
    area.queue_draw()
  })

  return area
}
