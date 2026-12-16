# AGS Overload Themes

A complete rebuild of the Conky Overload system monitor as an AGS v3 (Aylur's GTK Shell) configuration for modern Linux desktops.

![GitHub repo size](https://img.shields.io/github/repo-size/SethDigerati/ags-overload-themes)
![GitHub license](https://img.shields.io/github/license/SethDigerati/ags-overload-themes)

## Screenshots

All values shown are fictional demo data — demo hardware, processes, network,
location, and listening history — rendered by the real widgets against a black
background. No real device or account information is depicted.

<table>
<tr>
<td valign="top" width="400">
<img src="assets/screenshots/system.png" width="400" alt="System widget"><br>
<em>System — weekday/clock header, kernel, battery, CPU</em>
</td>
<td valign="top" width="400">
<img src="assets/screenshots/network.png" width="400" alt="Network widget"><br>
<em>Network — status, SSID, latency, traffic graph</em>
</td>
</tr>
<tr>
<td valign="top" width="400">
<img src="assets/screenshots/cpu.png" width="400" alt="CPU widget"><br>
<em>CPU — per-core gauges and top processes</em>
</td>
<td valign="top" width="400">
<img src="assets/screenshots/memory.png" width="400" alt="Memory widget"><br>
<em>Memory — RAM/swap/disk, top memory processes, storage</em>
</td>
</tr>
<tr>
<td valign="top" width="400">
<img src="assets/screenshots/gpu.png" width="400" alt="GPU widget"><br>
<em>GPU — model, driver, memory, frequency</em>
</td>
<td valign="top" width="400">
<img src="assets/screenshots/music.png" width="400" alt="Music widget"><br>
<em>Music — now playing and recent listens</em>
</td>
</tr>
<tr>
<td valign="top" width="400">
<img src="assets/screenshots/weather.png" width="400" alt="Weather widget"><br>
<em>Weather — current conditions and 5-day forecast</em>
</td>
<td valign="top" width="400">
<img src="assets/screenshots/market.png" width="400" alt="Market widget"><br>
<em>Market — asset prices and change columns</em>
</td>
</tr>
<tr>
<td valign="top" width="400">
<img src="assets/screenshots/news.png" width="400" alt="News widget"><br>
<em>News — headlines by category</em>
</td>
<td valign="top" width="400">
<img src="assets/screenshots/quote.png" width="400" alt="Quote widget"><br>
<em>Quote — daily quote with author portrait</em>
</td>
</tr>
</table>

## Available Widgets

### Overload — System Monitor

- Multi-core CPU monitoring with per-core gauges
- Memory, swap, and disk usage with live graphs
- GPU monitoring (AMD, NVIDIA, Intel)
- Network speeds, connections, SSID, bitrate, latency
- System info: kernel, uptime, battery, thermal zones
- Weather forecasts with 5-day outlook
- Crypto ticker plus local-currency conversion
- Dark yellow-on-black theme with Iosevka font
- Fixed 399px columns, transparent background, optional contrast scrim
- Bounded, screen-fit columns: automatic compact modes, no scrolling
- Reveals wait for first data, so no widget flashes `N/A` on startup
- Fully reactive — powered by gnim signals

---

### News — Headlines Widget

- Latest headlines from FreeNewsApi.io
- 5,000 requests/day limit
- Background fetching with reactive updates
- Published time display

---

### Music — Multi-Provider Display

- ListenBrainz and Last.fm support
- Now-playing track display
- Recent listening history
- Album artwork via Cover Art Archive and iTunes
- Personal play statistics when the provider returns them

---

### Market — Crypto + FX

- Live crypto ticker for BTC, ETH, SOL, XRP, DOGE, and ADA via Binance
- 1h, 1d, 1w, 1m, and 1y change columns
- Local-currency conversion using open.er-api.com
- No API key required

---

### Quote — Daily Inspiration

- Daily inspirational quotes from ZenQuotes.io
- Optional API key; the free endpoint works without one
- 5-minute refresh with a local cache for instant startup
- Quote data is provided by **[ZenQuotes.io](https://zenquotes.io/)** and is
  attributed accordingly

---

## Quick Start

Prerequisites: AGS v3 (see [Install AGS](#install-ags)), a Wayland compositor
with layer-shell support, and the Smash Stadium font. Iosevka is optional and
falls back to monospace.

```bash
git clone https://github.com/SethDigerati/ags-overload-themes.git
cd ags-overload-themes

# 1. Font for the weekday header. Iosevka is optional; monospace is the fallback.
install -Dm644 "assets/Smash Stadium Font.ttf" \
  "$HOME/.local/share/fonts/Smash Stadium Font.ttf"
fc-cache -f

# 2. Create the AGS/gnim links and TypeScript types. A clean clone has no
#    node_modules; without this step the ags/gnim imports cannot resolve.
ags types -u -d .

# 3. Credentials. Only fill in the services you use.
cp .env.template .env
$EDITOR .env

# 4. Run.
ags run main.ts -g 4
```

`ags types -u -d .` creates `node_modules/ags` and `node_modules/gnim` symlinks
and updates `tsconfig.json`. Re-run it after moving the checkout or upgrading
AGS.

## Install AGS

```bash
# Arch Linux
yay -S aylurs-gtk-shell-git
```

To build AGS from source, use its npm and Meson build. There is no
`npm run build` step:

```bash
git clone --recursive https://github.com/Aylur/ags.git
cd ags
npm install
meson setup build
meson install -C build   # add sudo only if your install prefix needs it
```

## Widget Layout

Edit `config.ts` to arrange widgets between the two columns:

```ts
export const rightColumnWidgets = ["SystemBox", "CpuBox", "MemoryBox", "GpuBox"]
export const leftColumnWidgets = ["NetworkBox", "MusicBox", "WeatherBox", "MarketBox", "QuoteBox"]
```

News is opt-in: add `"NewsBox"` to either array. Reordering is a `config.ts`
change; the widget files themselves do not need editing.

### Column sizing and empty space

Both columns are fixed-width (a 399px layer surface; screenshots and docs round
this to 400px) and top-aligned. `box.column-body` reserves a 2px gutter on the
right, so no value or glyph sits on the edge. The Weather forecast stocks cells at
`50 + 100 + 55 + 50 + 55 + 55 = 365px`, plus a ~41px Rain% label; that ~406px
row is what pushed the left surface from 399px to 402px. `ColumnWindows.tsx`
trims those cells to `48 + 92 + 54 + 48 + 54 + 54 = 350px`, so Rain% can
right-align inside the 397px content box and the surface stays 399px.

Each column is sized by its own widgets, not stretched to the height of its
neighbour or the screen. Nothing uses `vexpand` or baseline alignment, so there
are no baseline gaps between widgets. The window is transparent, so leftover
space is wallpaper rather than an empty panel.

At startup `ColumnWindows.tsx` reads the monitor geometry, subtracts a 48px
reserve for the shell panel and margins, and bounds the column window to that
height. The columns do not scroll: below ~1300px of available height the
`Compact` CSS class shrinks the large type blocks, and below ~850px the
`Short` tier tightens further. At 1440p everything fits; on 768p-class
screens the lowest widgets may sit below the fold instead of behind a
scrollbar.

Revealers are gated on each widget's own first data — `procReady`/`sysReady`/
`gpuReady`/`netReady` for the hardware widgets, `weatherReady`, `marketReady`,
`musicReady`, `quoteReady`, and `newsReady` for the network-backed ones — and
there is no timeout that reveals `N/A` defaults. Once revealed, widgets still
slide down on the 50ms stagger with the 280ms fade.

## API Credentials

Copy [.env.template](.env.template) to `.env` and set the keys for the widgets
you use:

- `MUSIC_SOURCE` — optional; `listenbrainz` or `lastfm`. Leave empty to auto-select ListenBrainz, then Last.fm.
- `MUSIC_ENRICH_FROM_LASTFM` — `on`/`off`; fills missing ListenBrainz metadata from Last.fm. When on, displayed artist/track names are sent to Last.fm.
- `MUSIC_SHOW` — comma-separated rows: `duration`, `played`, `plays`, `artist_plays`. Defaults to `duration,played`; empty hides the metadata rows.
- `LISTENBRAINZ_USERNAME` — ListenBrainz username (public listens)
- `LISTENBRAINZ_TOKEN` — optional; enables authenticated ListenBrainz requests (`LISTENBRAINZ_API_KEY` is also accepted)
- `LASTFM_API_KEY` — Last.fm provider
- `LASTFM_USERNAME` — Last.fm provider
- `WEATHER_API_KEY` — required for Weather
- `WEATHER_NAME` — optional; pin a city instead of using geo-IP
- `WEATHER_LAT` / `WEATHER_LON` — optional; pin exact coordinates and skip geo-IP/geocoding
- `WEATHER_UNITS` — optional; `metric` (default), `imperial`, or `standard`
- `NEWS_API_KEY` — required for News; register at [FreeNewsApi.io](https://freenewsapi.io/user/register.php) (not newsapi.org)
- `ZENQUOTES_API_KEY` — optional; the free ZenQuotes endpoint works without a key
- `DEFAULT_INTERFACE` — optional network-interface override; empty auto-detects the default route

Weather defaults to metric (°C, km/h, km); `WEATHER_UNITS=imperial` switches
to °F/mph/mi, and `standard` uses Kelvin. Unrecognised values fall back to
metric. Do not commit your credentials.

## Polling and Caches

| Widget  | Source                          | Network | API Key | Refresh |
|---------|---------------------------------|---------|---------|---------|
| CPU     | `/proc/stat`, cpufreq, processes | No    | No      | 1s usage/cores/graph; 5s temps, frequency, process list |
| GPU     | sysfs, `lspci`, vendor tools     | No     | No      | 5s |
| Memory  | `/proc/meminfo`, filesystem stats, processes | No | No | 1s RAM/swap; 5s process list; 30s disk usage |
| Network | `/proc/net/dev`, `iw`, `ping`   | Yes     | No      | 1s speeds; 5s SSID/IP/bitrate/connections; 15s ping; 10min ISP |
| System  | clock, `/proc`, UPower, hwmon   | No      | No      | 1s clock; 5s hardware; 30s battery |
| Weather | OpenWeatherMap                  | Yes     | Yes     | 10 min |
| News    | FreeNewsApi.io                  | Yes     | Yes     | 5 min per topic; 4 topics ≈ 20 min full cycle; 1h pause on 429 |
| Music   | ListenBrainz / Last.fm          | Yes     | Optional | 30s feed; 1 min relative timestamps |
| Market  | Binance WebSocket + open.er-api.com | Yes | No | Live ticker; 10 min FX/history |
| Quote   | ZenQuotes.io                    | Yes     | Optional | 5 min; cached between polls |

Music artwork lives under `/tmp/ags/music/`, which is tmpfs and cleared on
reboot. The Weather location and Quote JSON/avatars live under the XDG cache
directory (`${XDG_CACHE_HOME:-~/.cache}/ags/weather/location.json` and
`.../ags/quote`), so they survive reboots. No credentials are written to any
cache.

## Repository Structure

```text
ags-overload-themes/
├── README.md
├── LICENSE
├── .env                     # local credentials (gitignored)
├── .env.template            # API credentials template
├── tsconfig.json            # TypeScript config
├── config.ts                # Widget layout & settings
├── data.ts                  # Polling logic & state
├── env.d.ts                 # TypeScript env declarations
├── main.ts                  # Entry point
├── style.css                # All widget styling
├── node_modules/            # AGS/gnim symlinks (created by `ags types`)
├── assets/
│   ├── screenshots/         # local captures; not linked from this README yet
│   ├── icons/               # Weather & UI icons
│   └── Smash Stadium Font.ttf
└── src/
    ├── util.ts              # GLib helpers
    ├── ColumnWindows.tsx    # Columns, screen-fit bounds, reveal stagger
    ├── Levelbar.tsx         # Cairo levelbar component
    ├── Graph.tsx            # Cairo graph component
    ├── System.tsx           # System widget
    ├── Cpu.tsx              # CPU widget
    ├── Memory.tsx           # Memory widget
    ├── Gpu.tsx              # GPU widget
    ├── Network.tsx          # Network widget
    ├── Weather.tsx          # Weather widget
    ├── Music.tsx            # Music widget
    ├── music/
    │   ├── model.ts         # Shared track/feed model
    │   ├── options.ts       # MUSIC_SHOW / enrichment options
    │   ├── http.ts          # JSON fetch helper
    │   ├── artwork.ts       # Cover art cache and resolution
    │   ├── lastfm.ts        # Last.fm provider
    │   ├── listenbrainz.ts  # ListenBrainz provider
    │   └── index.ts         # Provider registry and selection
    ├── News.tsx             # News widget
    ├── Market.tsx           # Market widget
    └── Quote.tsx            # Quote widget
```

## Styling

The default look is dark yellow-on-black with Iosevka and the Smash Stadium
weekday face. `style.css` owns all styling; `ColumnWindows.tsx` only chooses the
normal, `Compact`, or `Short` variant based on available height.

### Optional contrast scrim

The columns are transparent so the wallpaper shows through. If a bright
wallpaper makes text hard to read, append this to `style.css` (and tune the
alpha):

```css
window.LeftColumn,
window.RightColumn {
  background-color: rgba(0, 0, 0, 0.28);
  border-radius: 6px;
}
```

The scrim is optional; the shipped default remains fully transparent.

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.

## Acknowledgments

- **[TeejeeTech](http://teejeetech.blogspot.in/)** — Original Conky Overload theme inspiration
- **[SethDigerati/conky-themes-repo](https://github.com/SethDigerati/conky-themes-repo)** — Original Conky implementation
