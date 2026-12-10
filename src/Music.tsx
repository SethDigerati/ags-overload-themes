import { Gtk } from "ags/gtk4"
import { createState, createComputed, For } from "ags"
import { interval } from "ags/time"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { intervals } from "../config"
import { resolveSource, getLastfmState } from "./music/index"
import { BLUR_PLACEHOLDER, cleanupLegacy, ensureBlurPlaceholder } from "./music/artwork"
import {
  feedSignature,
  formatRelativeTime,
  type MusicProvider,
  type Track,
} from "./music/model"
import { MUSIC_OPTIONS } from "./music/options"
import { enrichFeed } from "./music/lastfm"

// Feed-level state. `checking` is only ever the initial value: every fetch
// exits through a publish or the watchdog below, so it cannot stick forever.
type FeedStatus = {
  kind: "checking" | "playing" | "paused" | "idle" | "error" | "no-source"
  detail?: string
  /** Unix seconds of the last successful poll. */
  lastUpdated?: number
  playsUnavailable?: boolean
  /** Last.fm enrichment is enabled but its capability probe failed. */
  enrichmentDown?: boolean
  /** Provider says playing, but the row metadata has not arrived yet. */
  pending?: boolean
}

const [tracks, setTracks] = createState<Track[]>([])
const [feedStatus, setFeedStatus] = createState<FeedStatus>({ kind: "checking" })
const [nowMs, setNowMs] = createState(Date.now())

const FETCH_TIMEOUT_MS = 45_000

let provider: MusicProvider | null = null
let _started = false
let _fetching = false
let _runId = 0
let _lastSig = ""
let _watchdog = 0
let _lastUpdated: number | undefined
let _lastStatus: FeedStatus = { kind: "checking" }
let _warnedPlays = false

function publish(next: FeedStatus): void {
  _lastStatus = next
  setFeedStatus(next)
}

function clearWatchdog(): void {
  if (_watchdog) {
    GLib.source_remove(_watchdog)
    _watchdog = 0
  }
}

// A hung socket must not leave `_fetching` true forever. The watchdog bumps
// the run id so the abandoned promise cannot publish stale data when (if) it
// finally resolves, then releases the poll gate and shows a terminal error.
function armWatchdog(active: MusicProvider, runId: number): void {
  clearWatchdog()
  _watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FETCH_TIMEOUT_MS, () => {
    _watchdog = 0
    if (!_fetching || runId !== _runId) return GLib.SOURCE_REMOVE
    _runId++
    _fetching = false
    console.warn(`music[${active.id}]: fetch timed out after ${FETCH_TIMEOUT_MS}ms`)
    publish({
      kind: "error",
      detail: "Timed out",
      lastUpdated: _lastUpdated,
      playsUnavailable: _lastStatus.playsUnavailable,
      enrichmentDown: _lastStatus.enrichmentDown,
    })
    return GLib.SOURCE_REMOVE
  })
}

function statusLabel(status: FeedStatus, now: number): string {
  const stamp = status.lastUpdated
    ? ` · ${formatRelativeTime(status.lastUpdated, now)}`
    : ""
  const notes = [
    status.playsUnavailable ? "no play data" : "",
    status.enrichmentDown ? "lastfm down" : "",
  ]
    .filter(Boolean)
    .join(" · ")
  const extra = notes ? ` · ${notes}` : ""
  switch (status.kind) {
    case "checking":
      return "… Checking"
    case "no-source":
      return "No music source"
    case "error":
      return `⚠ ${status.detail ?? "Unavailable"}${stamp}${extra}`
    case "playing":
      return status.pending ? "▶ Playing · metadata pending" : "▶ Playing"
    case "paused":
    case "idle":
      return "⏸ Paused"
  }
}

async function fetchMusic(): Promise<void> {
  const active = provider
  if (!active || _fetching) return
  _fetching = true
  const runId = ++_runId
  armWatchdog(active, runId)

  try {
    let feed = await active.fetchFeed()
    if (runId !== _runId) return

    if (MUSIC_OPTIONS.enrichFromLastfm && active.id !== "lastfm") {
      feed = await enrichFeed(feed)
      if (runId !== _runId) return
    }

    const sig = feedSignature(
      feed.nowPlaying,
      feed.tracks,
      feed.playback ?? "unknown",
      feed.nowPlayingSince,
      feed.nowPlayingPending ?? false,
    )

    const wantsPlays =
      MUSIC_OPTIONS.show.has("plays") || MUSIC_OPTIONS.show.has("artist_plays")
    const playsUnavailable =
      wantsPlays &&
      feed.tracks.length > 0 &&
      !feed.tracks.some((t) => t.playcount || t.artistPlaycount)
    const enrichmentDown =
      MUSIC_OPTIONS.enrichFromLastfm &&
      active.id !== "lastfm" &&
      getLastfmState().state === "unavailable"
    if (playsUnavailable && !_warnedPlays) {
      _warnedPlays = true
      const lastfm = getLastfmState()
      const why = !MUSIC_OPTIONS.enrichFromLastfm
        ? "MUSIC_ENRICH_FROM_LASTFM is off"
        : lastfm.state === "unavailable"
          ? lastfm.reason
          : "provider returned no play counts"
      console.warn(`music: play counts unavailable (${why})`)
    }

    if (sig !== _lastSig) {
      _lastSig = sig
      // Atomic publish: all rows swap in the same tick.
      setTracks(feed.tracks)
    }

    _lastUpdated = Math.floor(Date.now() / 1000)
    const kind =
      feed.playback === "playing"
        ? "playing"
        : feed.playback === "paused"
          ? "paused"
          : "idle"
    publish({
      kind,
      lastUpdated: _lastUpdated,
      playsUnavailable,
      enrichmentDown,
      pending: feed.nowPlayingPending ?? false,
    })
  } catch (e) {
    if (runId !== _runId) return
    console.error(`music[${active.id}] fetch:`, e)
    publish({
      kind: "error",
      detail: `${active.label} unavailable`,
      lastUpdated: _lastUpdated,
      playsUnavailable: _lastStatus.playsUnavailable,
      enrichmentDown: _lastStatus.enrichmentDown,
    })
  } finally {
    // Only the current run may release the gate or clear the watchdog; a
    // timed-out predecessor finishing late must not disarm its successor.
    if (runId === _runId) {
      clearWatchdog()
      _fetching = false
    }
  }
}

