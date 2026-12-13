// Atomic Design Layer 5: Page Controller — dual-mode controller supporting BOTH:
// 1. Official SEP-1865 MCP Apps SDK (`@modelcontextprotocol/ext-apps`) inside Antigravity side-pane/global view
// 2. Standalone local browser HTTP mode (`node scripts/rulebook.mjs dashboard`) for Claude Code, Codex, and CLI.
// It owns the state, the theme (dark first, synced with the host when embedded), the toasts and the
// `last:` event that the Helms status bar prints.

import { App, applyDocumentTheme } from "@modelcontextprotocol/ext-apps";

import { renderDashboardShellTemplate } from "./templates.ts";
import {
  DASHBOARD_VIEWS,
  isDashboardSnapshot,
  parseLiveWatchEvent,
  parseStandaloneActionResult,
} from "./types.ts";
import type {
  DashboardActions,
  DashboardUiState,
  GraphNode,
  HostSurfaceCapabilities,
  ThemeId,
  ThemeWipeOrigin,
} from "./types.ts";

const THEME_STORAGE_KEY = "rulebook.studio.theme";
const TOAST_VISIBLE_MS = 4200;
const TOAST_FADE_MS = 200;
const THEME_WIPE_MS = 400;

const rootEl: HTMLElement = document.getElementById("root") ?? document.body;
const isEmbeddedIframe: boolean = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

/** Storage can be blocked in a sandboxed iframe. A blocked read means "no saved theme". */
function readStoredTheme(): ThemeId | null {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "dark" || saved === "light" ? saved : null;
  } catch {
    return null;
  }
}

function storeTheme(theme: ThemeId): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // The theme still applies for this session.
  }
}

let uiState: DashboardUiState = {
  loading: true,
  busyAction: null,
  liveLink: "connecting",
  livePulseSeq: 0,
  theme: readStoredTheme() ?? "dark",
  tab: "network",
  graphDetail: "macro",
  searchQuery: "",
  orgFilter: "",
  hubFilter: "",
  modeFilter: "",
  lockedOnly: false,
  selectedNodeId: null,
  hoveredNodeId: null,
  expandedHubs: new Set<string>(),
  zoom: 1,
  panX: 0,
  panY: 0,
  toasts: [],
  lastEvent: null,
  error: null,
  snapshot: null,
};

let hostCaps: HostSurfaceCapabilities = {
  isMcpApp: isEmbeddedIframe,
  canCallTools: true,
  canSendMessage: false,
  canUpdateContext: false,
  canOpenLinks: !isEmbeddedIframe,
  canOpenSidePaneFile: isEmbeddedIframe,
};

const app = new App({ name: "Rulebook Network", version: "0.10.0" }, {});

/** Antigravity's own request for its auxiliary pane. It is outside the SDK's typed request union. */
interface AntigravityAuxPaneBridge {
  readonly request: (
    req: { readonly method: string; readonly params: Readonly<Record<string, unknown>> },
    schema?: unknown,
  ) => Promise<unknown>;
}

function setState(patch: Partial<DashboardUiState>): void {
  uiState = { ...uiState, ...patch };
  renderDashboardShellTemplate(rootEl, uiState, hostCaps, actions);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- toasts: a confirmation drops in, then leaves by itself ---------------------------------------

let nextToastId = 1;

function pushToast(message: string): void {
  const id = nextToastId;
  nextToastId += 1;
  setState({ toasts: [...uiState.toasts, { id, message, leaving: false }] });
  window.setTimeout(() => {
    setState({ toasts: uiState.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) });
    window.setTimeout(() => {
      setState({ toasts: uiState.toasts.filter((t) => t.id !== id) });
    }, TOAST_FADE_MS);
  }, TOAST_VISIBLE_MS);
}

// ---- theme: dark first. The new theme opens as a circle from its button ----------------------------

