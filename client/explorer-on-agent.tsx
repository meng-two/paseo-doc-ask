import type { PluginComposerPillItemProps, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import { BOOKMARKS_PANEL_ID, NOTES_PANEL_ID } from "./host";

/**
 * Shows the Explorer (the right sidebar) each time this agent's tab becomes the focused tab, when
 * it is hidden. Closing the Explorer while on the tab keeps it closed until the next switch. Each
 * time the Explorer appears, its tabs are arranged as `arrangeExplorer` says. Drawn as a composer
 * pill only to be mounted with each visible agent tab; it renders nothing. Skipped on compact
 * layouts, where the Explorer covers the screen.
 */
export function ExplorerOnAgentFocus({ workspaceId, agentId, layout }: PluginComposerPillItemProps) {
  const workspace = useWorkspaceLayout(workspaceId);
  const compact = layout.compact;

  useEffect(() => {
    if (compact) return;
    let wasFocused = false;
    let wasVisible = false;
    const check = () => {
      const focused = isAgentTabFocused(workspace, agentId);
      if (focused && !wasFocused && !workspace.get().explorer.visible) {
        try {
          workspace.explorer.show();
        } catch {
          // The workspace left this client; nothing to show.
        }
      }
      wasFocused = focused;
      const visible = workspace.get().explorer.visible;
      const appeared = visible && !wasVisible;
      // Set first: arranging changes the layout, which calls `check` again.
      wasVisible = visible;
      if (appeared) arrangeExplorer(workspace);
    };
    check();
    return workspace.subscribe(check);
  }, [workspace, agentId, compact]);

  return null;
}

function isAgentTabFocused(workspace: PluginWorkspaceLayout, agentId: string): boolean {
  const state = workspace.get();
  const tab = state.tabs.find((t) => t.id === state.focusedTabId);
  return tab?.panelId === "paseo/agent" && tab.params.agentId === agentId;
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
