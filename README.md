# Mobile Tab Switch

Switch between open tabs on mobile using natural touch gestures, jump back to your previous tab, and keep your cursor and reading position across tab switches, restarts, and devices.

## Features

- **Swipe left / right** on the note area or bottom navigation bar to switch to the previous or next tab.
- **Swipe up** on the mobile navigation bar or editor toolbar to toggle back to the **last active tab** (Alt-Tab style).
- **Cursor, focus & keyboard preservation**: returning to a tab in Edit mode restores the exact cursor/selection, scroll position, and soft keyboard state.
- **Cross-device position sync**: saves line-based scroll and cursor positions in `data.json` so synced vaults (e.g. Syncthing, Obsidian Sync) resume at the same place across devices and app restarts.
- **Conflict-free gesture handling**: ignores system edge-back gestures, open sidebars, modals, text selections, Excalidraw/Canvas, and horizontally scrollable tables/code blocks.
- **Command palette**: includes `Previous tab`, `Next tab`, and `Last tab` commands.

## Installation

### From Community Plugins (once published)
1. Open **Settings → Community plugins → Browse**.
2. Search for **Mobile Tab Switch**.
3. Click **Install**, then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them into `<Vault>/.obsidian/plugins/mobile-tab-switch/`.
3. Reload Obsidian and enable **Mobile Tab Switch** in **Settings → Community plugins**.

## Build

Run `npm run build` with Node.js 22 or later to generate `main.js` from `src/`. No dependencies are required. Check the output with `git diff --exit-code -- main.js`. The stylesheet ships unchanged.