function applyTheme(theme: ThemeId, origin: ThemeWipeOrigin | null): void {
  const commit = (): void => {
    applyDocumentTheme(theme);
    setState({ theme, lastEvent: `theme: ${theme}` });
  };
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (origin === null || reducedMotion || typeof document.startViewTransition !== "function") {
    commit();
    return;
  }
  const radius = Math.hypot(
    Math.max(origin.x, window.innerWidth - origin.x),
    Math.max(origin.y, window.innerHeight - origin.y),
  );
  const transition = document.startViewTransition(commit);
  void transition.ready
    .then(() => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${origin.x}px ${origin.y}px)`,
            `circle(${radius}px at ${origin.x}px ${origin.y}px)`,
          ],
        },
        { duration: THEME_WIPE_MS, easing: "cubic-bezier(0, 0, 0.2, 1)", pseudoElement: "::view-transition-new(root)" },
      );
    })
    .catch(() => undefined);
}

// ---- data ---------------------------------------------------------------------------------------

let hasLoadedOnce = false;
let currentRevision: string | null = null;
let currentUiRevision: string | null = null;
let currentCssRevision: string | null = null;
let currentJsRevision: string | null = null;

function recordBundleRevisions(
  uiRev?: string | null,
  cssRev?: string | null,
  jsRev?: string | null,
): void {
  if (typeof uiRev === "string" && uiRev.length > 0) currentUiRevision = uiRev;
  if (typeof cssRev === "string" && cssRev.length > 0) currentCssRevision = cssRev;
  if (typeof jsRev === "string" && jsRev.length > 0) currentJsRevision = jsRev;
}

function applyLiveStylesheet(cssText: string): void {
  const styleEl = document.head.querySelector("style");
  if (styleEl && styleEl.textContent !== cssText) {
    styleEl.textContent = cssText;
  }
  setState({
    liveLink: "live",
    livePulseSeq: uiState.livePulseSeq + 1,
    lastEvent: "hot-reloaded styles.css",
  });
}

function applyIncomingSnapshot(raw: unknown, applyInitialView: boolean, event?: string, isLivePush = false): boolean {
  if (!isDashboardSnapshot(raw)) return false;
  if (typeof raw.revision === "string" && raw.revision.length > 0) {
    currentRevision = raw.revision;
  }
  recordBundleRevisions(raw.uiRevision, raw.cssRevision, raw.jsRevision);
  const init = raw.initialView;
  const hubCount = raw.metrics.hubCount;
  const loadedEvent = `${hasLoadedOnce ? "refreshed" : "loaded"} ${hubCount} ${hubCount === 1 ? "hub" : "hubs"}`;
  hasLoadedOnce = true;
  setState({
    loading: false,
    busyAction: isLivePush ? uiState.busyAction : null,
    liveLink: "live",
    livePulseSeq: isLivePush ? uiState.livePulseSeq + 1 : uiState.livePulseSeq,
    error: null,
    snapshot: raw,
    lastEvent: event ?? loadedEvent,
    ...(applyInitialView && init?.tab ? { tab: init.tab } : {}),
    ...(applyInitialView && init?.focusHub ? { hubFilter: init.focusHub } : {}),
    ...(applyInitialView && init?.search ? { searchQuery: init.search } : {}),
  });
  return true;
}

function failWith(err: unknown, event: string): void {
  setState({ loading: false, busyAction: null, error: errorText(err), lastEvent: event });
}

async function fetchStandaloneSnapshot(applyInitialView: boolean): Promise<void> {
  try {
    const res = await fetch("/api/dashboard");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json: unknown = await res.json();
    if (!applyIncomingSnapshot(json, applyInitialView)) {
      throw new Error("The server answered without a network snapshot");
    }
  } catch (err) {
    failWith(err, "load failed");
  }
}

async function runStandaloneAction(actionName: string, busyKey: string, startEvent: string, doneEvent: string, fallbackToast: string): Promise<void> {
  setState({ busyAction: busyKey, error: null, lastEvent: startEvent });
  try {
    const res = await fetch("/api/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: actionName }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = parseStandaloneActionResult(await res.json());
    if (!result.ok) throw new Error(result.message ?? "The server reported a failure");
    if (result.snapshot === null || !applyIncomingSnapshot(result.snapshot, false, doneEvent)) {
      setState({ busyAction: null, lastEvent: doneEvent });
    }
    pushToast(result.message ?? fallbackToast);
  } catch (err) {
    failWith(err, `${startEvent} failed`);
  }
}

/** Reloads the snapshot through the MCP host after an action, and prints `doneEvent` as the last event. */
async function reloadFromHost(doneEvent?: string): Promise<boolean> {
  const res = await app.callServerTool({
    name: "rulebook_open_dashboard",
    arguments: { tab: uiState.tab },
  });
  return !res.isError && applyIncomingSnapshot(res.structuredContent, false, doneEvent);
}

const viewEvent = (tab: DashboardUiState["tab"]): string => {
  const view = DASHBOARD_VIEWS.find((v) => v.id === tab);
  return view ? `view ${view.number} // ${view.label}` : `view ${tab}`;
};

