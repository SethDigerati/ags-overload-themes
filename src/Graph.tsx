import { Gtk } from "ags/gtk4"
import { createEffect } from "ags"
import Cairo from "gi://cairo"

// Values are 0-100 percentages, so anything under half a point is invisible.
const EPSILON = 0.5
// A 1.5px stroke centred exactly on y = 0 or y = h is half clipped, and a
// full-scale sample would sit flush against the panel edge. Inset every
// point by less than a pixel.
const INSET = 0.75

export function Graph({ data, width, height, reversed, className, max }: { data: () => number[]; width: number; height: number; reversed?: boolean; className?: string; max?: number }) {
  const area = new Gtk.DrawingArea()
  area.set_size_request(width, height)
  area.hexpand = true
  area.add_css_class("graph")
  if (className) area.add_css_class(className)

  // A Cairo pattern is context-independent, so one instance serves every
  // frame at a given size. Charts have a fixed height, which means the fill
  // gradient is built once per chart instead of once per frame.
  let gradKey = ""
  let gradFill: any = null
  function fillGradient(w: number, h: number): any {
    const key = `${w}x${h}x${reversed ? 1 : 0}`
    if (gradKey !== key || !gradFill) {
      const gradient = new Cairo.LinearGradient(0, 0, 0, h)
      if (reversed) {
        gradient.addColorStopRGBA(0, 0.875, 0.753, 0.051, 0)
        gradient.addColorStopRGBA(1, 0.875, 0.753, 0.051, 1)
      } else {
        gradient.addColorStopRGBA(0, 0.875, 0.753, 0.051, 1)
        gradient.addColorStopRGBA(1, 0.875, 0.753, 0.051, 0)
      }
      gradFill = gradient
      gradKey = key
    }
    return gradFill
  }

  area.set_draw_func((_self: Gtk.DrawingArea, cr: any, w: number, h: number) => {
    const vals = data()
    if (vals.length < 2) return

    const n = vals.length
    const step = w / (n - 1)
    const top = INSET
    const bottom = Math.max(top, h - INSET)
    const span = bottom - top

    // A fixed ceiling keeps a percentage chart honest: 5% load draws a low
    // line instead of stretching to the top. Without one the chart keeps its
    // adaptive scale (memory, network rates), which have no natural maximum.
    const fixedMax = typeof max === "number" && Number.isFinite(max) && max > 0 ? max : 0

    // One pass: sanitise, clamp and find the adaptive scale.
    const fixed = new Array<number>(n)
    let scale = fixedMax || 1
    for (let i = 0; i < n; i++) {
      const raw = Number(vals[i])
      let v = Number.isFinite(raw) ? raw : 0
      if (v < 0) v = 0
      if (fixedMax) v = Math.min(v, fixedMax)
      fixed[i] = v
      if (!fixedMax && v > scale) scale = v
    }

    const ys = new Array<number>(n)
    for (let i = 0; i < n; i++) {
      const frac = scale > 0 ? fixed[i] / scale : 0
      ys[i] = reversed ? top + frac * span : bottom - frac * span
    }
    const yOrigin = reversed ? top : bottom

    cr.moveTo(0, yOrigin)
    for (let i = 0; i < n; i++) cr.lineTo(i * step, ys[i])
    cr.lineTo((n - 1) * step, yOrigin)
    cr.closePath()
    cr.setSource(fillGradient(w, h))
    cr.fill()
    // Drop the pattern reference from the context before it is reused for
    // the stroke, so nothing holds it past this call.
    cr.setSourceRGBA(1, 1, 1, 0)

    cr.moveTo(0, ys[0])
    for (let i = 1; i < n; i++) cr.lineTo(i * step, ys[i])
    cr.setLineWidth(1.5)
    cr.setSourceRGBA(1, 1, 1, 0.5)
    cr.stroke()
  })

  let lastFrame: number[] = []
  createEffect(() => {
    const vals = data()
    if (vals.length === lastFrame.length) {
      let same = true
      for (let i = 0; i < vals.length; i++) {
        // Match what the drawing path actually renders, so a NaN sample
        // cannot leave a stale line on screen.
        const a = Number.isFinite(Number(vals[i])) ? Number(vals[i]) : 0
        const b = Number.isFinite(Number(lastFrame[i])) ? Number(lastFrame[i]) : 0
        if (Math.abs(a - b) > EPSILON) { same = false; break }
      }
      if (same) return
    }
    lastFrame = vals
    area.queue_draw()
  })

  return area
}