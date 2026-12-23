"use strict";

// One writer per installation. Obsidian's vault-local storage is not a synced file.
class DeviceState {
  constructor(plugin, field, defaults = {}) {
    this.app = plugin.app;
    this.io = this.app.vault.adapter;
    this.dir = plugin.manifest.dir || this.app.vault.configDir + '/plugins/' + plugin.manifest.id;
    this.key = plugin.manifest.id + '.device-state.v1';
    this.field = field;
    this.defaults = defaults;
    this.files = Object.create(null);
    this.settings = { ...defaults };
    this.best = new Map();
    this.own = new Map();
    this.queue = Promise.resolve();
    const cache = this.app.loadLocalStorage(this.key);
    this.device = /^[a-f0-9]{32}$/.test(cache?.id) ? cache.id :
      Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    this.output = this.dir + '/state-' + this.device + '.json';
    if (cache?.id === this.device && Array.isArray(cache.rows))
      for (const row of cache.rows) this.merge(row, true);
    this.cache();
  }

  cache() {
    // Keep unsent local edits across mobile suspension. Never overwrite a shared
    // fallback file if this device cannot persist its identity.
    try {
      this.app.saveLocalStorage(this.key, { id: this.device, rows: [...this.own.values()] });
    } catch (error) { this.warn(error); }
  }

  warn(error) {
    console.warn(this.field, error);
    if (!this.warned) {
      this.warned = true;
      new Notice('Could not sync reading state. Existing files have been kept.');
    }
  }