const actions: DashboardActions = {
  setTab: (tab) => setState({ tab, lastEvent: viewEvent(tab) }),
  setGraphDetail: (graphDetail) => setState({ graphDetail, lastEvent: `detail: ${graphDetail}` }),
  setSearch: (searchQuery) => setState({ searchQuery, lastEvent: searchQuery ? `filter: ${searchQuery}` : "filter: none" }),
  setOrgFilter: (orgFilter) => setState({ orgFilter, lastEvent: `org: ${orgFilter || "all"}` }),
  setHubFilter: (hubFilter) => setState({ hubFilter, lastEvent: `hub: ${hubFilter || "all"}` }),
  setModeFilter: (modeFilter) => setState({ modeFilter, lastEvent: `mode: ${modeFilter || "all"}` }),
  toggleLockedOnly: () =>
    setState({ lockedOnly: !uiState.lockedOnly, lastEvent: `locked only: ${uiState.lockedOnly ? "off" : "on"}` }),
  selectNode: (selectedNodeId) =>
    setState({ selectedNodeId, lastEvent: selectedNodeId ? `selected ${selectedNodeId}` : "closed details" }),
  // Hover and the floor's live pan and zoom update state without a redraw: the shell already shows them.
  hoverNode: (hoveredNodeId) => {
    uiState = { ...uiState, hoveredNodeId };
  },
  toggleHubExpand: (hubName) => {
    const next = new Set<string>(uiState.expandedHubs);
    const opening = !next.has(hubName);
    if (opening) next.add(hubName);
    else next.delete(hubName);
    setState({ expandedHubs: next, lastEvent: `${opening ? "expanded" : "collapsed"} hub:${hubName}` });
  },
  setZoomPan: (zoom, panX, panY) => {
    uiState = { ...uiState, zoom, panX, panY };
  },
  resetViewport: () => setState({ zoom: 1, panX: 0, panY: 0, lastEvent: "zoom: 100%" }),
  toggleTheme: (origin) => {
    const next: ThemeId = uiState.theme === "dark" ? "light" : "dark";
    storeTheme(next);
    applyTheme(next, origin);
  },
  reportEvent: (text) => setState({ lastEvent: text }),

  refresh: () => {
    setState({ busyAction: "refresh", error: null, lastEvent: "refreshing" });
    if (!hostCaps.isMcpApp) {
      void fetchStandaloneSnapshot(false);
      return;
    }
    void (async () => {
      try {
        if (!(await reloadFromHost())) throw new Error("The host answered without a network snapshot");
      } catch (err) {
        failWith(err, "refresh failed");
      }
    })();
  },

  syncAll: () => {
    if (!hostCaps.isMcpApp) {
      void runStandaloneAction("sync", "sync", "syncing projections", "synced projections", "Synced projections.");
      return;
    }
    setState({ busyAction: "sync", error: null, lastEvent: "syncing projections" });
    void (async () => {
      try {
        await app.callServerTool({ name: "hub_sync", arguments: { scope: "global" } });
        await app.callServerTool({ name: "hub_sync", arguments: { scope: "project" } });
        if (!(await reloadFromHost("synced projections"))) {
          setState({ busyAction: null, lastEvent: "synced projections" });
        }
        pushToast("Synced projections for global and the active workspace.");
      } catch (err) {
        failWith(err, "sync failed");
      }
    })();
  },

  runSafeOptimize: () => {
    const count = uiState.snapshot?.optimization.quickWinCount ?? 0;
    const noun = `${count} quick ${count === 1 ? "win" : "wins"}`;
    if (!hostCaps.isMcpApp) {
      void runStandaloneAction("optimize_safe", "optimize", `applying ${noun}`, `applied ${noun}`, `Applied ${noun}.`);
      return;
    }
    setState({ busyAction: "optimize", error: null, lastEvent: `applying ${noun}` });
    void (async () => {
      try {
        await app.callServerTool({
          name: "optimize_apply",
          arguments: { safe_only: true },
        });
        if (!(await reloadFromHost(`applied ${noun}`))) {
          setState({ busyAction: null, lastEvent: `applied ${noun}` });
        }
        pushToast(`Applied ${noun}.`);
      } catch (err) {
        failWith(err, "apply failed");
      }
    })();
  },

  openFileInPane: (absPath) => {
    if (!hostCaps.isMcpApp) return;
    const uri = absPath.startsWith("file://") ? absPath : `file://${absPath}`;
    void (async () => {
      try {
        // Host-specific request at the FFI boundary; the SDK does not type it.
        await (app as unknown as AntigravityAuxPaneBridge).request({
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        });
        setState({ lastEvent: "opened file in side pane" });
      } catch {
        setState({ lastEvent: "open in side pane failed" });
        pushToast(`The host did not open the side pane. Path: ${absPath}`);
      }
    })();
  },

  openExternalUrl: (url) => {
    if (!hostCaps.isMcpApp) {
      window.open(url, "_blank", "noopener,noreferrer");
      setState({ lastEvent: "opened remote" });
      return;
    }
    if (hostCaps.canOpenLinks) {
      void app.openLink({ url });
      setState({ lastEvent: "opened remote" });
    }
  },

  attachNodeToChat: (node: GraphNode) => {
    if (!hostCaps.canUpdateContext) return;
    void app.updateModelContext({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              rulebookNodeId: node.id,
              kind: node.kind,
              label: node.label,
              details: node.data,
            },
            null,
            2,
          ),
          _meta: {
            "com.google.antigravity/ui": {
              label: `Rulebook ${node.kind}: ${node.label}`,
            },
          },
        },
      ],
    });
    setState({ lastEvent: `attached ${node.id}` });
    pushToast(`Attached ${node.label} to the next chat message.`);
  },
};

