import app from "ags/gtk4/app"
import { Astal, Gdk, Gtk } from "ags/gtk4"
import { createEffect, createState, type Accessor } from "ags"
import { interval, timeout } from "ags/time"
import Pango from "gi://Pango?version=1.0"
import { rightColumnWidgets, leftColumnWidgets } from "../config"
import { hwReady } from "../data"
import { SystemBox } from "./System"
import { CpuBox } from "./Cpu"
import { GpuBox } from "./Gpu"
import { MemoryBox } from "./Memory"
import { NetworkBox } from "./Network"
import { WeatherBox, weatherReady } from "./Weather"
import { MusicBox } from "./Music"
import { MarketBox, marketReady } from "./Market"
import { QuoteBox } from "./Quote"
import { NewsBox } from "./News"

const { TOP, RIGHT, LEFT } = Astal.WindowAnchor

// Column geometry. 399px is the surface target; box.column-body (style.css)
// reserves a 2px gutter on the right inside that width, so no glyph or value
// touches the edge. Keep the two values in sync.
const COLUMN_WIDTH = 399
const COLUMN_PAD_RIGHT = 2
const COLUMN_CONTENT_WIDTH = COLUMN_WIDTH - COLUMN_PAD_RIGHT
const COMPACT_BELOW = 1300 // available height that triggers compact typography
const SCREEN_RESERVE = 48  // top panel (30px) + margins + bottom safety strip
const MIN_COLUMN_HEIGHT = 320
const FALLBACK_SCREEN_HEIGHT = 1080

const widgetMap: Record<string, any> = {
  SystemBox, CpuBox, MemoryBox, GpuBox,
  NetworkBox, MusicBox, WeatherBox,
  MarketBox, QuoteBox, NewsBox,
}

// A widget reveals once it is both far enough down the stagger queue and past
// its own first data. Widgets with no signal below fall back to the stagger
// slot alone, so the cascade still reads as a cascade.
const readiness: Record<string, Accessor<boolean> | undefined> = {
  SystemBox: hwReady,
  CpuBox: hwReady,
  MemoryBox: hwReady,
  GpuBox: hwReady,
  NetworkBox: hwReady,
  WeatherBox: weatherReady,
  MarketBox: marketReady,
}

const STAGGER_MS = 60
const REVEAL_MS = 250

// Gdk 4 exposes monitor geometry but not a work area, so bound every column to
// the shortest monitor's height minus a fixed reserve for the shell panel.
// That keeps the surface on-screen on 1440/1080/768 and lets the scroller take
// over instead of pushing the last headers past the bottom edge.
function usableColumnHeight(): number {
  const display = Gdk.Display.get_default()
  if (!display) return FALLBACK_SCREEN_HEIGHT - SCREEN_RESERVE

  const monitors = display.get_monitors()
  let shortest = Number.POSITIVE_INFINITY
  for (let i = 0; i < monitors.get_n_items(); i++) {
    const height = (monitors.get_item(i) as any)?.get_geometry()?.height
    if (height) shortest = Math.min(shortest, height)
  }

  const screenHeight = Number.isFinite(shortest) ? shortest : FALLBACK_SCREEN_HEIGHT
  return Math.max(MIN_COLUMN_HEIGHT, screenHeight - SCREEN_RESERVE)
}

// Widget roots and several internal rows request the full 399px column. With
// the 2px body gutter those requests would push the layer surface back to
// 401-402px, so every "fill the column" request is reduced by the gutter. The
// widest real budget is Market's 396px, which still fits in 397px.
function requestedWidth(widget: Gtk.Widget): number {
  const anyWidget = widget as any
  try {
    if (typeof anyWidget.get_width_request === "function") {
      return Number(anyWidget.get_width_request()) || 0
    }
  } catch {}
  try {
    const width = anyWidget.width_request ?? anyWidget.widthRequest
    return typeof width === "number" ? width : 0
  } catch {}
  return 0
}

function fitColumnWidths(root: Gtk.Widget): void {
  if (requestedWidth(root) >= COLUMN_WIDTH) {
    root.set_size_request(COLUMN_CONTENT_WIDTH, -1)
  }
  let node = root.get_first_child()
  while (node) {
    fitColumnWidths(node)
    node = node.get_next_sibling()
  }
}

// Weather.tsx's forecast cells are the only width-requested labels in that
// widget. Their stock 50/100/55/50/55/55 columns plus the Rain% label need
// ~409px, which is why the left surface used to grow to 402px. Shrink just
// those cells to 48/92/54/48/54/54 (350px); Rain% is right-aligned in the
// remaining 397px content box, so it still ends at the 2px gutter.
const FORECAST_WIDTHS: Record<number, number> = {
  50: 48,
  100: 92,
  55: 54,
}

