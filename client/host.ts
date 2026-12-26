import type { PluginClientContext } from "@getpaseo/plugin/client";
import { answerSeq, messageKey } from "../shared/chat";
import { explainStream } from "../shared/explain";

/** The panel id of the side "주석" panel. */
export const NOTES_PANEL_ID = "notes";

/** The plugin's client context, kept so components can open panels. */
let client: PluginClientContext | null = null;

export function setPluginClient(next: PluginClientContext | null): void {
  client = next;
}

/** The plugin's client context; null before it starts or after it stops. */
export function pluginClient(): PluginClientContext | null {
  return client;
}

/** The items of an agent's latest `limit` timeline entries, oldest first; empty without a connection. */
export async function recentTimeline(agentId: string, limit: number): Promise<{ type: string; text?: string }[]> {
  if (!client) return [];
  const page = await client.paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, projection: "projected" });
  return page.entries.map((entry) => entry.item);
}

/** How many timeline entries one step of `answerPosition` reads. */
const ANSWER_SEARCH_PAGE = 500;

/** Where the answer with message key `key` is in the agent's whole timeline, and its text; null when it is not there. */
export async function answerPosition(
  agentId: string,
  key: string,
): Promise<{ epoch: string; seq: number; text: string } | null> {
  if (!client) return null;
  const { timeline } = client.paseo.agents.ref(agentId);
  const options = { limit: ANSWER_SEARCH_PAGE, projection: "projected" } as const;
  let page = await timeline.refetch({ direction: "tail", ...options });
  for (;;) {
    const seq = answerSeq(page.entries, key);
    if (seq !== null) {
      const item = page.entries.map((entry) => entry.item).find((it) => it.type === "assistant_message" && messageKey(it.text) === key);
      return { epoch: page.epoch, seq, text: item?.type === "assistant_message" ? item.text : "" };
    }
    if (!page.hasOlder || !page.startCursor) return null;
    page = await timeline.refetch({ direction: "before", cursor: page.startCursor, ...options });
  }
}

/** How far back the latest user message is looked for. */
const LAST_USER_MESSAGE_LOOKBACK = 50;

/**
 * Names the agent's latest user message among its recent timeline entries, so two reads tell
 * whether a message went out in between. Null when there is none, or no connection.
 */
export async function lastUserMessage(agentId: string): Promise<string | null> {
  if (!client) return null;
  const page = await client.paseo.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", limit: LAST_USER_MESSAGE_LOOKBACK, projection: "projected" });
  for (let i = page.entries.length - 1; i >= 0; i--) {
    const item = page.entries[i].item;
    if (item.type === "user_message") return `${item.clientMessageId ?? item.messageId ?? ""}\n${item.text}`;
  }
  return null;
}

/** What `agentId`'s message box holds now; null when it has no composer. */
export function composerPrompt(agentId: string): string | null {
  return client?.composers({ agentId })[0]?.prompt ?? null;
}

/** Puts the cursor in `agentId`'s message box, like Ctrl+L. */
export function focusComposer(agentId: string): void {
  const composer = client?.composers({ agentId })[0];
  composer?.focus().catch((cause: unknown) => console.error("[doc-ask] Could not focus the composer", cause));
}

/** A fresh ID naming one explain request, for `followAnswer`. */
export function newRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Calls `onText` with the answer of request `requestId` while the explainer writes it. Returns a
 * function that stops following; without a connection it does nothing.
 */
export function followAnswer(requestId: string, onText: (text: string) => void): () => void {
  if (!client) return () => {};
  const handle = client.subscribe(explainStream, { requestId }, (event) => onText(event.text));
  handle.ready.catch((cause) => console.error("[doc-ask] Could not follow the answer", cause));
  return () => handle();
}

/** Opens the side "주석" panel in the Explorer of `workspaceId`. */
export function openNotesPanel(workspaceId: string): void {
  openInExplorer(workspaceId, NOTES_PANEL_ID);
}

/** The panel id of the side "북마크" panel. */
export const BOOKMARKS_PANEL_ID = "bookmarks";

/** Opens the side "북마크" panel in the Explorer of `workspaceId`. */
export function openBookmarksPanel(workspaceId: string): void {
  openInExplorer(workspaceId, BOOKMARKS_PANEL_ID);
}

function openInExplorer(workspaceId: string, panelId: string): void {
  try {
    client?.workspaceLayout(workspaceId).open({ panelId }, { placement: { type: "explorer" } });
  } catch (cause) {
    console.error(`[doc-ask] Could not open the ${panelId} panel`, cause);
  }
}
