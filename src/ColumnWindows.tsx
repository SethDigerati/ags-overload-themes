import app from "ags/gtk4/app"
import { Astal, Gdk, Gtk } from "ags/gtk4"
import { createEffect, createState, type Accessor } from "ags"
import { timeout } from "ags/time"
import { rightColumnWidgets, leftColumnWidgets } from "../config"
import { procReady, sysReady, gpuReady, netReady } from "../data"
import { SystemBox } from "./System"
import { CpuBox } from "./Cpu"
import { GpuBox } from "./Gpu"
import { MemoryBox } from "./Memory"
import { NetworkBox } from "./Network"
import { WeatherBox, weatherReady } from "./Weather"
import { MusicBox, musicReady } from "./Music"
import { MarketBox, marketReady } from "./Market"
import { QuoteBox, quoteReady } from "./Quote"
import { NewsBox, newsReady } from "./News"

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
// its own first data. Every widget has a signal: the hardware widgets use the
// fine-grained data.ts signals (each flips as soon as its own first data
// lands, instead of all waiting for the slowest discovery step), and the
// network-backed widgets flip on their first settled fetch.
const readiness: Record<string, Accessor<boolean> | undefined> = {
  SystemBox: sysReady,
  CpuBox: procReady,
  MemoryBox: procReady,
  GpuBox: gpuReady,
  NetworkBox: netReady,
  WeatherBox: weatherReady,
  MarketBox: marketReady,
  MusicBox: musicReady,
  QuoteBox: quoteReady,
  NewsBox: newsReady,
}

const STAGGER_MS = 50
const REVEAL_MS = 280

// Gdk 4 exposes monitor geometry but not a work area, so bound every column to
// the shortest monitor's height minus a fixed reserve for the shell panel.
// The columns are not scrollable: the surface is exactly this tall, compact
// typography kicks in below COMPACT_BELOW, and on very short screens the
// lowest widgets sit below the fold instead of behind a scrollbar.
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
    // Preserve the height request: graphs are DrawingAreas that ask for
    // 399x50/399x40, and passing -1 here collapsed them to zero height.
    const [, height] = root.get_size_request()
    root.set_size_request(COLUMN_CONTENT_WIDTH, height)
  }
  let node = root.get_first_child()
  while (node) {
    fitColumnWidths(node)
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

  let entered = false
  createEffect(() => {
    const show = slotReady() && dataReady()
    if (show && !entered) {
      entered = true
      child.add_css_class("widget-enter")
    }
    revealer.revealChild = show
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
  const short = maxContentHeight < 850

  // No scroller: the window surface is bounded to the usable height and the
  // body box is its direct child, so nothing can be scrolled. Revealer
  // children that have not revealed yet take no height, which also keeps the
  // still-loading widgets from pushing revealed ones around.
  const classes = [className, compact ? "Compact" : "", short ? "Short" : ""].filter(Boolean).join(" ")
  return (
    <window visible name={name} class={classes}
      anchor={anchor} marginRight={marginRight} widthRequest={COLUMN_WIDTH}
      heightRequest={maxContentHeight}
      exclusivity={Astal.Exclusivity.NORMAL} layer={Astal.Layer.BOTTOM}
      application={app} resizable={false}>
      <box class="column-body" orientation={Gtk.Orientation.VERTICAL}
        spacing={compact ? 0 : 2}>
        {names.map((widget, i) => {
          const W = widgetMap[widget]
          return W ? <Reveal index={i} name={widget} child={<W />} /> : null
        })}
      </box>
    </window>
  )
}

export const RightCol = () => (
  <Column names={rightColumnWidgets} name="right-column" anchor={TOP | RIGHT} className="RightColumn" marginRight={0} />
)

export const LeftCol = () => (
  <Column names={leftColumnWidgets} name="left-column" anchor={TOP | LEFT} className="LeftColumn" marginRight={0} />
)