// ---- live streams: Browser SSE (`/api/events`) + SEP-1865 MCP App (`rulebook_dashboard_watch`) ----

let activeSse: EventSource | null = null;
let mcpWatchActive = false;

function startStandaloneSseStream(): void {
  if (activeSse !== null || typeof window.EventSource !== "function") return;
  const params = new URLSearchParams();
  if (currentRevision) params.set("since", currentRevision);
  if (currentUiRevision) params.set("ui", currentUiRevision);
  const qs = params.toString();
  const url = qs ? `/api/events?${qs}` : "/api/events";
  const source = new window.EventSource(url);
  activeSse = source;

  source.addEventListener("open", () => {
    if (uiState.liveLink !== "live") setState({ liveLink: "live" });
  });

  source.addEventListener("ready", (ev) => {
    try {
      const parsed: unknown = JSON.parse((ev as MessageEvent<string>).data);
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Readonly<Record<string, unknown>>;
        if (typeof rec["revision"] === "string" && currentRevision === null) currentRevision = rec["revision"];
        recordBundleRevisions(
          typeof rec["uiRevision"] === "string" ? rec["uiRevision"] : null,
          typeof rec["cssRevision"] === "string" ? rec["cssRevision"] : null,
          typeof rec["jsRevision"] === "string" ? rec["jsRevision"] : null,
        );
      }
    } catch {
      // ignore malformed greeting
    }
    if (uiState.liveLink !== "live") setState({ liveLink: "live" });
  });

  source.addEventListener("ui-css", (ev) => {
    try {
      const parsed: unknown = JSON.parse((ev as MessageEvent<string>).data);
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Readonly<Record<string, unknown>>;
        recordBundleRevisions(
          typeof rec["uiRevision"] === "string" ? rec["uiRevision"] : null,
          typeof rec["cssRevision"] === "string" ? rec["cssRevision"] : null,
          null,
        );
        if (typeof rec["css"] === "string") applyLiveStylesheet(rec["css"]);
      }
    } catch {
      // ignore malformed ui-css frame
    }
  });

  source.addEventListener("ui-reload", () => {
    window.location.reload();
  });

  source.addEventListener("snapshot", (ev) => {
    try {
      const parsed = parseLiveWatchEvent(JSON.parse((ev as MessageEvent<string>).data));
      if (!parsed || parsed.snapshot === null) return;
      if (parsed.revision && parsed.revision === currentRevision) return;
      const label = parsed.changedFile ? `live: ${parsed.changedFile}` : "live update";
      applyIncomingSnapshot(parsed.snapshot, false, label, true);
    } catch {
      // ignore malformed SSE frame
    }
  });

  source.addEventListener("error", () => {
    if (uiState.liveLink !== "reconnecting") {
      setState({ liveLink: "reconnecting" });
    }
  });
}

