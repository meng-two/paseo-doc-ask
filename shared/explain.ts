import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { imageIdsSchema } from "./images";

/** The label key of explainer agents; its value is the workspace the explainer serves. */
export const EXPLAINER_LABEL = "paseo-doc-ask";
/** The label key of path-search agents (`mode: "path"`); its value is the workspace served. */
export const PATH_EXPLAINER_LABEL = "paseo-doc-ask-path";

/** Which model setting an agent runs with: `explain` answers asks, `path` finds file paths. */
export type ExplainerRole = "explain" | "path";

/** `term` explains, `question` answers a question, `visual` explains through a visual aid. */
export const askModeSchema = z.enum(["term", "question", "visual", "path"]);
export type AskMode = z.infer<typeof askModeSchema>;

/** Asks the workspace's resident explainer agent about a selected passage. */
export const explainRpc = defineRpc({
  name: "doc-ask.explain",
  input: z.object({
    workspaceId: z.string(),
    path: z.string(),
    /** Whole document text at question time. The server sends it only when the agent lacks it. */
    document: z.string(),
    selection: z.string().min(1),
    /** `term` explains the selection; `question` answers `question` about it. */
    mode: askModeSchema,
    question: z.string().optional(),
    /** An earlier explanation the selection was taken from, when asking about a footnote. */
    context: z.string().optional(),
    /** The passage of the document or answer that footnote is about, when asking about one. */
    passage: z.string().optional(),
    /** Names the request so `explainStream` can follow its answer while it is written. */
    requestId: z.string().optional(),
    /**
     * On a web page (`path` = `web:<url>`): the elements with an id the selection touches,
     * inside it or around it (`ancestor`), as clues to where the passage comes from.
     */
    elements: z.array(z.object({ id: z.string(), tag: z.string(), ancestor: z.boolean() })).max(200).optional(),
    /**
     * The reader's instructions (지시) on the document or page not yet sent with a question and
     * not held back, by their number: each passage and what the reader wrote about it. They go
     * out once, with the next question.
     */
    readerNotes: z
      .array(
        z.object({
          number: z.number().int().optional(),
          quote: z.string(),
          comment: z.string(),
          images: imageIdsSchema.optional(),
        }),
      )
      .max(100)
      .optional(),
    /** Images pasted with the question or request, by stored id (`imageSaveRpc`). */
    images: imageIdsSchema.optional(),
  }),
  /** `answer` is null while a request with `requestId` is still running: follow it with `explainWaitRpc`. */
  output: z.object({ answer: z.string().nullable(), agentId: z.string().nullable().optional() }),
});

/**
 * Waits a while longer for the `explainRpc` request `requestId`. The daemon ends a plugin call
 * after 30 seconds, so each call returns within that, with `answer` null if still running.
 */
export const explainWaitRpc = defineRpc({
  name: "doc-ask.explain.wait",
  input: z.object({ requestId: z.string() }),
  output: z.object({ answer: z.string().nullable(), agentId: z.string().nullable().optional() }),
});

/** Runs an `explainRpc` request to its answer however long it takes, one bounded call at a time. */
export async function explainToEnd<I extends { requestId: string }>(
  explain: (input: I) => Promise<{ answer: string | null; agentId?: string | null }>,
  wait: (input: { requestId: string }) => Promise<{ answer: string | null; agentId?: string | null }>,
  input: I,
): Promise<{ answer: string; agentId?: string }> {
  let reply = await explain(input);
  while (reply.answer === null) reply = await wait({ requestId: input.requestId });
  return reply.agentId ? { answer: reply.answer, agentId: reply.agentId } : { answer: reply.answer };
}

/** The answer of an `explainRpc` request so far, sent again as it grows. */
export const explainStream = defineSubscription({
  name: "doc-ask.explain.stream",
  input: z.object({ requestId: z.string() }),
  event: z.object({ text: z.string() }),
});

/** Cancels the `explainRpc` request `requestId`; its call fails and its explainer is discarded. */
export const explainCancelRpc = defineRpc({
  name: "doc-ask.explain.cancel",
  input: z.object({ requestId: z.string() }),
  output: z.object({ canceled: z.boolean() }),
});

/** The explainer answering request `requestId`; null before one is free or after it finished. */
export const explainSessionRpc = defineRpc({
  name: "doc-ask.explain.session",
  input: z.object({ requestId: z.string() }),
  output: z.object({ agentId: z.string().nullable() }),
});

/** Starts a fresh explainer session for the workspace by archiving the current one. */
export const resetRpc = defineRpc({
  name: "doc-ask.reset",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ retired: z.number() }),
});

/** Retires explainer sessions across every workspace so the next question starts fresh. */
export const resetAllRpc = defineRpc({
  name: "doc-ask.reset.all",
  input: z.object({}),
  output: z.object({ retired: z.number() }),
});

export const DEFAULT_EXPLAINER_PROVIDER = "claude";
export const DEFAULT_EXPLAINER_MODEL = "claude-sonnet-5-5";
export const DEFAULT_EXPLAINER_THINKING = "low";