function poll(): void {
  fetchMusic().catch((e) => console.error("music poll:", e))
}

async function startMusic(): Promise<void> {
  if (_started) return
  _started = true

  cleanupLegacy()
  ensureBlurPlaceholder()
  interval(60_000, () => setNowMs(Date.now()))

  Gio.NetworkMonitor.get_default()?.connect(
    "network-changed",
    (_m: any, online: boolean) => {
      if (!online) {
        publish({ kind: "error", detail: "Offline", lastUpdated: _lastUpdated })
        return
      }
      poll()
    },
  )

  const resolved = await resolveSource()
  if (!resolved) {
    publish({ kind: "no-source" })
    return
  }
  provider = resolved
  // ListenBrainz exposes an authoritative playing-now endpoint, so poll it
  // faster than the general music interval. Last.fm has no equivalent and
  // stays on the slower cadence.
  interval(resolved.id === "listenbrainz" ? 15_000 : intervals.music, poll)
  poll()
}

startMusic().catch((e) => console.error("music start:", e))

export function MusicBox() {
  return (
    <box orientation={Gtk.Orientation.VERTICAL} widthRequest={399}>
      <label xalign={0} class="section-header" label="MUSIC" />
      <box class="hr-line" />
      {/* Never `wrap` on a label that also ellipsizes: Pango treats the two as
          mutually exclusive and silently drops the wrap, but leaving the
          contradictory attribute in place is a trap for the next edit. Widths
          are measured, not guessed — see the calibration note on Track. */}
      <label
        ellipsize={3}
        maxWidthChars={35}
        class="accent"
        label={createComputed(() => statusLabel(feedStatus(), nowMs()))}
        xalign={0}
      />
      <For each={tracks}>
        {(item, idx) => {
          const size = idx.peek() === 0 ? 100 : 80
          // 2px of padding on all four sides comes out of `.cover-frame`, so
          // the overlay must be `size + 4` to leave the art (and the
          // placeholder tile) an exact `size` content box. Art and placeholder
          // share that geometry, so rows never shift a pixel when a track
          // gains or loses artwork.
          const outerSize = size + 4
          const timeLabel = () => {
            if (item.listenedAt) return formatRelativeTime(item.listenedAt, nowMs())
            if (item.startedAt) return formatRelativeTime(item.startedAt, nowMs())
            return "now"
          }
          return (
            <box orientation={Gtk.Orientation.VERTICAL}>
              <box>
                <overlay
                  class={item.image ? "cover-frame has-art" : "cover-frame is-placeholder"}
                  widthRequest={outerSize}
                  heightRequest={outerSize}
                  halign={Gtk.Align.START}
                  valign={Gtk.Align.CENTER}
                  overflow={Gtk.Overflow.HIDDEN}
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
                  {/* No album: hide the row instead of printing "Unknown". */}
                  {item.album ? (
                    <box>
                      <label class="accent" label="Album: " xalign={0} />
                      <label ellipsize={3} maxWidthChars={32} class="gray3" label={item.album} xalign={0} hexpand />
                    </box>
                  ) : null}
                  {MUSIC_OPTIONS.show.has("duration") && item.duration ? (
                    <box>
                      <label class="accent" label="Duration: " xalign={0} />
                      <label ellipsize={3} maxWidthChars={30} class="gray3" label={item.duration} xalign={0} />
                    </box>
                  ) : null}
                  {MUSIC_OPTIONS.show.has("plays") && item.playcount ? (
                    <box>
                      <label class="accent" label="Plays: " xalign={0} />
                      <label ellipsize={3} maxWidthChars={30} class="gray3" label={`${item.playcount} plays`} xalign={0} />
                    </box>
                  ) : null}
                  {MUSIC_OPTIONS.show.has("artist_plays") && item.artistPlaycount ? (
                    <box>
                      <label class="accent" label="Artist plays: " xalign={0} />
                      <label ellipsize={3} maxWidthChars={28} class="gray3" label={`${item.artistPlaycount} plays`} xalign={0} />
                    </box>
                  ) : null}
                  {/* Keep the time on the now-playing row and the first recent
                      row; the two oldest visible rows stay compact. */}
                  {MUSIC_OPTIONS.show.has("played") && idx.peek() < 2 && (item.listenedAt || item.nowPlaying) ? (
                    <box>
                      <label
                        class="accent"
                        label={item.nowPlaying ? "Playing since: " : "Last listened: "}
                        xalign={0}
                      />
                      <label class="gray3" label={createComputed(timeLabel)} xalign={0} />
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