function waitForVisibleTab(): Promise<void> {
  if (document.visibilityState !== "hidden") return Promise.resolve();
  return new Promise((resolve) => {
    const onVisible = (): void => {
      if (document.visibilityState !== "hidden") {
        document.removeEventListener("visibilitychange", onVisible);
        resolve();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function startMcpLiveWatchLoop(): void {
  if (mcpWatchActive || !hostCaps.isMcpApp || !hostCaps.canCallTools) return;
  mcpWatchActive = true;

  void (async () => {
    while (mcpWatchActive && hostCaps.isMcpApp && hostCaps.canCallTools) {
      await waitForVisibleTab();
      try {
        const res = await app.callServerTool({
          name: "rulebook_dashboard_watch",
          arguments: {
            ...(currentRevision ? { since_revision: currentRevision } : {}),
            ...(currentUiRevision ? { since_ui_revision: currentUiRevision } : {}),
            ...(currentCssRevision ? { since_css_revision: currentCssRevision } : {}),
            ...(currentJsRevision ? { since_js_revision: currentJsRevision } : {}),
            timeout_ms: 25000,
          },
        });
        if (res.isError) {
          if (uiState.liveLink !== "reconnecting") setState({ liveLink: "reconnecting" });
          await sleepMs(3000);
          continue;
        }
        const parsed = parseLiveWatchEvent(res.structuredContent);
        if (parsed?.uiChanged) {
          recordBundleRevisions(parsed.uiRevision, parsed.cssRevision, parsed.jsRevision);
          if (parsed.cssChanged && parsed.uiCss !== null) {
            applyLiveStylesheet(parsed.uiCss);
          }
          if (parsed.jsChanged) {
            setState({
              liveLink: "live",
              livePulseSeq: uiState.livePulseSeq + 1,
              lastEvent: "hot-reloaded studio bundle",
            });
            pushToast("Studio script rebuilt on disk. Reopen the pane to run the new script.");
          }
        }
        if (parsed?.changed && parsed.snapshot !== null) {
          const label = parsed.changedFile ? `live: ${parsed.changedFile}` : "live update";
          applyIncomingSnapshot(parsed.snapshot, false, label, true);
        } else if (!parsed?.uiChanged) {
          if (parsed?.revision) currentRevision = parsed.revision;
          recordBundleRevisions(parsed?.uiRevision, parsed?.cssRevision, parsed?.jsRevision);
          if (uiState.liveLink !== "live") setState({ liveLink: "live" });
        }
      } catch {
        if (uiState.liveLink !== "reconnecting") setState({ liveLink: "reconnecting" });
        await sleepMs(2500);
      }
    }
  })();
}

async function boot(): Promise<void> {
  applyDocumentTheme(uiState.theme);
  renderDashboardShellTemplate(rootEl, uiState, hostCaps, actions);

  if (!isEmbeddedIframe) {
    await fetchStandaloneSnapshot(true);
    startStandaloneSseStream();
    return;
  }

  let receivedResult = false;
  app.ontoolinput = () => {
    if (!uiState.snapshot) setState({ loading: true });
  };
  app.ontoolresult = (result) => {
    receivedResult = true;
    if (result.structuredContent) {
      applyIncomingSnapshot(result.structuredContent, true);
    }
  };
  // Embedded: the host's theme wins, so the studio matches the pane around it. The Helms tokens stay
  // as they are; the host's own style variables are not applied, because they would replace the fonts.
  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme && ctx.theme !== uiState.theme) applyTheme(ctx.theme, null);
  };

  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme && ctx.theme !== uiState.theme) applyTheme(ctx.theme, null);

    const caps = app.getHostCapabilities();
    hostCaps = {
      isMcpApp: true,
      canCallTools: Boolean(caps?.serverTools ?? true),
      canSendMessage: Boolean(caps?.message),
      canUpdateContext: Boolean(caps?.updateModelContext),
      canOpenLinks: Boolean(caps?.openLinks),
      canOpenSidePaneFile: true,
    };

    // If opened from global sidebar or "+" menu before tool result arrives, fetch snapshot immediately
    window.setTimeout(() => {
      if (!receivedResult && !uiState.snapshot && hostCaps.canCallTools) {
        actions.refresh();
      }
      startMcpLiveWatchLoop();
    }, 180);
  } catch {
    // Fallback to local HTTP API if running inside a non-MCP iframe wrapper
    hostCaps = { ...hostCaps, isMcpApp: false, canOpenLinks: true, canOpenSidePaneFile: false };
    await fetchStandaloneSnapshot(true);
    startStandaloneSseStream();
  }
}

void boot();