export const DEFAULT_PATH_PROVIDER = "antigravity";
export const DEFAULT_PATH_MODEL = "gemini-4-hydrogen";
export const DEFAULT_PATH_THINKING = "low";

/** Host-wide model and effort used when creating explainer sessions. */
export const modelSettings = defineSettings({
  id: "model",
  scope: "host",
  version: 1,
  schema: z.object({
    provider: z.string().default(DEFAULT_EXPLAINER_PROVIDER),
    model: z.string().default(DEFAULT_EXPLAINER_MODEL),
    thinkingOptionId: z.string().nullable().default(DEFAULT_EXPLAINER_THINKING),
  }),
});

export type ExplainerModelConfig = z.output<typeof modelSettings.schema>;

/** Host-wide model and effort used by path-search agents (`mode: "path"` requests). */
export const pathModelSettings = defineSettings({
  id: "path-model",
  scope: "host",
  version: 1,
  schema: z.object({
    provider: z.string().default(DEFAULT_PATH_PROVIDER),
    model: z.string().default(DEFAULT_PATH_MODEL),
    thinkingOptionId: z.string().nullable().default(DEFAULT_PATH_THINKING),
  }),
});

/** The settings entry holding each role's model. */
export const roleModelSettings = { explain: modelSettings, path: pathModelSettings } as const;

/**
 * The model a new 세션 last started with where it had to be picked (from a document), offered
 * first next time. An empty provider means none was picked yet.
 */
export const sessionModelSettings = defineSettings({
  id: "session-model",
  scope: "host",
  version: 1,
  schema: z.object({
    provider: z.string().default(""),
    model: z.string().default(""),
    thinkingOptionId: z.string().nullable().default(null),
    /** The approval (permission) mode; null leaves the provider's default. */
    modeId: z.string().nullable().default(null),
  }),
});

export type SessionModelConfig = z.output<typeof sessionModelSettings.schema>;

export function defaultModelConfig(role: ExplainerRole = "explain"): ExplainerModelConfig {
  return role === "path"
    ? { provider: DEFAULT_PATH_PROVIDER, model: DEFAULT_PATH_MODEL, thinkingOptionId: DEFAULT_PATH_THINKING }
    : {
        provider: DEFAULT_EXPLAINER_PROVIDER,
        model: DEFAULT_EXPLAINER_MODEL,
        thinkingOptionId: DEFAULT_EXPLAINER_THINKING,
      };
}

/** Formats `provider/model` for `agents.create` without altering slashes inside `model`. */
export function providerModelId(provider: string, model: string): string {
  return `${provider.trim()}/${model.trim()}`;
}

export function sameModelConfig(a: ExplainerModelConfig, b: ExplainerModelConfig): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    (a.thinkingOptionId ?? null) === (b.thinkingOptionId ?? null)
  );
}

export function matchesAgentModel(
  agent: { provider?: string | null; model?: string | null; thinkingOptionId?: string | null },
  config: ExplainerModelConfig,
): boolean {
  return (
    agent.provider === config.provider &&
    (agent.model ?? null) === config.model &&
    (agent.thinkingOptionId ?? null) === (config.thinkingOptionId ?? null)
  );
}

/** Extra instructions sent with every question, such as "간단간결히 설명한다". */
export const promptSettings = defineSettings({
  id: "prompt",
  scope: "host",
  version: 1,
  schema: z.object({ extraPrompt: z.string().default("") }),
});

/** Asks the workspace's explainer to commit only the footnote changes of a document. */
export const commitRpc = defineRpc({
  name: "doc-ask.commit-footnotes",
  input: z.object({ workspaceId: z.string(), path: z.string() }),
  output: z.object({ committed: z.boolean(), summary: z.string() }),
});

/** Reads a document's comment file (`a.md` → `a.comment.md`); empty when it does not exist. */
export const commentsReadRpc = defineRpc({
  name: "doc-ask.comments.read",
  input: z.object({ path: z.string() }),
  output: z.object({ text: z.string() }),
});

/** Writes a document's comment file if it still holds `base`, so concurrent edits are not lost. */
export const commentsWriteRpc = defineRpc({
  name: "doc-ask.comments.write",
  input: z.object({ path: z.string(), text: z.string(), base: z.string() }),
  output: z.object({ status: z.enum(["written", "conflict"]) }),
});

/**
 * One page of the bookmarked footnotes across the comment files of the workspace's project, ordered by when
 * they were bookmarked (the comment file's last change for bookmarks older than that record).
 */
export const bookmarksRpc = defineRpc({
  name: "doc-ask.bookmarks",
  input: z.object({
    workspaceId: z.string(),
    order: z.enum(["asc", "desc"]).default("desc"),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(500).default(20),
  }),
  output: z.object({
    items: z.array(
      z.object({
        documentPath: z.string(),
        /** For a footnote on an agent conversation: the agent and its title. */
        agentId: z.string().optional(),
        agentTitle: z.string().nullable().optional(),
        label: z.string(),
        title: z.string(),
        memo: z.string().nullable(),
        content: z.string(),
        /** ISO time the list is ordered by. */
        bookmarkedAt: z.string(),
      }),
    ),
    total: z.number(),
  }),
});