  valid(row) {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [key, at, value] = row;
    if (typeof key !== 'string' || !Number.isSafeInteger(at) || at < 0) return false;
    if (key === 'last') return typeof value === 'string';
    if (key.startsWith('s:')) {
      const name = key.slice(2);
      return Object.hasOwn(this.defaults, name) && typeof value === typeof this.defaults[name];
    }
    if (!key.startsWith('f:') || !key.slice(2) || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    return this.field === 'scrollPositions' ? Number.isFinite(value.y) :
      ['source', 'preview'].includes(value.mode);
  }

  merge(row, local) {
    if (!this.valid(row)) return;
    const [key, at, value] = row;
    // A deterministic tie-break also works for old conflict files with equal clocks.
    const wins = old => !old || at > old[1] ||
      (at === old[1] && JSON.stringify(value) > JSON.stringify(old[2]));
    if (local && wins(this.own.get(key))) this.own.set(key, row);
    if (!wins(this.best.get(key))) return;
    this.best.set(key, row);
    if (key === 'last') this.last = value;
    else if (key.startsWith('s:')) this.settings[key.slice(2)] = value;
    else {
      const pos = { ...value, at };
      if (this.field === 'scrollPositions') {
        pos.y = Math.max(0, Math.round(value.y));
        pos.ratio = Number.isFinite(value.ratio) ? Math.min(1, Math.max(0, value.ratio)) : 0;
        pos.vw = Number.isFinite(value.vw) ? Math.round(value.vw) : 0;
      }
      this.files[key.slice(2)] = pos;
    }
  }

  edit(key, value) {
    const at = Math.max(Date.now(), (this.best.get(key)?.[1] || 0) + 1);
    this.merge([key, at, value], true);
    this.cache();
    return at;
  }

  legacy(data, modified) {
    for (const [path, pos] of Object.entries(data[this.field] || {})) {
      this.merge(['f:' + path, pos?.at ?? 0, pos], true);
    }
    if (this.field !== 'savedFiles') return;
    // Pre-migration settings and last-tab paths had no individual timestamps.
    for (const k of Object.keys(this.defaults)) {
      if (Object.hasOwn(data, k)) this.merge(['s:' + k, modified, data[k]], true);
    }
    if (data.lastFilePath) this.merge(['last', modified, data.lastFilePath], true);
  }

  sync(write = false) {
    this.queue = this.queue.then(async () => {
      const { files } = await this.io.list(this.dir);
      let previous = null, writable = true;
      for (const path of files) {
        const name = path.split('/').pop();
        const match = /^(data|state-([a-f0-9]{32}))(?:[.]sync-conflict-[\w-]+)?[.]json$/.exec(name);
        if (!match) continue;
        try {
          const raw = await this.io.read(path);
          const data = JSON.parse(raw);
          if (match[1] === 'data') {
            const stat = await this.io.stat(path);
            this.legacy(data, Math.floor(stat?.mtime || 0));
          } else {
            if (data.version !== 1 || data.id !== match[2] || !Array.isArray(data.rows) ||
                !data.rows.every(row => this.valid(row))) throw Error('Invalid device state');
            for (const row of data.rows) this.merge(row, data.id === this.device);
            if (path === this.output) previous = raw;
          }
        } catch (error) {
          if (path === this.output) writable = false;
          this.warn(error);
        }
      }
      if (!write || !writable || !this.own.size) return;
      const rows = [...this.own.values()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
      const next = JSON.stringify({ version: 1, id: this.device, rows });
      this.cache();
      if (next === previous) return;
      if (previous === null && await this.io.exists(this.output)) return;
      await this.io.write(this.output, next);
    }).catch(error => this.warn(error));
    return this.queue;
  }
}


const { Plugin, PluginSettingTab, Setting, Notice, Platform } = require("obsidian");

const DEFAULT_SETTINGS = {
  minSwipeDistance: 65,
  minBarSwipeUpDistance: 36,
  edgeMargin: 28,
  wrapAround: true,
  blockSidebarSwipe: true,
  showIndicator: true,
  invertDirection: false,
  swipeUpLastTab: true,
  navbarIsland: true,
  showBaseInMenu: false,
  mobileOnly: false,
};

class MobileSwitchPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    if (Platform.isMobile) this.installAutoHide();
    this.islandReady = Platform.isMobile && !Platform.isTablet;
    this.syncNavbarIsland();

    this.gesture = null;
    this.pillEl = null;
    this.pillHideTimer = null;
    this.saveStateTimer = 0;
    this.leafStates = new WeakMap();
    this.appliedTimestamps = new WeakMap();
    this.currentLeaf = null;
    this.lastLeaf = null;

    this.app.workspace.onLayoutReady(async () => {
      await this.syncFromDisk();
      const ctx = this.getTabContext();
      if (ctx) {
        this.currentLeaf = ctx.leaf;
        await this.restorePersistedLeaf(ctx.leaf, false);
        if (this.lastFilePath) {
          const prev = ctx.tabs.find(
            (t) => t !== ctx.leaf && t.view?.file?.path === this.lastFilePath
          );
          if (prev) this.lastLeaf = prev;
        }
      }
    });

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", async (leaf) => {
        if (!leaf || !this.isRootLeaf(leaf)) return;
        if (this.currentLeaf && this.currentLeaf !== leaf) {
          this.captureLeafState(this.currentLeaf, true);
          this.lastLeaf = this.currentLeaf;
          const prevPath = this.currentLeaf.view?.file?.path;
          if (prevPath) {
            this.lastFilePath = prevPath;
            this.positions.edit('last', prevPath);
            this.scheduleSaveState();
          }
        }
        this.currentLeaf = leaf;
        await this.restorePersistedLeaf(leaf, true);
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-open", async () => {
        const ctx = this.getTabContext();
        if (ctx) await this.restorePersistedLeaf(ctx.leaf, true);
      })
    );

    const saveCurrentAndFlush = () => {
      const ctx = this.getTabContext();
      if (ctx) this.captureLeafState(ctx.leaf, true);
      this.flushSavedState();
    };

    const syncActiveIfNewer = async () => {
      const ctx = this.getTabContext();
      if (ctx) await this.restorePersistedLeaf(ctx.leaf, true);
    };

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.hidden) {
        saveCurrentAndFlush();
      } else {
        syncActiveIfNewer();
      }
    });

    this.registerDomEvent(window, "blur", saveCurrentAndFlush);
    this.registerDomEvent(window, "focus", syncActiveIfNewer);

    // Periodically capture scroll position while reading/editing on Mac or Android
    this.registerInterval(
      window.setInterval(() => {
        if (document.hidden) return;
        const ctx = this.getTabContext();
        if (ctx) this.captureLeafState(ctx.leaf, true);
      }, 3000)
    );

    this.onTouchStart = this.handleTouchStart.bind(this);
    this.onTouchMove = this.handleTouchMove.bind(this);
    this.onTouchEnd = this.handleTouchEnd.bind(this);
    this.onTouchCancel = this.handleTouchCancel.bind(this);

    document.addEventListener("touchstart", this.onTouchStart, {
      capture: true,
      passive: true,
    });
    document.addEventListener("touchmove", this.onTouchMove, {
      capture: true,
      passive: false,
    });
    document.addEventListener("touchend", this.onTouchEnd, {
      capture: true,
      passive: false,
    });
    document.addEventListener("touchcancel", this.onTouchCancel, {
      capture: true,
      passive: true,
    });

    this.addCommand({
      id: "switch-previous-tab",
      name: "Previous tab",
      callback: () => this.switchTab(-1),
    });

    this.addCommand({
      id: "switch-next-tab",
      name: "Next tab",
      callback: () => this.switchTab(1),
    });

    this.addCommand({
      id: "switch-last-tab",
      name: "Last tab",
      callback: () => this.switchToLastTab(),
    });

    this.addSettingTab(new MobileSwitchSettingTab(this.app, this));
  }

  onunload() {
    this.islandReady = false;
    this.syncNavbarIsland();
    const ctx = this.getTabContext();
    if (ctx) this.captureLeafState(ctx.leaf, true);
    this.flushSavedState();

    document.removeEventListener("touchstart", this.onTouchStart, {
      capture: true,
    });
    document.removeEventListener("touchmove", this.onTouchMove, {
      capture: true,
    });
    document.removeEventListener("touchend", this.onTouchEnd, {
      capture: true,
    });
    document.removeEventListener("touchcancel", this.onTouchCancel, {
      capture: true,
    });
    this.removePill();
  }

  syncNavbarIsland() {
    if (this.islandReady && this.settings.navbarIsland) {
      this.removeNavbarIsland ??= this.installNavbarIsland();
    } else if (this.removeNavbarIsland) {
      this.removeNavbarIsland();
      this.removeNavbarIsland = null;
      if (this.gesture?.island) this.gesture = null;
    }
  }

  // Obsidian 1.16 keeps the working web controls in the document but normally
  // paints native views above them. Keep the native header, menus, sheets and
  // tab switcher. Yield only the two gesture surfaces to their web controls.
  installMobileBars() {
    const native = this.app.nativeChrome;
    const nav = this.app.mobileNavbar;
    const editor = this.app.mobileToolbar;
    const ios = Platform.isIosApp;
    if ((!Platform.isAndroidApp && !ios) || Platform.isTablet || !native || !nav ||
        typeof native.requestPost !== "function" ||
        (ios ? typeof native.getNavbar !== "function" || typeof native.getToolbar !== "function"
             : typeof native.getAndroidToolbar !== "function")) return () => {};

    const undo = [];
    const wrap = (owner, key, wrapMethod) => {
      if (typeof owner?.[key] !== "function") return false;
      const previous = Object.getOwnPropertyDescriptor(owner, key);
      const replacement = wrapMethod(owner[key]);
      owner[key] = replacement;
      undo.push(() => {
        if (owner[key] !== replacement) return;
        if (previous) Object.defineProperty(owner, key, previous);
        else delete owner[key];
      });
      return true;
    };
    const active = () => document.body.classList.contains("has-native-chrome") &&
      !document.body.classList.contains("is-tablet") &&
      !document.body.classList.contains("has-native-bar");
    const navigation = () => active() && nav.containerEl?.isConnected &&
      nav.containerEl.querySelector(".mobile-switch-island") && nav.containerEl.offsetWidth > 0;
    const editing = () => active() && editor?.isVisible && editor.wrapperEl?.isConnected &&
      editor.wrapperEl.offsetWidth > 0 && editor.wrapperEl.querySelector(".mobile-toolbar-option");
    const set = (el, name, enabled) => {
      if (el && el.classList.contains(name) !== enabled) el.classList.toggle(name, enabled);
    };
    // These methods build the normal note bars only. Obsidian has a separate
    // renderer for the tab overview. Always call through to keep action state.
    // The keyboard inset already positions the web toolbar. Sliding it by
    // the full IME height a second time makes it cross the bottom of the screen.
    const showEditor = () => {
      const useWeb = !!editing();
      set(editor?.wrapperEl, "mobile-switch-web-editor", useWeb);
      set(editor?.wrapperEl, "mobile-switch-soft-keyboard",
        useWeb && !ios && !Platform.hasPhysicalKeyboard && !editor.isMultiWindowMode);
      return useWeb;
    };
    wrap(editor, "slideWithKeyboard", original => function (el, ...args) {
      if (el === editor.wrapperEl && showEditor()) return;
      return original.call(this, el, ...args);
    });
    if (ios) {
      // iOS sends separate groups for the note, sidebars and tab overview.
      // Only replace the regular note group, never a drawer or split view.
      wrap(native, "getNavbar", original => function (...args) {
        const state = original.apply(this, args);
        if (args[1]) return state;
        const useWeb = !!(!args[0] && state?.id === "navbar" && !state.hidden && navigation());
        set(nav.containerEl, "mobile-switch-web-nav", useWeb);
        return useWeb ? { ...state, hidden: true, interactive: false, swipesTabs: false } : state;
      });
      wrap(native, "getToolbar", original => function (...args) {
        const state = original.apply(this, args);
        if (!state || state.hidden || args[0]) {
          set(editor?.wrapperEl, "mobile-switch-web-editor", false);
          return state;
        }
        return showEditor() ? { ...state, hidden: true } : state;
      });
    } else {
      const plugin = this;
      wrap(native, "getAndroidToolbar", original => function (...args) {
        const state = original.apply(this, args);
        // The native model has command IDs. Menu items only expose localized titles.
        const options = state?.fab?.options;
        plugin.baseMenuTitle = Array.isArray(options)
          ? options.find(option => option.id === "bases:new-file")?.title : undefined;
        const useWeb = !!(state && navigation());
        set(nav.containerEl, "mobile-switch-web-nav", useWeb);
        return useWeb && !state.hidden ? { ...state, hidden: true } : state;
      });
      wrap(native, "getAndroidEditingToolbar", original => function (...args) {
        const state = original.apply(this, args);
        // After the first edit Android can paint a cached native bar while
        // waiting for the DOM. Never flash it before our swipe surface.
        if (showEditor() || (active() && state?.waiting && editor?.wrapperEl)) return null;
        return state;
      });
      // The native sidebar buttons are outside the web header. Hide them with
      // the title so they never float over a scrolled lesson or note.
      const workspace = this.app.workspace;
      wrap(native, "getAndroidHeader", original => function (...args) {
        const state = original.apply(this, args);
        const root = workspace.activeLeaf?.view?.containerEl;
        return active() && root?.classList.contains("mobile-switch-bars-hidden") ? null : state;
      });
    }
    // A second recognizer was added to the web navigation bar in 1.16.
    wrap(nav.tabSwipe, "begin", original => function (...args) {
      if (navigation()) return false;
      return original.apply(this, args);
    });
    const refresh = () => native.requestPost();
    this.refreshNativeBars = refresh;
    refresh();
    return () => {
      this.refreshNativeBars = null;
      this.baseMenuTitle = undefined;
      for (const restore of undo.reverse()) restore();
      set(nav.containerEl, "mobile-switch-web-nav", false);
      set(editor?.wrapperEl, "mobile-switch-web-editor", false);
      set(editor?.wrapperEl, "mobile-switch-soft-keyboard", false);
      refresh();
    };
  }

  createIslandMenu(nav) {
    const menu = nav.createNewMenu();
    if (!this.settings.showBaseInMenu && Array.isArray(menu?.items)) {
      // iOS has no Android FAB options. Obsidian uses the table icon for
      // bases:new-file in this menu, independently of the interface language.
      const index = menu.items.findIndex(item => this.baseMenuTitle
        ? item.titleEl?.textContent === this.baseMenuTitle
        : item.iconEl?.querySelector?.("svg.lucide-table"));
      if (index >= 0) menu.items.splice(index, 1);
    }
    return menu;
  }

  installNavbarIsland() {
    // Keep the native navbar in the layout. Its safe area and gesture zone
    // also apply to the handle, including swipes to the last active tab.
    const island = document.createElement("button");
    island.type = "button";
    island.className = "mobile-switch-island";
    island.setAttribute("aria-label", "Show navigation bar");
    // Mask the real bar, including its live theme background. Unlike a
    // clip-path, a mask leaves the invisible 88 x 44 touch target intact.
    const node = name => document.createElementNS("http://www.w3.org/2000/svg", name);
    const defs = node("svg");
    defs.setAttribute("aria-hidden", "true");
    defs.style.cssText = "position:fixed;inset:0 auto auto 0;pointer-events:none";
    const mask = node("mask");
    mask.id = "mobile-switch-nav-" + Math.random().toString(36).slice(2);
    mask.setAttribute("maskUnits", "userSpaceOnUse");
    mask.setAttribute("x", "0");
    mask.setAttribute("y", "0");
    mask.setAttribute("width", "100%");
    mask.setAttribute("height", "100%");
    const shape = node("path");
    shape.setAttribute("fill", "white");
    mask.append(shape);
    defs.append(mask);
    document.body.append(defs);

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const folded = "mobile-switch-folded";
    const expanded = "mobile-switch-expanded";
    let bar = null, timer = 0, press = null, dragged = false;
    let creationMenu = null, restInset = 0;
    let frame = 0, last = 0, progress = 0, velocity = 0, goal = 0;
    let width = 0, height = 0, radius = 0;
    let pull = null;

    const draw = () => {
      // Round the shoulders into semicircles as the sloped sides straighten.
      // Keep the mask inside the native bounds. Let the surface itself
      // overshoot and settle, anchored at the upper edge of the bar.
      const pop = Math.max(0, progress - 1);
      let stretchX = 1 + pop * 0.76, stretchY = 1 + pop * 1.4;
      if (pull) {
        const { x, y } = pull;
        stretchX += Math.abs(x) * .013 - Math.abs(y) * .005;
        stretchY += Math.abs(y) * .022 - Math.abs(x) * .003;
        bar.style.setProperty("--ms-island-shift", x + "px " + y + "px");
      } else {
        bar.style.removeProperty("--ms-island-shift");
      }
      if (pull || pop) bar.style.setProperty("--ms-island-scale", stretchX + " " + stretchY);
      else bar.style.removeProperty("--ms-island-scale");
      const t = Math.min(1, Math.max(-0.048, progress));
      const v = t + 0.45 * t * (1 - t);
      const w = 30 + (width / 2 - 30) * t;
      const h = 9 + (height / 2 - 9) * v;
      // Pin the upper edge to the native bar, growing downward and outward.
      const l = width / 2 - w, r = width / 2 + w, bottom = 2 * h;
      const edge = 1 - v;
      const a = 5 * edge + radius * v;
      const b = 14 * edge + radius * v;
      const k = 0.552285 * radius * v;
      const side = 6 * edge + radius * v;
      const slope = 6 * edge;
      shape.setAttribute("d", [
        "M",l+a,0,"H",r-a,
        "C",r-a+5*edge+k,0,r+2*edge,side-4*edge-k,r-edge,side,
        "L",r-slope,bottom-side,
        "C",r-slope-3*edge,bottom-side+4*edge+k,r-b+5*edge+k,bottom,r-b,bottom,
        "H",l+b,
        "C",l+b-5*edge-k,bottom,l+slope+3*edge,bottom-side+4*edge+k,l+slope,bottom-side,
        "L",l+edge,side,
        "C",l-2*edge,side-4*edge-k,l+a-5*edge-k,0,l+a,0,"Z"
      ].join(" "));
    };
    const measure = () => {
      if (!bar) return;
      if (!bar.offsetWidth || !bar.offsetHeight) return;
      width = bar.offsetWidth;
      height = bar.offsetHeight;
      const css = getComputedStyle(bar);
      // Android temporarily reports the IME height as the entire bottom
      // safe area. Remember the system inset across navbar detachment.
      if (Platform.isAndroidApp && document.body.classList.contains("has-native-chrome")) {
        if (parseFloat(css.getPropertyValue("--keyboard-height")) === 0)
          restInset = parseFloat(css.getPropertyValue("--safe-area-inset-bottom")) || 0;
        bar.style.setProperty("--ms-rest-inset", restInset + "px");
      }
      // WebView needs a nonzero viewport for referenced SVG masks.
      defs.setAttribute("width", String(width));
      defs.setAttribute("height", String(height));
      radius = Math.min(height / 2, parseFloat(css.borderTopLeftRadius) || 0);
      draw();
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      velocity = 0;
    };
    const settle = () => {
      stop();
      progress = goal;
      draw();
      // Restore the native shadow and remove the mask when fully open.
      bar.classList.toggle("mobile-switch-masked", goal !== 1);
    };
    const step = time => {
      // Analytic damped spring. Retain velocity if tapped mid-collapse.
      const dt = Math.max(0, (time - last) / 1000);
      last = time;
      const decay = goal === 1 ? 15 : 16;
      const freq = goal === 1 ? 16 : 13;
      if (pull?.released) {
        const elapsed = Math.max(0, (time - pull.start) / 1000);
        const bounce = Math.exp(-16 * elapsed) * (Math.cos(21 * elapsed) + 16 / 21 * Math.sin(21 * elapsed));
        pull.x = pull.dx * bounce;
        pull.y = pull.dy * bounce;
        if (elapsed > .36) pull = null;
      }
      const offset = progress - goal;
      const c = Math.cos(freq * dt), s = Math.sin(freq * dt);
      const f = Math.exp(-decay * dt);
      const u = (velocity + decay * offset) / freq;
      progress = goal + f * (offset * c + u * s);
      velocity = f * (velocity * c - (decay * u + freq * offset) * s);
      if (!pull?.released && Math.abs(progress - goal) < 0.001 && Math.abs(velocity) < 0.035) {
        settle();
        return;
      }
      draw();
      frame = requestAnimationFrame(step);
    };
    const animate = (target, instant = false) => {
      goal = target;
      if (!bar) return;
      if (instant || motion.matches || document.hidden) {
        pull = null;
        return settle();
      }
      bar.classList.add("mobile-switch-masked");
      if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(step);
      }
    };
    const resize = new ResizeObserver(measure);
    const maskURL = "url(#" + mask.id + ")";
    // Some workspace updates reset attributes on the existing DOM node.
    const restore = new MutationObserver(() => {
      if (!bar) return;
      const state = goal === 1 ? expanded : folded;
      if (!bar.classList.contains(state)) bar.classList.add(state);
      if (goal !== 1 || frame) {
        if (!bar.classList.contains("mobile-switch-masked")) bar.classList.add("mobile-switch-masked");
      }
      if (bar.style.getPropertyValue("--ms-nav-mask") !== maskURL)
        bar.style.setProperty("--ms-nav-mask", maskURL);
    });
    const detach = () => {
      const menu = creationMenu;
      creationMenu = null;
      menu?.hide?.();
      stop();
      resize.disconnect();
      restore.disconnect();
      pull = null;
      window.clearTimeout(timer);
      press = null;
      bar?.classList.remove(folded, expanded, "mobile-switch-masked");
      bar?.style.removeProperty("--ms-nav-mask");
      bar?.style.removeProperty("--ms-rest-inset");
      bar?.style.removeProperty("--ms-island-scale");
      bar?.style.removeProperty("--ms-island-shift");
    };
    const collapse = (instant = false) => {
      window.clearTimeout(timer);
      press = null;
      bar?.classList.remove(expanded);
      bar?.classList.add(folded);
      animate(0, instant);
    };
    const restart = () => {
      window.clearTimeout(timer);
      if (bar && !bar.classList.contains(folded) && !press && !creationMenu)
        timer = window.setTimeout(collapse, 3000);
    };
    const attach = () => {
      if (!defs.isConnected) document.body.append(defs);
      if (bar?.isConnected && island.parentNode === bar) return;
      const next = document.querySelector(".mobile-navbar");
      if (bar !== next) {
        detach();
        bar = next;
        if (!bar) return;
        bar.style.setProperty("--ms-nav-mask", maskURL);
        restore.observe(bar, { attributes: true, attributeFilter: ["class", "style"] });
        measure();
        resize.observe(bar);
        collapse(true);
      }
      if (bar) bar.append(island);
    };
    const observer = new MutationObserver(attach);
    observer.observe(document.body, { childList: true, subtree: true });
    attach();
    const restoreMobileBars = this.installMobileBars();
    const controller = new AbortController();
    const listen = (type, handler, options) =>
      document.addEventListener(type, handler, { ...options, signal: controller.signal });
    const capture = { capture: true, passive: true };
    listen("pointerdown", e => {
      if (!e.isPrimary) { dragged = true; return; }
      if (!bar?.contains(e.target)) return;
      window.clearTimeout(timer);
      press = { id: e.pointerId, x: e.clientX, y: e.clientY };
      dragged = false;
      if (island.contains(e.target)) {
        press.island = true;
        pull = null;
        if (!motion.matches) animate(-0.026);
      }
    }, capture);
    const moved = e => {
      if (press?.id !== e.pointerId) return;
      const dx = e.clientX - press.x, dy = e.clientY - press.y;
      if (Math.hypot(dx, dy) > 10) dragged = true;
      if (!press.island || !dragged || motion.matches || e.type === "pointercancel") return;
      pull = { x: 19 * Math.tanh(dx / 65), y: 11 * Math.tanh(dy / 46) };
      draw();
    };
    listen("pointermove", moved, capture);
    const release = e => {
      if (press?.id !== e.pointerId) return;
      moved(e);
      if (e.type === "pointercancel") dragged = true;
      press = null;
      if (pull && !pull.released) {
        Object.assign(pull, { released: true, start: performance.now(), dx: pull.x, dy: pull.y });
      }
      if (goal < 0 || pull) animate(0);
      restart();
    };
    listen("pointerup", release, capture);
    listen("pointercancel", release, capture);
    listen("click", e => {
      if (!bar?.contains(e.target)) return;
      // The web "+" otherwise creates a blank tab. Ask Obsidian to build
      // the localized action list for the current phone.
      const plus = e.target.closest?.(".mobile-navbar-action-new-tab");
      const nav = this.app.mobileNavbar;
      if (plus && bar === nav?.containerEl && bar.classList.contains(expanded) &&
          ((bar.classList.contains("mobile-switch-web-nav") &&
            document.body.classList.contains("has-native-chrome")) || Platform.isIosApp) &&
          typeof nav.createNewMenu === "function") {
        if (creationMenu || (dragged && e.detail !== 0)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const menu = this.createIslandMenu(nav);
        if (typeof menu?.showAtPosition === "function") {
          const rect = plus.getBoundingClientRect();
          menu.showAtPosition({ x: rect.left + rect.width / 2, y: rect.top });
          if (typeof menu.onHide === "function") {
            creationMenu = menu;
            menu.onHide(() => {
              if (creationMenu !== menu) return;
              creationMenu = null;
              restart();
            });
          }
          e.preventDefault();
          e.stopPropagation();
          restart();
          return;
        }
      }
      if (island.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        if (dragged && e.detail !== 0) return;
        this.navbarFeedback(false);
        bar.classList.replace(folded, expanded);
        animate(1);
      }
      restart();
    }, { capture: true });
    listen("visibilitychange", () => {
      if (document.hidden) collapse(true);
    });
    return () => {
      controller.abort();
      observer.disconnect();
      detach();
      island.remove();
      restoreMobileBars();
      defs.remove();
      bar = null;
    };
  }

  navbarFeedback(swipe) {
    if (!this.removeNavbarIsland) return;
    const fallback = () => {
      try { window.navigator.vibrate?.(swipe ? 22 : 14); } catch (_) {}
    };
    try {
      const haptics = window.Capacitor?.Plugins?.Haptics;
      if (typeof haptics?.impact !== "function") return fallback();
      Promise.resolve(haptics.impact({ style: swipe ? "MEDIUM" : "LIGHT" })).catch(fallback);
    } catch (_) { fallback(); }
  }

  installAutoHide() {
    const ws = this.app.workspace;
    const hidden = "mobile-switch-bars-hidden";
    const restoring = "mobile-switch-bars-restoring";
    const parked = "mobile-switch-html-parked";
    const panels = new WeakMap();
    const keyFor = view => [view.getViewType(), view.getMode?.(), view.file?.path].join("\n");
    let state = null;
    const reset = () => {
      if (!state) return;
      const { root, target, view, observer } = state;
      // Obsidian can paint a tab before emitting active-leaf-change. Keep
      // its HTML controls invisible even while the iframe has no layout.
      if (state.saved.hidden && view.getViewType() === "vault-html-browser-view" &&
          state.key === keyFor(view)) root.classList.add(parked);
      observer.disconnect();
      root.classList.remove(hidden, restoring, "mobile-switch-overlay", "mobile-switch-fixed-header");
      this.refreshNativeBars?.();
      root.style.removeProperty("--ms-top");
      root.style.removeProperty("--ms-travel");
      target.style.removeProperty("--ms-padding");
      target.classList.remove("mobile-switch-scroll");
      if (target === view.frame) view.port?.postMessage({kind: "viewportInset", top: 0});
      state = null;
    };
    this.prepareHtmlPanels = leaf => {
      const view = leaf?.view;
      if (view?.getViewType() !== "vault-html-browser-view") return;
      const saved = panels.get(leaf);
      const hide = saved?.hidden && saved.key === keyFor(view);
      if (!hide || state?.leaf !== leaf) view.containerEl.classList.toggle(parked, !!hide);
    };
    this.register(() => {
      reset();
      document.querySelectorAll("." + parked).forEach(el => el.classList.remove(parked));
    });
    const track = (target, y, start, resume = false) => {
      const leaf = ws.activeLeaf;
      const view = leaf?.view;
      const root = view?.containerEl;
      if (!root?.contains(target) || !this.isRootLeaf(leaf)) return;
      const key = keyFor(view);
      if (state?.target !== target || state.view !== view || state.key !== key || state.leaf !== leaf) {
        reset();
        const header = root.querySelector(":scope > .view-header");
        const bar = target === view.frame ? view.bar : null;
        if (!header || (target === view.frame && !bar)) return;
        // Reserve space INSIDE the scrollable document once. Switching direction
        // then only moves the chrome, never the scroller or the iframe.
        // Native mobile Markdown already scrolls under a fixed header.
        // Repositioning view-content on touch would apply the safe area twice.
        const nativeLayout = !bar && (Platform.isAndroidApp || Platform.isIosApp) &&
          document.body.matches(".has-native-chrome.is-phone") &&
          getComputedStyle(header).position === "fixed";
        const padding = nativeLayout ? 0 : parseFloat(getComputedStyle(target).paddingTop) || 0;
        const measure = () => {
          if (state?.target !== target) return;
          const style = getComputedStyle(header);
          const fixed = style.position === "fixed";
          const safe = parseFloat(getComputedStyle(view.contentEl).top) || 0;
          const height = header.offsetHeight + (parseFloat(style.marginTop) || 0);
          const top = fixed && !bar ? 0 : Math.max(0, height - safe);
          const travel = height + (bar?.offsetHeight || 0);
          const inset = top + (bar?.offsetHeight || 0);
          if (state.inset === inset && state.travel === travel) return;
          state.inset = inset;
          state.travel = travel;
          root.style.setProperty("--ms-top", top + "px");
          root.style.setProperty("--ms-travel", travel + "px");
          if (bar) view.port?.postMessage({kind: "viewportInset", top: inset});
          else if (!nativeLayout) {
            const extra = fixed ? -safe : inset;
            target.style.setProperty("--ms-padding", Math.max(0, padding + extra) + "px");
          }
        };
        const observer = new ResizeObserver(measure);
        let saved = panels.get(leaf);
        const returning = saved?.key === key;
        if (!returning) {
          saved = { key, hidden: false };
          panels.set(leaf, saved);
        }
        state = { leaf, view, root, target, key, saved, anchor: y, observer,
          settleUntil: returning ? performance.now() + 400 : 0 };
        root.classList.add(nativeLayout ? "mobile-switch-fixed-header" : "mobile-switch-overlay");
        // Android can report scrollY=0 while a previously hidden iframe is
        // being laid out. Ask the viewer to resume its own in-memory position
        // immediately, before its normal async disk read can race a zero save.
        // Leave the reveal token and the final synced position to the viewer.
        if (bar && returning && Platform.isAndroidApp && !view.tail?.includes("#") &&
            document.body.classList.contains("has-native-chrome") && view.port &&
            typeof view.restoreScroll === "function") {
          view.port.postMessage({ kind: "restoreScroll", scrollPos: null, hash: false });
        }
        measure();
        observer.observe(header);
        observer.observe(view.contentEl);
        if (bar) observer.observe(bar);
        if (!nativeLayout) target.classList.add("mobile-switch-scroll");
        if (!saved.hidden) root.classList.remove(parked);
        if (saved.hidden) {
          // Restore before the first paint, without replaying the slide.
          root.classList.add(restoring, hidden);
          this.refreshNativeBars?.();
          const current = state;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (current === state && target.getClientRects().length) root.classList.remove(restoring, parked);
          }));
        }
      }
      // A restored position (including the iframe's initial zero) isn't a gesture.
      if (resume || (!start && performance.now() < state.settleUntil)) {
        state.anchor = y;
        return;
      }
      if (start) state.settleUntil = 0;
      // Accumulate small movements from the last reversal, ignoring jitter.
      const collapsed = root.classList.contains(hidden);
      if (start) state.anchor = y;
      const delta = y - state.anchor;
      if (y <= 2 || (collapsed && delta <= -8)) {
        state.saved.hidden = false;
        root.classList.remove(hidden, parked, restoring);
        if (collapsed) this.refreshNativeBars?.();
        state.anchor = y;
      } else if (!collapsed && delta >= 20 && y >= Math.max(32, state.inset)) {
        state.saved.hidden = true;
        root.classList.add(hidden);
        this.refreshNativeBars?.();
        state.anchor = y;
      } else {
        state.anchor = collapsed ? Math.max(state.anchor, y) : Math.min(state.anchor, y);
      }
    };

    const capture = { capture: true, passive: true };
    const selector = ".markdown-reading-view > .markdown-preview-view, .markdown-source-view > .cm-editor > .cm-scroller";
    const resumeLeaf = () => {
      const leaf = ws.activeLeaf;
      const view = leaf?.view;
      if (state && (state.leaf !== leaf || state.view !== view ||
          !state.target.isConnected || state.key !== keyFor(view) ||
          !state.target.getClientRects().length)) reset();
      this.prepareHtmlPanels(leaf);
      if (state || !view || panels.get(leaf)?.key !== keyFor(view)) return;
      const target = view.getViewType() === "vault-html-browser-view"
        ? view.frame
        : Array.from(view.contentEl.querySelectorAll(selector)).find(el =>
            el.getClientRects().length && !el.closest(".markdown-embed, .canvas-wrapper, .excalidraw"));
      if (target?.getClientRects().length) track(target, target.scrollTop, false, true);
    };
    let pendingFrame = 0;
    this.register(() => cancelAnimationFrame(pendingFrame));
    for (const name of ["active-leaf-change", "file-open", "layout-change"]) {
      this.registerEvent(ws.on(name, () => {
        resumeLeaf();
        if (!state && panels.has(ws.activeLeaf)) {
          cancelAnimationFrame(pendingFrame);
          pendingFrame = requestAnimationFrame(resumeLeaf);
        }
      }));
    }
    const markdown = (event) => {
      const view = ws.activeLeaf?.view;
      if (view?.getViewType() !== "markdown") return;
      const start = event.type !== "scroll";
      const el = event.target.closest?.(selector);
      if (!el || (!start && el !== event.target) ||
          el.closest(".workspace-leaf-content") !== view.containerEl ||
          el.closest(".canvas-wrapper, .excalidraw, .markdown-embed")) return;
      track(el, Math.max(0, el.scrollTop), start);
    };
    this.registerDomEvent(document, "touchstart", markdown, capture);
    this.registerDomEvent(document, "scroll", markdown, capture);
    this.registerDomEvent(document, "vhb-viewport-scroll", (event) => {
      const view = ws.activeLeaf?.view;
      if (view?.getViewType() !== "vault-html-browser-view" || event.target !== view.frame) return;
      const { y, start } = event.detail;
      if (Number.isFinite(y)) track(event.target, y, start, event.target.classList.contains("vhb-restoring"));
    }, capture);
  }

  async loadSettings() {
    this.positions = new DeviceState(this, 'savedFiles', DEFAULT_SETTINGS);
    await this.positions.sync(true);
    this.settings = this.positions.settings;
    this.savedFiles = this.positions.files;
    this.lastFilePath = this.positions.last || null;
  }

  async syncFromDisk() {
    await this.positions.sync();
    this.syncNavbarIsland();
    if (!this.lastFilePath) this.lastFilePath = this.positions.last || null;
  }

  async saveSettings() {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      const value = this.positions.best.get('s:' + key)?.[2] ?? DEFAULT_SETTINGS[key];
      if (this.settings[key] !== value) this.positions.edit('s:' + key, this.settings[key]);
    }
    await this.flushSavedState();
  }

  scheduleSaveState() {
    window.clearTimeout(this.saveStateTimer);
    this.saveStateTimer = window.setTimeout(() => this.flushSavedState(), 400);
  }

  async flushSavedState() {
    window.clearTimeout(this.saveStateTimer);
    this.saveStateTimer = 0;
    await this.positions.sync(true);
    this.syncNavbarIsland();
  }

  applySavedPositionToLeaf(leaf, saved) {
    try {
      if (!leaf || !leaf.view || !saved) return;
      const view = leaf.view;
      const ed = view.editor || null;
      const mode = typeof view.getMode === "function" ? view.getMode() : null;

      if (mode === "source" && ed) {
        if (
          saved.selections &&
          saved.selections.length > 0 &&
          typeof ed.setSelections === "function"
        ) {
          ed.setSelections(saved.selections);
        } else if (saved.cursor && typeof ed.setCursor === "function") {
          ed.setCursor(saved.cursor);
        }
      }

      // Line-based scroll works identically across Mac and Android screen widths
      if (
        typeof saved.scrollLine === "number" &&
        Number.isFinite(saved.scrollLine) &&
        saved.scrollLine >= 0 &&
        view.currentMode &&
        typeof view.currentMode.applyScroll === "function"
      ) {
        view.currentMode.applyScroll(saved.scrollLine);
      } else if (
        mode === "source" &&
        ed &&
        saved.scroll &&
        typeof ed.scrollTo === "function"
      ) {
        ed.scrollTo(saved.scroll.left, saved.scroll.top);
      }
    } catch (_err) {
      // Ignore if note changed
    }
  }

  async restorePersistedLeaf(leaf, onlyIfNewer) {
    try {
      if (!leaf || !leaf.view) return;
      const filePath = leaf.view.file?.path;
      if (!filePath) return;

      await this.syncFromDisk();
      const saved = this.savedFiles[filePath];
      if (!saved) return;

      const lastApplied = this.appliedTimestamps.get(leaf) || 0;
      if (onlyIfNewer && (saved.at || 0) <= lastApplied) return;

      this.appliedTimestamps.set(leaf, saved.at || Date.now());

      if (!this.leafStates.has(leaf)) {
        this.leafStates.set(leaf, {
          mode: saved.mode || null,
          hadFocus: false,
          selections: saved.selections || null,
          cursor: saved.cursor || null,
          scroll: saved.scroll || null,
          scrollLine: saved.scrollLine ?? null,
        });
      }

      const apply = () => this.applySavedPositionToLeaf(leaf, saved);
      apply();
      window.requestAnimationFrame(apply);
      window.setTimeout(apply, 140);
    } catch (_err) {
      // Ignore restore errors
    }
  }

  isRootLeaf(leaf) {
    try {
      const root = this.app.workspace.rootSplit;
      if (!root || !leaf) return false;
      let cur = leaf.parent;
      while (cur) {
        if (cur === root) return true;
        cur = cur.parent;
      }
      return false;
    } catch (_err) {
      return false;
    }
  }

  isSidebarOpen() {
    try {
      const ws = this.app.workspace;
      const leftOpen = ws.leftSplit && !ws.leftSplit.collapsed;
      const rightOpen = ws.rightSplit && !ws.rightSplit.collapsed;
      return Boolean(leftOpen || rightOpen);
    } catch (_err) {
      return false;
    }
  }

  hasBlockingOverlay() {
    return Boolean(
      document.querySelector(
        ".modal-container, .menu, .suggestion-container, .prompt, .mobile-tab-switcher"
      )
    );
  }

  detectZone(target) {
    if (!(target instanceof Element)) return null;

    if (target.closest(".mobile-navbar")) {
      return "navbar";
    }
    if (target.closest(".mobile-toolbar")) {
      return "toolbar";
    }

    if (
      target.closest(
        ".excalidraw, .canvas-wrapper, .workspace-drawer, input, select, .cm-scroller-horizontal"
      )
    ) {
      return null;
    }

    const inRoot = target.closest(".workspace-split.mod-root");
    if (!inRoot) return null;

    let el = target;
    while (el && el !== inRoot) {
      if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 6) {
        const style = window.getComputedStyle(el);
        if (style.overflowX === "auto" || style.overflowX === "scroll") {
          return null;
        }
      }
      el = el.parentElement;
    }

    return "root";
  }

  getTabContext() {
    const ws = this.app.workspace;
    const leaf =
      (ws.rootSplit && ws.getMostRecentLeaf(ws.rootSplit)) || ws.activeLeaf;
    if (!leaf) return null;

    const parent = leaf.parent;
    const tabs =
      parent && Array.isArray(parent.children) ? parent.children : null;
    if (!tabs || tabs.length < 1) return null;

    const index = tabs.indexOf(leaf);
    if (index === -1) return null;

    return { leaf, parent, tabs, index };
  }

  getLastTabTarget(ctx) {
    if (!ctx || ctx.tabs.length < 2) return null;
    const { leaf, tabs, index } = ctx;
    if (this.lastLeaf && this.lastLeaf !== leaf) {
      const lastIdx = tabs.indexOf(this.lastLeaf);
      if (lastIdx !== -1) {
        return { leaf: this.lastLeaf, index: lastIdx };
      }
    }
    if (this.lastFilePath) {
      const byPathIdx = tabs.findIndex(
        (t) => t !== leaf && t.view?.file?.path === this.lastFilePath
      );
      if (byPathIdx !== -1) {
        return { leaf: tabs[byPathIdx], index: byPathIdx };
      }
    }
    const fallbackIdx = index > 0 ? index - 1 : 1;
    if (fallbackIdx >= 0 && fallbackIdx < tabs.length) {
      return { leaf: tabs[fallbackIdx], index: fallbackIdx };
    }
    return null;
  }

  getTargetIndex(index, length, delta) {
    if (this.settings.wrapAround) {
      return (index + delta + length) % length;
    }
    const next = index + delta;
    if (next < 0 || next >= length) return -1;
    return next;
  }

  getDirectionDelta(dx) {
    const rawDelta = dx < 0 ? -1 : 1;
    return this.settings.invertDirection ? -rawDelta : rawDelta;
  }

  getLeafTitle(leaf) {
    if (!leaf) return "";
    if (typeof leaf.getDisplayText === "function") {
      return leaf.getDisplayText() || "Tab";
    }
    if (leaf.view && typeof leaf.view.getDisplayText === "function") {
      return leaf.view.getDisplayText() || "Tab";
    }
    return "Tab";
  }

  captureLeafState(leaf, persist = false) {
    try {
      if (!leaf || !leaf.view) return null;
      const view = leaf.view;
      const mode = typeof view.getMode === "function" ? view.getMode() : null;
      const editor = view.editor || null;

      let scrollLine = null;
      try {
        if (
          view.currentMode &&
          typeof view.currentMode.getScroll === "function"
        ) {
          const sl = view.currentMode.getScroll();
          if (typeof sl === "number" && Number.isFinite(sl) && sl >= 0) {
            scrollLine = Math.round(sl * 100) / 100;
          }
        }
      } catch (_err) {
        // Ignore
      }

      if (!editor && scrollLine === null) {
        const state = {
          mode,
          hadFocus: false,
          selections: null,
          cursor: null,
          scroll: null,
          scrollLine: null,
        };
        this.leafStates.set(leaf, state);
        return state;
      }

      let hasFocus = false;
      let selections = null;
      let cursor = null;
      let scroll = null;

      if (editor) {
        const cm = editor.cm || null;
        const activeEl = document.activeElement;
        const activeInEditor = Boolean(
          activeEl instanceof Element &&
            view.contentEl instanceof Element &&
            view.contentEl.contains(activeEl) &&
            activeEl.closest(".cm-editor")
        );

        try {
          hasFocus = Boolean(
            (typeof editor.hasFocus === "function" && editor.hasFocus()) ||
              (cm && cm.hasFocus) ||
              activeInEditor
          );
        } catch (_err) {
          hasFocus = activeInEditor;
        }

        try {
          if (typeof editor.listSelections === "function") {
            const list = editor.listSelections();
            if (Array.isArray(list) && list.length > 0) {
              selections = list.map((s) => ({
                anchor: { line: s.anchor.line, ch: s.anchor.ch },
                head: { line: s.head.line, ch: s.head.ch },
              }));
            }
          }
          if (typeof editor.getCursor === "function") {
            const c = editor.getCursor("head");
            if (c) cursor = { line: c.line, ch: c.ch };
          }
        } catch (_err) {
          // Ignore
        }

        try {
          if (typeof editor.getScrollInfo === "function") {
            const info = editor.getScrollInfo();
            if (info && typeof info.top === "number") {
              scroll = { left: info.left || 0, top: info.top };
            }
          }
        } catch (_err) {
          // Ignore
        }
      }

      const state = {
        mode,
        hadFocus: mode === "source" && hasFocus,
        selections,
        cursor,
        scroll,
        scrollLine,
      };
      this.leafStates.set(leaf, state);

      if (persist && view.file?.path && (mode === "source" || mode === "preview")) {
        const prev = this.savedFiles[view.file.path];
        const sameLine =
          prev &&
          typeof prev.scrollLine === "number" &&
          typeof scrollLine === "number" &&
          Math.abs(prev.scrollLine - scrollLine) < 0.25;
        const sameCursor =
          prev &&
          prev.cursor &&
          cursor &&
          prev.cursor.line === cursor.line &&
          prev.cursor.ch === cursor.ch;
        if (!prev || !sameLine || (mode === "source" && !sameCursor)) {
          const now = this.positions.edit('f:' + view.file.path, {
            mode,
            selections,
            cursor,
            scroll,
            scrollLine,
          });
          this.appliedTimestamps.set(leaf, now);
          this.scheduleSaveState();
        }
      }

      return state;
    } catch (_err) {
      return null;
    }
  }

  restoreLeafState(leaf) {
    try {
      if (!leaf || !leaf.view) return;
      let saved = this.leafStates.get(leaf);
      if (!saved && leaf.view.file?.path && this.savedFiles[leaf.view.file.path]) {
        const disk = this.savedFiles[leaf.view.file.path];
        saved = {
          mode: disk.mode,
          hadFocus: false,
          selections: disk.selections || null,
          cursor: disk.cursor || null,
          scroll: disk.scroll || null,
          scrollLine: disk.scrollLine ?? null,
        };
        this.leafStates.set(leaf, saved);
      }

      const view = leaf.view;
      const editor = view.editor || null;
      const currentMode =
        typeof view.getMode === "function" ? view.getMode() : null;

      if (!saved) return;

      const applyPos = () => this.applySavedPositionToLeaf(leaf, saved);
      applyPos();

      if (!editor || currentMode !== "source") {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        window.requestAnimationFrame(applyPos);
        return;
      }

      const focusEditor = () => {
        const ed = leaf.view && leaf.view.editor;
        if (!ed) return;
        try {
          if (typeof ed.focus === "function") {
            ed.focus();
          }
          const cmContent =
            leaf.view.contentEl &&
            leaf.view.contentEl.querySelector(".cm-content");
          if (cmContent instanceof HTMLElement) {
            cmContent.focus({ preventScroll: true });
          }
        } catch (_err) {
          // Ignore
        }
      };

      if (saved.hadFocus) {
        focusEditor();
        applyPos();

        window.requestAnimationFrame(() => {
          const current = this.getTabContext();
          if (!current || current.leaf !== leaf) return;
          focusEditor();
          applyPos();
        });

        window.setTimeout(() => {
          const current = this.getTabContext();
          if (!current || current.leaf !== leaf) return;
          focusEditor();
          applyPos();
        }, 60);
      } else if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    } catch (_err) {
      // Never break tab switching
    }
  }

  handleTouchStart(e) {
    if (this.settings.mobileOnly && !Platform.isMobile) return;
    if (e.touches.length !== 1) {
      this.gesture = null;
      return;
    }

    if (this.isSidebarOpen() || this.hasBlockingOverlay()) {
      this.gesture = null;
      return;
    }

    const zone = this.detectZone(e.target);
    if (!zone) {
      this.gesture = null;
      return;
    }

    if (zone === "toolbar" && !this.settings.swipeUpLastTab) {
      this.gesture = null;
      return;
    }

    const touch = e.touches[0];

    if (zone === "root") {
      const selection = window.getSelection();
      if (selection && selection.toString().length > 0) {
        this.gesture = null;
        return;
      }
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const margin = Math.max(0, this.settings.edgeMargin);
      if (touch.clientX < margin || touch.clientX > vw - margin) {
        this.gesture = null;
        return;
      }
    }

    const ctx = this.getTabContext();
    if (!ctx || ctx.tabs.length < 2) {
      this.gesture = null;
      return;
    }

    const initialState = this.captureLeafState(ctx.leaf, false);

    this.gesture = {
      zone,
      island: zone === "navbar" && !!e.target.closest?.(".mobile-switch-island"),
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      startTime: Date.now(),
      locked: null,
      tabCtx: ctx,
      initialState,
    };
  }

  handleTouchMove(e) {
    if (!this.gesture) return;
    if (e.touches.length !== 1) {
      this.cancelGesture();
      return;
    }

    const touch = e.touches[0];
    const dx = touch.clientX - this.gesture.startX;
    const dy = touch.clientY - this.gesture.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    this.gesture.lastX = touch.clientX;
    this.gesture.lastY = touch.clientY;

    const isBar =
      this.gesture.zone === "navbar" || this.gesture.zone === "toolbar";

    if (this.gesture.locked === null) {
      if (
        isBar &&
        this.settings.swipeUpLastTab &&
        dy < -12 &&
        absY > absX * 1.25
      ) {
        this.gesture.locked = "bar-up";
      } else if (absY > 14 && absY > absX * 1.15) {
        this.gesture.locked = "vertical";
        return;
      } else if (
        this.gesture.zone !== "toolbar" &&
        absX > 16 &&
        absX > absY * 1.45
      ) {
        this.gesture.locked = "horizontal";
      } else if (this.gesture.zone === "toolbar" && absX > 14 && absX > absY) {
        this.gesture.locked = "vertical";
        return;
      } else {
        return;
      }
    }

    if (this.gesture.locked === "bar-up") {
      e.stopPropagation();
      if (e.cancelable) {
        e.preventDefault();
      }
      if (this.settings.showIndicator) {
        const target = this.getLastTabTarget(this.gesture.tabCtx);
        if (target) {
          const title = this.getLeafTitle(target.leaf);
          const ready = -dy >= this.settings.minBarSwipeUpDistance;
          this.showPill(`↺ ${title}`, ready, false);
        }
      }
      return;
    }

    if (this.gesture.locked !== "horizontal") return;

    if (this.settings.blockSidebarSwipe) {
      e.stopPropagation();
    }
    if (e.cancelable) {
      e.preventDefault();
    }

    if (this.settings.showIndicator) {
      const delta = this.getDirectionDelta(dx);
      const { tabs, index } = this.gesture.tabCtx;
      const targetIdx = this.getTargetIndex(index, tabs.length, delta);
      if (targetIdx !== -1) {
        const title = this.getLeafTitle(tabs[targetIdx]);
        const arrow = delta < 0 ? "← " : " →";
        const label = delta < 0 ? `${arrow}${title}` : `${title}${arrow}`;
        const ready = absX >= this.settings.minSwipeDistance;
        this.showPill(label, ready, false);
      }
    }
  }

  handleTouchEnd(e) {
    if (!this.gesture) return;
    const g = this.gesture;
    this.gesture = null;

    // A swipe on the folded handle must never synthesize an opening tap.
    if (g.island && (g.locked === "bar-up" || g.locked === "horizontal") && e.cancelable)
      e.preventDefault();

    if (g.locked === "bar-up") {
      e.stopPropagation();
      const dx = g.lastX - g.startX;
      const dy = g.lastY - g.startY;
      const upDist = -dy;
      const elapsed = Date.now() - g.startTime;
      const minUp = this.settings.minBarSwipeUpDistance;
      const isQuickUp = elapsed < 260 && upDist >= Math.max(22, minUp * 0.65);

      if ((upDist >= minUp || isQuickUp) && upDist > Math.abs(dx) * 1.15) {
        this.commitInitialState(g);
        const switched = this.switchToLastTab(true);
        if (switched && g.zone === "navbar") this.navbarFeedback(true);
        if (switched && this.settings.showIndicator) {
          const title = this.getLeafTitle(switched);
          this.showPill(`↺ ${title}`, true, true);
          return;
        }
      }
      this.hidePillSoon(0);
      return;
    }

    if (g.locked !== "horizontal") {
      this.hidePillSoon(0);
      return;
    }

    if (this.settings.blockSidebarSwipe) {
      e.stopPropagation();
    }

    const dx = g.lastX - g.startX;
    const dy = g.lastY - g.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const elapsed = Date.now() - g.startTime;

    const minDist = this.settings.minSwipeDistance;
    const isQuickFlick = elapsed < 260 && absX >= Math.max(36, minDist * 0.65);

    if ((absX >= minDist || isQuickFlick) && absX > absY * 1.3) {
      this.commitInitialState(g);

      const delta = this.getDirectionDelta(dx);
      const switched = this.switchTab(delta, true);
      if (switched && g.zone === "navbar") this.navbarFeedback(true);
      if (switched && this.settings.showIndicator) {
        const title = this.getLeafTitle(switched);
        const label = delta < 0 ? `← ${title}` : `${title} →`;
        this.showPill(label, true, true);
        return;
      }
    }

    this.hidePillSoon(0);
  }

  commitInitialState(g) {
    if (!g.tabCtx || !g.tabCtx.leaf || !g.initialState) return;
    this.leafStates.set(g.tabCtx.leaf, g.initialState);
    const path = g.tabCtx.leaf.view?.file?.path;
    if (
      path &&
      (g.initialState.mode === "source" || g.initialState.mode === "preview")
    ) {
      const now = this.positions.edit('f:' + path, {
        mode: g.initialState.mode,
        selections: g.initialState.selections,
        cursor: g.initialState.cursor,
        scroll: g.initialState.scroll,
        scrollLine: g.initialState.scrollLine,
      });
      this.appliedTimestamps.set(g.tabCtx.leaf, now);
      this.scheduleSaveState();
    }
  }

  handleTouchCancel() {
    this.cancelGesture();
  }

  cancelGesture() {
    this.gesture = null;
    this.hidePillSoon(0);
  }

  activateLeafAt(ctx, targetIdx, targetLeaf, preserveSavedCurrent) {
    const { leaf: currentLeaf, parent } = ctx;
    if (!preserveSavedCurrent) {
      this.captureLeafState(currentLeaf, true);
    }

    const savedTarget = this.leafStates.get(targetLeaf);
    const shouldFocus = Boolean(savedTarget && savedTarget.hadFocus);

    this.lastLeaf = currentLeaf;
    this.currentLeaf = targetLeaf;
    const prevPath = currentLeaf.view?.file?.path;
    if (prevPath) {
      this.lastFilePath = prevPath;
      this.positions.edit('last', prevPath);
      this.scheduleSaveState();
    }

    this.prepareHtmlPanels?.(targetLeaf);
    if (typeof parent.selectTabIndex === "function") {
      parent.selectTabIndex(targetIdx);
    }
    this.app.workspace.setActiveLeaf(targetLeaf, { focus: shouldFocus });
    this.restoreLeafState(targetLeaf);
    return targetLeaf;
  }

  switchToLastTab(preserveSavedCurrent = false) {
    const ctx = this.getTabContext();
    if (!ctx || ctx.tabs.length < 2) return null;

    const target = this.getLastTabTarget(ctx);
    if (!target) return null;

    try {
      return this.activateLeafAt(
        ctx,
        target.index,
        target.leaf,
        preserveSavedCurrent
      );
    } catch (_err) {
      return null;
    }
  }

  switchTab(delta, preserveSavedCurrent = false) {
    const ctx = this.getTabContext();
    if (!ctx || ctx.tabs.length < 2) return null;

    const { tabs, index } = ctx;
    const targetIdx = this.getTargetIndex(index, tabs.length, delta);
    if (targetIdx === -1) return null;

    const targetLeaf = tabs[targetIdx];

    try {
      return this.activateLeafAt(
        ctx,
        targetIdx,
        targetLeaf,
        preserveSavedCurrent
      );
    } catch (_err) {
      const cmdId =
        delta < 0 ? "workspace:previous-tab" : "workspace:next-tab";
      if (
        this.app.commands &&
        typeof this.app.commands.executeCommandById === "function"
      ) {
        this.app.commands.executeCommandById(cmdId);
      }
      return targetLeaf;
    }
  }

  ensurePill() {
    if (!this.pillEl) {
      this.pillEl = document.createElement("div");
      this.pillEl.className = "mobile-switch-pill";
      document.body.appendChild(this.pillEl);
    }
    return this.pillEl;
  }

  showPill(text, ready, autoHide) {
    const el = this.ensurePill();
    if (this.pillHideTimer) {
      window.clearTimeout(this.pillHideTimer);
      this.pillHideTimer = null;
    }
    el.textContent = text;
    el.classList.add("is-visible");
    el.classList.toggle("is-ready", Boolean(ready));
    if (autoHide) {
      this.hidePillSoon(700);
    }
  }

  hidePillSoon(delayMs) {
    if (this.pillHideTimer) {
      window.clearTimeout(this.pillHideTimer);
      this.pillHideTimer = null;
    }
    if (!this.pillEl) return;
    if (delayMs <= 0) {
      this.pillEl.classList.remove("is-visible", "is-ready");
      return;
    }
    this.pillHideTimer = window.setTimeout(() => {
      if (this.pillEl) {
        this.pillEl.classList.remove("is-visible", "is-ready");
      }
      this.pillHideTimer = null;
    }, delayMs);
  }

  removePill() {
    if (this.pillHideTimer) {
      window.clearTimeout(this.pillHideTimer);
      this.pillHideTimer = null;
    }
    if (this.pillEl) {
      this.pillEl.remove();
      this.pillEl = null;
    }
  }
}

class MobileSwitchSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: `Mobile Tab Switch v${this.plugin.manifest.version}` });

    new Setting(containerEl)
      .setName("Navigation island")
      .setDesc("On phones, tap the island to show the navigation bar or swipe to switch tabs. The bar folds back after 3 seconds of inactivity. With Native interface enabled on Android or iPhone, the two lower bars use Obsidian’s web controls for gestures. Turn off to restore the standard bars.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.navbarIsland)
          .onChange(async (value) => {
            this.plugin.settings.navbarIsland = value;
            this.plugin.syncNavbarIsland();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show Base in the + menu")
      .setDesc("Include Base in the navigation island’s creation menu on iPhone and on Android with Native interface enabled.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showBaseInMenu)
          .onChange(async (value) => {
            this.plugin.settings.showBaseInMenu = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Swipe up on toolbars → last tab")
      .setDesc(
        "Swipe up on the bottom navigation bar or the keyboard toolbar to toggle back to the last active tab (Alt-Tab style)."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.swipeUpLastTab)
          .onChange(async (value) => {
            this.plugin.settings.swipeUpLastTab = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Minimum horizontal swipe distance (px)")
      .setDesc("How many pixels you need to swipe to switch tabs.")
      .addSlider((slider) =>
        slider
          .setLimits(30, 150, 5)
          .setValue(this.plugin.settings.minSwipeDistance)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.minSwipeDistance = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Screen edge margin (px)")
      .setDesc(
        "Swipes starting near the screen edges are ignored so they do not interfere with the system Back gesture."
      )
      .addSlider((slider) =>
        slider
          .setLimits(0, 60, 4)
          .setValue(this.plugin.settings.edgeMargin)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.edgeMargin = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Wrap around tabs")
      .setDesc("Cycle from the first tab to the last and vice versa.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.wrapAround)
          .onChange(async (value) => {
            this.plugin.settings.wrapAround = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Block sidebar swipe")
      .setDesc(
        "Prevents horizontal swipes on the note area from opening sidebars instead of switching tabs (the top sidebar button still works)."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.blockSidebarSwipe)
          .onChange(async (value) => {
            this.plugin.settings.blockSidebarSwipe = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show tab indicator")
      .setDesc("Displays a brief pill at the bottom with the target tab title while swiping.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showIndicator)
          .onChange(async (value) => {
            this.plugin.settings.showIndicator = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Invert swipe direction")
      .setDesc(
        "Default: swipe left → previous tab, swipe right → next tab."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.invertDirection)
          .onChange(async (value) => {
            this.plugin.settings.invertDirection = value;
            await this.plugin.saveSettings();
          })
      );
  }
}

module.exports = MobileSwitchPlugin;