function fitWeatherForecast(root: Gtk.Widget): void {
  let node = root.get_first_child()
  while (node) {
    if (node instanceof Gtk.Label) {
      const stock = requestedWidth(node)
      const fitted = FORECAST_WIDTHS[stock]
      if (fitted) node.set_size_request(fitted, -1)
    }
    fitWeatherForecast(node)
    node = node.get_next_sibling()
  }
}

// Process tables and forecast rows are built after the first data poll, and
// can be rebuilt when their lists change. Keep one low-frequency pass over the
// mounted widgets so new 399px rows cannot push the surface past 399px again.
const columnRoots = new Set<Gtk.Widget>()
const weatherRoots = new Set<Gtk.Widget>()
let widthWatchStarted = false

function watchColumnWidths(root: Gtk.Widget, isWeather: boolean): void {
  columnRoots.add(root)
  if (isWeather) weatherRoots.add(root)
  if (widthWatchStarted) return
  widthWatchStarted = true
  interval(2000, () => {
    for (const node of columnRoots) fitColumnWidths(node)
    for (const node of weatherRoots) fitWeatherForecast(node)
  })
}

// Weather.tsx sets both wrap and ellipsize on its city and condition labels.
// GTK ignores ellipsize while wrap is on, which lets long text grow the row and
// reintroduce the width/height overflow this layout is meant to bound. Clear
// wrap only for that widget, so the declared ellipsize takes effect.
function normalizeWeatherLabels(root: Gtk.Widget): void {
  let node: Gtk.Widget | null = root.get_first_child()
  while (node) {
    if (node instanceof Gtk.Label) {
      const label = node as any
      const wrap = typeof label.get_wrap === "function" ? label.get_wrap() : false
      const ellipsize = typeof label.get_ellipsize === "function" ? label.get_ellipsize() : 0
      if (wrap && ellipsize !== Pango.EllipsizeMode.NONE) node.set_wrap(false)
    }
    normalizeWeatherLabels(node)
    node = node.get_next_sibling()
  }
}

function Reveal({ index, name, child }: { index: number; name: string; child: Gtk.Widget }) {
  const ready = readiness[name]
  const revealer = new Gtk.Revealer({
    transitionType: Gtk.RevealerTransitionType.SLIDE_DOWN,
    transitionDuration: REVEAL_MS,
    revealChild: false,
  })
  revealer.set_child(child)

  fitColumnWidths(child)
  if (name === "WeatherBox") {
    normalizeWeatherLabels(child)
    fitWeatherForecast(child)
  }
  watchColumnWidths(child, name === "WeatherBox")

  const [slotReady, setSlotReady] = createState(false)
  // Widgets without a readiness signal only need their stagger slot. Widgets
  // with one stay hidden until data lands: no 1200ms grace that would expose
  // Weather/Market N/A defaults.
  const [dataReady, setDataReady] = createState(ready ? ready() : true)

  const at = index * STAGGER_MS
  timeout(at, () => setSlotReady(true))

  if (ready) {
    createEffect(() => {
      if (ready()) setDataReady(true)
    })
  }

  createEffect(() => {
    revealer.revealChild = slotReady() && dataReady()
  })

  return revealer
}

function Column({ names, name, anchor, className, marginRight }: {
  names: string[]
  name: string
  anchor: number
  className: string
  marginRight: number
}) {
  const maxContentHeight = usableColumnHeight()
  const compact = maxContentHeight < COMPACT_BELOW

  // Horizontal EXTERNAL caps the scroller's minimum at 399px without drawing a
  // bar. NEVER would let a later 399px row widen the layer surface again;
  // EXTERNAL clips the last 2px instead.
  return (
    <window visible name={name} class={compact ? `${className} Compact` : className}
      anchor={anchor} marginRight={marginRight} widthRequest={COLUMN_WIDTH}
      exclusivity={Astal.Exclusivity.NORMAL} layer={Astal.Layer.BOTTOM}
      application={app} resizable={false}>
      <scrolledwindow
        class="column-scroll"
        widthRequest={COLUMN_WIDTH}
        hscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
        vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
        propagateNaturalHeight
        maxContentHeight={maxContentHeight}>
        <box class="column-body" orientation={Gtk.Orientation.VERTICAL}
          spacing={compact ? 0 : 2}>
          {names.map((widget, i) => {
            const W = widgetMap[widget]
            return W ? <Reveal index={i} name={widget} child={<W />} /> : null
          })}
        </box>
      </scrolledwindow>
    </window>
  )
}

export const RightCol = () => (
  <Column names={rightColumnWidgets} name="right-column" anchor={TOP | RIGHT} className="RightColumn" marginRight={0} />
)

export const LeftCol = () => (
  <Column names={leftColumnWidgets} name="left-column" anchor={TOP | LEFT} className="LeftColumn" marginRight={0} />
)
