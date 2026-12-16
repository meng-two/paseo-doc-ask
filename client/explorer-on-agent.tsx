import type { PluginComposerPillItemProps, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useEffect } from "react";

/**
 * Shows the Explorer (the right sidebar) each time this agent's tab becomes the focused tab, when
 * it is hidden. Closing the Explorer while on the tab keeps it closed until the next switch. Drawn
 * as a composer pill only to be mounted with each visible agent tab; it renders nothing. Skipped
 * on compact layouts, where the Explorer covers the screen.
 */
export function ExplorerOnAgentFocus({ workspaceId, agentId, layout }: PluginComposerPillItemProps) {
  const workspace = useWorkspaceLayout(workspaceId);
  const compact = layout.compact;

  useEffect(() => {
    if (compact) return;
    let wasFocused = false;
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
