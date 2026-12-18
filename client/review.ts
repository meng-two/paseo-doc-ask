import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { type RefObject, useEffect, useMemo } from "react";
import { extractReviewLinks, reviewLaunchRpc } from "../shared/review";
import { interceptSystemLinkClicks, styleLinksAsButtons } from "./web";

/** A link label as it reads on screen: without Markdown emphasis or code marks. */
function shownText(label: string): string {
  return label.replace(/[`*_~]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Review list links (`[점검: …](…/review.json)`) inside `host` drawn as buttons that open the
 * project's review app. `bases` resolve a relative link: the agent's folder, then the workspace.
 */
export function useReviewButtons(host: RefObject<unknown>, text: string, bases: string[], theme: PluginTheme) {
  const launch = useRpc(reviewLaunchRpc);
  const toast = useToast();
  const links = useMemo(() => extractReviewLinks(text), [text]);
  const key = JSON.stringify([links, bases]);
  const background = theme.colors.accent;
  const foreground = theme.colors.accentForeground;

  useEffect(() => {
    if (links.length === 0) return;
    const byLabel = new Map(links.map((link) => [shownText(link.label), link.path]));
    const stopStyle = styleLinksAsButtons(host.current, [...byLabel.keys()], { background, foreground }, "점검 앱 열기");
    const stopClicks = interceptSystemLinkClicks(host.current, (shown) => {
      const path = byLabel.get(shownText(shown));
      if (!path) return null;
      return () => {
        toast.show("점검 앱을 여는 중…");
        launch({ path, bases }).then(
          (result) => (result.ok ? toast.show(result.message) : toast.error(result.message)),
          () => toast.error(`점검 앱을 열 수 없습니다: ${path}`),
        );
      };
    });
    return () => {
      stopStyle();
      stopClicks();
    };
    // `key` covers links and bases.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, host, launch, toast, background, foreground]);
}
