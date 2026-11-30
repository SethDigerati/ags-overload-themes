import { Gtk } from "ags/gtk4"
import { createState, createComputed, For } from "ags"
import { interval } from "ags/time"
import Gio from "gi://Gio?version=2.0"
import { intervals } from "../config"
import { resolveSource } from "./music/index"
import { BLUR_PLACEHOLDER, cleanupLegacy, ensureBlurPlaceholder } from "./music/artwork"
import { feedSignature, formatRelativeTime, type Track } from "./music/model"

const [nowPlaying, setNowPlaying] = createState("Not Playing")
const [tracks, setTracks] = createState<Track[]>([])
const [nowMs, setNowMs] = createState(Date.now())

const provider = resolveSource()

let _fetching = false
let _runId = 0
let _lastSig = ""

async function fetchMusic(): Promise<void> {
  const active = provider
  if (!active || _fetching) return
  _fetching = true
  const runId = ++_runId
  try {
    const feed = await active.fetchFeed()
    if (runId !== _runId) return
    const sig = feedSignature(feed.nowPlaying, feed.tracks)
    if (sig === _lastSig) return
    _lastSig = sig
    // Atomic publish: status + art + metadata swap in the same tick.
    setTracks(feed.tracks)
    setNowPlaying(feed.nowPlaying ? "▶ Playing" : "⏸ Paused")
  } catch (e) {
    console.error(`music[${active.id}] fetch:`, e)
  } finally {
    _fetching = false
  }
}

if (provider) {
  const active = provider
  interval(60_000, () => setNowMs(Date.now()))
  interval(intervals.music, () =>
    fetchMusic().catch((e) => console.error(`music[${active.id}] poll:`, e)),
  )
  Gio.NetworkMonitor.get_default()?.connect("network-changed", (_m: any, online: boolean) => {
    if (online) {
      fetchMusic().catch((e) => console.error(`music[${active.id}] poll:`, e))
    }
  })
  cleanupLegacy()
  ensureBlurPlaceholder()
  fetchMusic().catch((e) => console.error(`music[${active.id}] init:`, e))
} else {
  setNowPlaying("Not configured")
}

export function MusicBox() {
  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label xalign={0} class="section-header" label="MUSIC" />
      <box class="hr-line" />
      {/* Never `wrap` on a label that also ellipsizes: Pango treats the two as
          mutually exclusive and silently drops the wrap, but leaving the
          contradictory attribute in place is a trap for the next edit. Widths
          are measured, not guessed — see the calibration note on Track. */}
      <label ellipsize={3} maxWidthChars={35} class="accent" label={createComputed(() => nowPlaying())} xalign={0} />
      <For each={tracks}>
        {(item, idx) => {
          const size = idx.peek() === 0 ? 100 : 80
          // 2px of padding on all four sides comes out of `.cover-frame`, so
          // the overlay must be `size + 4` to leave the art (and the
          // placeholder tile) an exact `size` content box. Art and placeholder
          // share that geometry, so rows never shift a pixel when a track
          // gains or loses artwork.
          const outerSize = size + 4
          const hasPlays = Boolean(item.playcount || item.artistPlaycount)
          const showDuration = Boolean(item.duration) && (idx.peek() === 0 || !hasPlays)
          return (
            <box orientation={Gtk.Orientation.VERTICAL}>
              <box>
                <overlay
                  class={item.image ? "cover-frame has-art" : "cover-frame is-placeholder"}
                  widthRequest={outerSize}
                  heightRequest={outerSize}
                  halign={Gtk.Align.START}
                  valign={Gtk.Align.CENTER}
                >
                  {/* Same <image> widget + pixelSize in both branches: cached
                      art when available, pre-blurred SVG tile otherwise. */}
                  <image
                    class="cover-art"
                    file={item.image || BLUR_PLACEHOLDER}
                    pixelSize={size}
                    halign={Gtk.Align.CENTER}
                    valign={Gtk.Align.CENTER}
                  />
                  {/* Always rendered (empty + transparent with art) so no JSX
                      fragment is needed to split main vs overlay children. */}
                  <label
                    $type="overlay"
                    class={item.image ? "hidden-icon" : "placeholder-icon"}
                    label={item.image ? "" : "♪"}
                    halign={Gtk.Align.CENTER}
                    valign={Gtk.Align.CENTER}
                    xalign={0.5}
                    yalign={0.5}
                  />
                </overlay>
                <box class="track-details" orientation={Gtk.Orientation.VERTICAL} hexpand valign={Gtk.Align.CENTER}>
                  {/* `maxWidthChars` is measured, not guessed: against the 399px
                      column with the 104px idx-0 cover and the widest caption
                      ("Artist: ", 8 chars). At Iosevka 10.5pt the advance is
                      exactly 7px, so this row wants 400px at 34 chars — 1px over.
                      32 lands at 386px, leaving ~13px of headroom for font
                      metric rounding. */}
                  <box>
                    <label class="accent" label="Track: " xalign={0} />
                    <label ellipsize={3} maxWidthChars={32} class="gray2" label={item.track} xalign={0} hexpand />
                  </box>
                  <box>
                    <label class="accent" label="Artist: " xalign={0} />
                    <label ellipsize={3} maxWidthChars={32} class="gray3" label={item.artist} xalign={0} hexpand />
                  </box>
                  <box>
                    <label class="accent" label="Album: " xalign={0} />
                    <label ellipsize={3} maxWidthChars={32} class="gray3" label={item.album} xalign={0} hexpand />
                  </box>
                  {showDuration ? (
                    <box>
                      <label class="accent" label="Duration: " xalign={0} />
                      <label ellipsize={3} maxWidthChars={10} class="gray3" label={item.duration} xalign={0} />
                    </box>
                  ) : null}
                  {idx.peek() === 0 && item.source === "listenbrainz" && item.listenedAt ? (
                    <box>
                      <label class="accent" label="Played: " xalign={0} />
                      <label
                        class="gray3"
                        label={createComputed(() => formatRelativeTime(item.listenedAt!, nowMs()))}
                        xalign={0}
                      />
                    </box>
                  ) : null}
                  {item.playcount || item.artistPlaycount ? (
                    <box>
                      {item.playcount ? (
                        <label class="accent" label="Plays: " xalign={0} />
                      ) : null}
                      {item.playcount ? (
                        <label ellipsize={3} maxWidthChars={10} class="gray3" label={item.playcount} xalign={0} />
                      ) : null}
                      {item.artistPlaycount ? (
                        <label class="accent" label="Artist plays: " xalign={0} />
                      ) : null}
                      {item.artistPlaycount ? (
                        <label ellipsize={3} maxWidthChars={10} class="gray3" label={item.artistPlaycount} xalign={0} />
                      ) : null}
                    </box>
                  ) : null}
                </box>
              </box>
              {idx.peek() === 0 && <box class="hr-line" />}
            </box>
          )
        }}
      </For>
    </box>
  )
}
