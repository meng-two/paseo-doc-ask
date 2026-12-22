import { type PluginTimelineItemProps, useAgent, useWorkspace } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef } from "react";
import { View } from "react-native";
import { z } from "zod";
import { ownerAgentId } from "../shared/chat";
import { useResolvedMarkdown, useSystemLinkClicks } from "./links";
import { useReviewButtons } from "./review";

/**
 * A completed answer with review list links, drawn while chat footnotes are off: Paseo's
 * Markdown with the links as buttons, and nothing else. With footnotes on, ChatMessage draws them.
 */
export const REVIEW_MESSAGE_KIND = "doc-ask-review-message";
export const reviewMessageSchema = z.object({ text: z.string() });

export function ReviewMessage({ agentId, item, theme }: PluginTimelineItemProps<z.output<typeof reviewMessageSchema>>) {
  const { text } = item.data;
  const owner = ownerAgentId(agentId);
  const cwd = useAgent(owner, (agent) => agent.cwd) ?? "";
  const workspaceId = useAgent(owner, (agent) => agent.workspaceId);
  const directory = useWorkspace(workspaceId ?? "", (workspace) => workspace?.directory ?? null);
  const root = directory || cwd;
  const bases = useMemo(() => [cwd || root, root], [cwd, root]);
  const linked = useResolvedMarkdown(text, bases, root) ?? text;
  const content = useRef<View>(null);
  useSystemLinkClicks(content, text, bases, root);
  useReviewButtons(content, text, bases, theme);
  return (
    <View ref={content}>
      <Markdown>{linked}</Markdown>
    </View>
  );
}
