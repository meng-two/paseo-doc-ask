import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { BOOKMARKS_PANEL_ID, NOTES_PANEL_ID } from "./host";

/** Tabs whose gaining focus shows the Explorer. Bare ids are this plugin's panels. */
const TRIGGER_PANELS = ["paseo/agent", "paseo/file", "doc-ask"];

/**
 * In every workspace, shows the Explorer (the right sidebar) each time an agent or file tab becomes
 * the focused tab, when it is hidden. Closing the Explorer while on the tab keeps it closed until
 * the next switch. Each time the Explorer appears, its tabs are arranged as `arrangeExplorer` says.
 * Web and desktop only: on a phone the Explorer covers the screen.
 */
export function installExplorerAutoOpen(client: PluginClientContext): () => void {
  if (Platform.OS !== "web") return () => {};
  const watchers = new Map<string, () => void>();
  const lifetime = new AbortController();

  const watch = (workspaceId: string) => {
    if (lifetime.signal.aborted || watchers.has(workspaceId)) return;
    const workspace = client.workspaceLayout(workspaceId);
    let lastFocused = workspace.get().focusedTabId;
    let wasVisible = workspace.get().explorer.visible;
    const check = () => {
      const state = workspace.get();
      const focusedChanged = state.focusedTabId !== lastFocused;
      lastFocused = state.focusedTabId;
      if (focusedChanged && !state.explorer.visible && isTriggerFocused(workspace)) {
        try {
          workspace.explorer.show();
        } catch {
          // The workspace left this client; nothing to show.
        }
      }
      const visible = workspace.get().explorer.visible;
      const appeared = visible && !wasVisible;
      // Set first: arranging changes the layout, which calls `check` again.
      wasVisible = visible;
      if (appeared) arrangeExplorer(workspace);
    };
    watchers.set(workspaceId, workspace.subscribe(check));
  };
  const unwatch = (workspaceId: string) => {
    watchers.get(workspaceId)?.();
    watchers.delete(workspaceId);
  };

  void (async () => {
    const { subscription } = await client.paseo.workspaces.list({ subscribe: {} });
    if (lifetime.signal.aborted) return void subscription.release();
    lifetime.signal.addEventListener("abort", () => void subscription.release());
    subscription.subscribe({
      snapshot: ({ entries }) => {
        for (const id of [...watchers.keys()]) unwatch(id);
        for (const workspace of entries) watch(workspace.id);
      },
      update: (message) => {
        if (message.type !== "workspace_update") return;
        const update = message.payload;
        if (update.kind === "upsert") return watch(update.workspace.id);
        unwatch(update.id);
      },
    });
  })().catch((cause: unknown) => {
    if (!lifetime.signal.aborted) console.error("[doc-ask] Could not follow workspaces", cause);
  });

  return () => {
    lifetime.abort();
    for (const id of [...watchers.keys()]) unwatch(id);
  };
}

function isTriggerFocused(workspace: PluginWorkspaceLayout): boolean {
  const state = workspace.get();
  const tab = state.tabs.find((t) => t.id === state.focusedTabId);
  return !!tab && TRIGGER_PANELS.some((p) => samePanel(tab.panelId, p));
}

/** The Explorer's tabs, in order. Bare ids are this plugin's panels. */
const EXPLORER_PANELS = ["paseo/changes", NOTES_PANEL_ID, BOOKMARKS_PANEL_ID];
const REMOVED_PANELS = ["paseo/files"];

/** `get()` reports panels qualified (`<pluginId>/<panelId>`); the plugin's own may be bare here. */
function samePanel(reported: string, wanted: string): boolean {
  return wanted.includes("/") ? reported === wanted : !reported.startsWith("paseo/") && reported.endsWith(`/${wanted}`);
}

/**
 * Makes the Explorer show 변경사항, 주석, 북마크 in that order, and no 파일 tab. Opens what is
 * missing, reopens the tabs after the first when they are out of order, then closes 파일 (last, so
 * the Explorer is never left empty). Does nothing when the order is already right.
 */
function arrangeExplorer(workspace: PluginWorkspaceLayout): void {
  try {
    const explorerTabs = () => {
      const state = workspace.get();
      const pane = state.panes.find((p) => p.kind === "explorer");
      const ids = pane?.tabIds ?? state.tabs.filter((t) => t.paneId === null).map((t) => t.id);
      return ids.map((id) => state.tabs.find((t) => t.id === id)).filter((t) => t !== undefined);
    };
    const open = (panelId: string) => workspace.open({ panelId }, { placement: { type: "explorer" }, intent: "background" });

    for (const panelId of EXPLORER_PANELS) {
      if (!explorerTabs().some((t) => samePanel(t.panelId, panelId))) open(panelId);
    }
    const order = explorerTabs()
      .map((t) => EXPLORER_PANELS.findIndex((p) => samePanel(t.panelId, p)))
      .filter((i) => i >= 0);
    if (order.some((value, i) => value !== i)) {
      for (const panelId of EXPLORER_PANELS.slice(1)) {
        const tab = explorerTabs().find((t) => samePanel(t.panelId, panelId));
        if (tab) workspace.close(tab.id);
        open(panelId);
      }
    }
    for (const tab of explorerTabs()) {
      if (REMOVED_PANELS.some((p) => samePanel(tab.panelId, p))) workspace.close(tab.id);
    }
  } catch (cause) {
    console.error("[doc-ask] Could not arrange the Explorer", cause);
  }
}
