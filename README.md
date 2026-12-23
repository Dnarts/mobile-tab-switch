# Mobile Tab Switch

![Swipe up from the editor toolbar to read another note, swipe across the island to resume editing, or tap to expand the bar. It folds after three idle seconds.](https://raw.githubusercontent.com/Dnarts/mobile-tab-switch/8d35a457ac42321f9fa778c4b04bc511ce6d1eb5/docs/gestures.gif)

[Watch the editor and reading view demo](https://raw.githubusercontent.com/Dnarts/mobile-tab-switch/8d35a457ac42321f9fa778c4b04bc511ce6d1eb5/docs/toolbar.gif) · [Watch the navigation island demo](https://raw.githubusercontent.com/Dnarts/mobile-tab-switch/8d35a457ac42321f9fa778c4b04bc511ce6d1eb5/docs/island.gif)

Swipe up on the toolbar above the keyboard to check your last tab. Swipe across the island to return to your draft with the cursor where you left it. Tap the island when you need the full navigation bar.

## Features

- **Navigation island** (phones, on by default). Tap the compact handle to expand the native navigation bar. It folds back after three idle seconds. Swipe directly on the handle to switch tabs without expanding it. The handle stays visible while scrolling and uses the current theme. Motion follows your reduced motion preference. Taps and successful bar swipes give haptic feedback on supported devices.
- To restore the standard bar while keeping swipe gestures, turn off **Settings → Mobile Tab Switch → Navigation island**. Like other gesture preferences, this setting syncs with the plugin's state files.
- On iPhone or Android with Native interface enabled, tap **+** on the expanded island to create a file. To include Base, enable **Settings → Mobile Tab Switch → Show Base in the + menu**. It is off by default.
- **Swipe left / right** on the note area or bottom navigation bar to switch to the previous or next tab.
- **Swipe up** on the mobile navigation bar or editor toolbar to toggle back to the **last active tab** (Alt-Tab style).
- **Cursor, focus & keyboard preservation**: returning to a tab in Edit mode restores the exact cursor/selection, scroll position, and soft keyboard state.
- **Cross-device position sync**: saves line-based scroll and cursor positions in per-device state files so synced vaults (e.g. Syncthing, Obsidian Sync) resume at the same place across devices and app restarts.
- **Conflict-free gesture handling**: ignores system edge-back gestures, open sidebars, modals, text selections, Excalidraw/Canvas, and horizontally scrollable tables/code blocks.
- **Command palette**: includes `Previous tab`, `Next tab`, and `Last tab` commands.

## Installation

### From Community Plugins
1. Open **Settings → Community plugins → Browse**.
2. Search for **Mobile Tab Switch**.
3. Click **Install**, then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them into `<Vault>/.obsidian/plugins/mobile-tab-switch/`.
3. Reload Obsidian and enable **Mobile Tab Switch** in **Settings → Community plugins**.

## Build

Run `npm run build` with Node.js 22 or later to generate `main.js` from `src/`. No dependencies are required. Check the output with `git diff --exit-code -- main.js`. The stylesheet ships unchanged.

## Reading state across devices

Each installation writes its own `state-<random-id>.json` in this plugin's folder.
Sync these files along with your vault. The installation ID and a retry copy of
local edits stay in Obsidian's device-local storage. Each file's newest position
wins by timestamp, even when you scroll back. Keep device clocks synchronized.
The plugin imports existing `data.json` and Syncthing conflict copies without
changing or deleting them. Older positions remain available in the original files.
It also reads conflict copies of device state. Restart or reload the plugin on
each device after upgrading. Devices running the old version cannot read new state.
These files contain vault paths and reading activity. Keep them private.

Run `npm test` to simulate offline edits, reconnection, restart and write recovery.

Gesture preferences merge by setting. Legacy preferences and the last tab use the source file modification time when individual timestamps are unavailable.
