import type { PluginComposer } from "@getpaseo/plugin/client";
import type { SessionModelConfig } from "../shared/explain";
import type { Footnote } from "../shared/markdown";
import { pluginClient } from "./host";

/**
 * 세션: a passage handed to a new Paseo agent of its own, in the workspace of the view it was
 * dragged in. The passage keeps a 세션 item that opens that agent.
 */

/** What a new session runs with: an agent tab's own settings, or the ones picked for it. */
export interface SessionModel {
  provider: string;
  model: string | null;
  thinking: string | null;
  mode: string | null;
  options?: PluginComposer["agent"]["options"];
}

/** The provider, model, effort, mode and options agent `agentId`'s tab runs with; null without one. */
export function agentModelOf(agentId: string): SessionModel | null {
  const agent = pluginClient()?.composers({ agentId })[0]?.agent;
  if (!agent?.provider) return null;
  return { provider: agent.provider, model: agent.model, thinking: agent.thinking, mode: agent.mode, options: agent.options };
}

/** A model picked in the session dialog. */
export function pickedModel(config: SessionModelConfig): SessionModel {
  return { provider: config.provider, model: config.model, thinking: config.thinkingOptionId, mode: config.modeId };
}

/** The first message of a session on `passage` of `source`, with what the reader typed. */
export function sessionPrompt(source: string, passage: string, text: string, instructions = ""): string {
  const quote = passage
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return [
    `${source}의 다음 구절${text ? "에 대해:" : ""}`,
    quote,
    ...(text ? ["", text] : []),
    ...(instructions ? ["", "<instructions>", instructions, "</instructions>"] : []),
  ].join("\n");
}

/** Starts a session in `workspaceId` and shows its tab at the right end; resolves to its id. */
export async function startSession(workspaceId: string, model: SessionModel, prompt: string): Promise<string> {
  const client = pluginClient();
  if (!client) throw new Error("연결되지 않았습니다.");
  const agent = await client.paseo.workspaces.ref(workspaceId).agents.create({
    config: {
      provider: model.model ? `${model.provider}/${model.model}` : model.provider,
      ...(model.mode ? { modeId: model.mode } : {}),
      ...(model.thinking ? { thinkingOptionId: model.thinking } : {}),
      ...(model.options && Object.keys(model.options).length ? { options: { ...model.options } } : {}),
    },
    prompt,
  });
  showAgentTab(workspaceId, agent.id, { focus: false, toEnd: true });
  return agent.id;
}

/**
 * The current session of a footnote file: the agent of its newest 세션 item (labels grow as items
 * are added), while it still exists and is not archived; null otherwise.
 */
export async function liveSessionOf(notes: readonly Footnote[]): Promise<string | null> {
  let newest: Footnote | undefined;
  for (const note of notes) {
    if (note.meta.agent && (!newest || Number(note.label) > Number(newest.label))) newest = note;
  }
  const agentId = newest?.meta.agent;
  const client = pluginClient();
  if (!agentId || !client) return null;
  try {
    const found = await client.paseo.agents.ref(agentId).refresh();
    return found && !found.agent.archivedAt ? agentId : null;
  } catch {
    return null;
  }
}

/** Sends `prompt` to session `agentId` and shows its tab without switching to it. */
export async function sendToSession(workspaceId: string, agentId: string, prompt: string): Promise<void> {
  const client = pluginClient();
  if (!client) throw new Error("연결되지 않았습니다.");
  await client.paseo.agents.ref(agentId).send(prompt);
  showAgentTab(workspaceId, agentId, { focus: false });
}

/** Paseo's own agent tab. */
const AGENT_PANEL = "paseo/agent";

/** Opens agent `agentId`'s tab in `workspaceId`; `toEnd` moves it to the right end of its pane. */
export function showAgentTab(workspaceId: string, agentId: string, { focus = true, toEnd = false } = {}): void {
  const client = pluginClient();
  if (!client) return;
  try {
    const layout = client.workspaceLayout(workspaceId);
    const { tabId, paneId } = layout.open(
      { panelId: AGENT_PANEL, params: { agentId } },
      { intent: focus ? "reveal" : "background" },
    );
    const pane = toEnd && paneId ? layout.get().panes.find((p) => p.id === paneId) : undefined;
    if (toEnd && pane && paneId && pane.tabIds.at(-1) !== tabId) layout.move(tabId, { type: "pane", paneId });
  } catch (cause) {
    console.error("[doc-ask] Could not open the session's tab", cause);
  }
}
