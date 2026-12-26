import { type AgentToolContext, type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { chatNotes } from "../shared/chat";
import {
  annotate,
  appendToFootnote,
  commentPathOf,
  directiveNumbers,
  isWaiting,
  type Footnote,
  type NoteMeta,
  plainLine,
  prepareFootnotes,
  setNoteMeta,
  splitFollowUps,
  splitTitle,
} from "../shared/markdown";
import { notesPath } from "./chat-notes";
import { readTempNotes, replaceTempNotes } from "./temp-notes";

/**
 * Agent tools over the reader's doc-ask footnotes (설명·질문·시각화·주석·지시): read them, mark
 * instructions used or held back, and, only when the user asks, reply to or add a footnote.
 * Every write rereads the file and writes only if nobody wrote meanwhile.
 */

const targetSchema = z
  .object({
    agent: z.string().optional().describe("Agent id whose answer footnotes to use. Default: the calling agent."),
    doc: z
      .string()
      .optional()
      .describe("Markdown document path (absolute or relative to the agent's cwd) whose footnotes to use."),
  })
  .optional()
  .describe("Which footnotes: an agent conversation (default: your own) or a document. Give at most one.");
type Target = z.output<typeof targetSchema>;

const WRITE_RULE =
  "Use ONLY when the user explicitly asked you in this conversation to write footnotes (reply/add); never on your own initiative.";

async function readOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if ((cause as { code?: string }).code === "ENOENT") return "";
    throw cause;
  }
}

/** The files behind a target, read now. A document's footnotes may be in it or in its comment file. */
interface Loaded {
  kind: "agent" | "doc";
  /** Where footnote definitions may live, in the order a write tries them. */
  files: { path: string; text: string }[];
  /** For a document: its own path and text. */
  doc?: { path: string; text: string };
  notes: Footnote[];
}

async function load(target: Target, agent: AgentToolContext["agent"]): Promise<Loaded> {
  if (target?.agent && target.doc) throw new Error("target에는 agent와 doc 중 하나만 지정하세요.");
  if (target?.doc) {
    const docPath = isAbsolute(target.doc) ? target.doc : resolve(agent.cwd, target.doc);
    const commentPath = commentPathOf(docPath);
    if (!commentPath) throw new Error(`Markdown 문서가 아닙니다: ${target.doc}`);
    const [docText, comments] = await Promise.all([readFile(docPath, "utf8"), readOrEmpty(commentPath)]);
    return {
      kind: "doc",
      doc: { path: docPath, text: docText },
      files: [
        { path: docPath, text: docText },
        { path: commentPath, text: comments },
      ],
      notes: prepareFootnotes(docText, comments).notes,
    };
  }
  const path = notesPath(target?.agent ?? agent.id);
  const text = await readOrEmpty(path);
  return { kind: "agent", files: [{ path, text }], notes: chatNotes(text) };
}

/** Writes `next` over `file` if it still holds what was read; otherwise reports a conflict. */
async function save(file: { path: string; text: string }, next: string): Promise<void> {
  if ((await readOrEmpty(file.path)) !== file.text) {
    throw new Error("저장 실패: 그사이 파일이 바뀌었습니다. 다시 조회한 뒤 시도하세요.");
  }
  await writeFile(file.path, next, "utf8");
}

/** Applies `change` to whichever file defines footnote `label`. */
async function changeDefinition(loaded: Loaded, label: string, change: (text: string) => string | null): Promise<void> {
  for (const file of loaded.files) {
    const next = change(file.text);
    if (next !== null) return save(file, next);
  }
  throw new Error(`각주를 찾지 못했습니다: ${label}`);
}

function find(loaded: Loaded, id: string): Footnote {
  const note = loaded.notes.find((n) => n.label === id);
  if (!note) throw new Error(`각주를 찾지 못했습니다: ${id}`);
  return note;
}

type Status = "pending" | "excluded" | "used";

function statusOf(meta: NoteMeta): Status | undefined {
  if (!meta.comment) return undefined;
  return meta.sent ? "used" : meta.excluded ? "excluded" : "pending";
}

/** The reader's words of an instruction or the body of a note's first unit. */
function bodyOf(note: Footnote): string {
  const first = splitFollowUps(note.content)[0] ?? "";
  return (splitTitle(first)?.body ?? first).trim();
}

function summary(note: Footnote, numbers: Map<string, number>) {
  const units = splitFollowUps(note.content);
  const title = splitTitle(units[0] ?? "");
  const meta = note.meta;
  return {
    id: note.label,
    kind: title?.kind ?? (meta.comment ? "지시" : "설명"),
    subject: title?.subject ?? plainLine((note.content.split("\n")[0] ?? "").slice(0, 120)),
    passage: meta.footnote?.quote ?? note.passage ?? meta.anchor?.quote,
    ...(statusOf(meta) ? { status: statusOf(meta) } : {}),
    ...(numbers.has(note.label) ? { directiveNumber: numbers.get(note.label) } : {}),
    ...(meta.footnote ? { onFootnote: { id: meta.footnote.label, title: meta.footnote.title } } : {}),
    ...(units.length > 1 ? { followUps: units.length - 1 } : {}),
    ...(meta.bookmark ? { bookmark: true } : {}),
    ...(meta.memo ? { memo: meta.memo } : {}),
  };
}

function result(value: unknown) {
  return { text: JSON.stringify(value, null, 2), structuredContent: value };
}

async function guarded(run: () => Promise<unknown>) {
  try {
    return result(await run());
  } catch (cause) {
    return { text: cause instanceof Error ? cause.message : String(cause), isError: true };
  }
}

const listTool = defineAgentTool({
  name: "comments_list",
  title: "List doc-ask footnotes",
  description:
    "List the reader's doc-ask footnotes (kinds: 설명, 질문, 시각화, 주석, 지시, 세션) on an agent conversation or a Markdown document. " +
    "Each item has id (the footnote label, which the reader copies by right-click), kind, subject, passage, and for 지시 its status " +
    "(pending: goes with the next message; excluded: held back; used: already sent) and directiveNumber (the 'N번 지시' number, counted over the whole conversation or document and never changed).",
  input: z.object({
    target: targetSchema,
    kind: z.enum(["설명", "질문", "시각화", "주석", "지시", "세션"]).optional(),
    status: z.enum(["pending", "excluded", "used"]).optional().describe("Only 지시 with this status."),
    footnote: z.string().optional().describe("Only instructions made on passages of this footnote id."),
  }),
  execute: ({ target, kind, status, footnote }, { agent }) =>
    guarded(async () => {
      const loaded = await load(target, agent);
      const numbers = directiveNumbers(loaded.notes);
      const items = loaded.notes
        .map((note) => summary(note, numbers))
        .filter((item) => (!kind || item.kind === kind) && (!status || item.status === status))
        .filter((item) => !footnote || item.onFootnote?.id === footnote);
      return { source: loaded.kind, count: items.length, items };
    }),
});

const getTool = defineAgentTool({
  name: "comments_get",
  title: "Read a doc-ask footnote",
  description: "Read one footnote in full: its original note and each follow-up question and answer, with its passage and metadata.",
  input: z.object({ target: targetSchema, id: z.string().describe("Footnote id (label).") }),
  execute: ({ target, id }, { agent }) =>
    guarded(async () => {
      const loaded = await load(target, agent);
      const note = find(loaded, id);
      const units = splitFollowUps(note.content).map((unit) => {
        const title = splitTitle(unit);
        return title ? { kind: title.kind, subject: title.subject, body: title.body.trim() } : { body: unit.trim() };
      });
      const instructions = loaded.notes
        .filter((n) => n.meta.footnote?.label === id)
        .map((n) => ({ id: n.label, passage: n.meta.footnote?.quote, text: bodyOf(n), status: statusOf(n.meta) }));
      return {
        ...summary(note, directiveNumbers(loaded.notes)),
        units,
        ...(note.meta.images?.length ? { images: note.meta.images } : {}),
        ...(instructions.length ? { instructions } : {}),
      };
    }),
});

const pendingTool = defineAgentTool({
  name: "comments_pending",
  title: "Pending instructions",
  description:
    "The reader's instructions (지시) not yet sent and not held back, in directive-number order: what the next message would carry. " +
    "Use this to find what the reader wants done; mark them used with comments_mark_used once handled.",
  input: z.object({ target: targetSchema }),
  execute: ({ target }, { agent }) =>
    guarded(async () => {
      const loaded = await load(target, agent);
      const numbers = directiveNumbers(loaded.notes);
      const items = loaded.notes
        .filter((n) => isWaiting(n.meta))
        .sort((a, b) => (numbers.get(a.label) ?? 0) - (numbers.get(b.label) ?? 0))
        .map((n) => ({
          number: numbers.get(n.label),
          id: n.label,
          passage: n.meta.footnote?.quote ?? n.passage ?? n.meta.anchor?.quote ?? "",
          ...(n.meta.footnote ? { onFootnote: { id: n.meta.footnote.label, title: n.meta.footnote.title } } : {}),
          instruction: bodyOf(n),
          ...(n.meta.images?.length ? { images: n.meta.images } : {}),
        }));
      return { count: items.length, items };
    }),
});

/** Sets a meta flag on instructions `ids`, each in the file that defines it. */
async function setFlags(target: Target, agent: AgentToolContext["agent"], ids: string[], change: (meta: NoteMeta) => NoteMeta) {
  const changed: string[] = [];
  for (const id of ids) {
    // Reread each time: the previous write changed the file.
    const loaded = await load(target, agent);
    const note = find(loaded, id);
    if (!note.meta.comment) throw new Error(`지시가 아닙니다: ${id}`);
    await changeDefinition(loaded, id, (text) => setNoteMeta(text, id, change(note.meta)));
    changed.push(id);
  }
  return { changed };
}

const markUsedTool = defineAgentTool({
  name: "comments_mark_used",
  title: "Mark instructions used",
  description:
    "Mark the reader's instructions (지시) used, so they no longer ride with the next message; undo=true makes them pending again.",
  input: z.object({
    target: targetSchema,
    ids: z.array(z.string()).min(1).describe("Instruction ids (labels)."),
    undo: z.boolean().optional(),
  }),
  execute: ({ target, ids, undo }, { agent }) =>
    guarded(() => setFlags(target, agent, ids, (meta) => ({ ...meta, sent: !undo }))),
});

const excludedTool = defineAgentTool({
  name: "comments_set_excluded",
  title: "Hold instructions back",
  description: "Hold the reader's instructions (지시) back from the next message (excluded=true), or put them back (false).",
  input: z.object({ target: targetSchema, ids: z.array(z.string()).min(1), excluded: z.boolean() }),
  execute: ({ target, ids, excluded }, { agent }) =>
    guarded(() => setFlags(target, agent, ids, (meta) => ({ ...meta, excluded }))),
});

const replyTool = defineAgentTool({
  name: "comments_reply",
  title: "Reply to a footnote",
  description: `Append a follow-up (heading + your answer) to a footnote, as the side panel does for a follow-up question. ${WRITE_RULE}`,
  input: z.object({
    target: targetSchema,
    id: z.string().describe("Footnote id (label)."),
    kind: z.enum(["설명", "질문", "주석"]).default("주석").describe("Heading kind of the follow-up."),
    subject: z.string().min(1).describe("Short title: the question answered, or what the note is about."),
    body: z.string().min(1).describe("Markdown answer."),
    quote: z.string().optional().describe("Passage of the footnote this follow-up is about, if not the whole footnote."),
  }),
  execute: ({ target, id, kind, subject, body, quote }, { agent }) =>
    guarded(async () => {
      const loaded = await load(target, agent);
      find(loaded, id);
      await changeDefinition(loaded, id, (text) => appendToFootnote(text, id, kind, subject, body, quote));
      return { replied: id };
    }),
});

const addTool = defineAgentTool({
  name: "comments_add",
  title: "Add a footnote to a document",
  description:
    `Add a new footnote on a passage of a Markdown document (target.doc required): the passage is highlighted and the note defined in its .comment.md. ${WRITE_RULE}`,
  input: z.object({
    target: targetSchema,
    passage: z.string().min(1).describe("Exact text in the document to annotate."),
    occurrence: z.number().int().min(0).default(0).describe("Which occurrence of passage, from 0."),
    kind: z.enum(["설명", "주석"]).default("주석"),
    subject: z.string().optional().describe("Title; defaults to the passage."),
    body: z.string().min(1).describe("Markdown note."),
  }),
  execute: ({ target, passage, occurrence, kind, subject, body }, { agent }) =>
    guarded(async () => {
      if (!target?.doc) throw new Error("comments_add는 문서(target.doc)에만 쓸 수 있습니다.");
      const loaded = await load(target, agent);
      const doc = loaded.doc!;
      const comments = loaded.files[1]!;
      let from = -1;
      for (let i = 0; i <= occurrence; i++) {
        from = doc.text.indexOf(passage, from + 1);
        if (from === -1) throw new Error(`문서에서 구절을 찾지 못했습니다: ${passage}`);
      }
      const annotated = annotate(doc.text, comments.text, { from, to: from + passage.length }, kind, subject ?? passage, body);
      // The comment file first: a highlight without its definition would be a broken reference.
      await save(comments, annotated.comments);
      await save(doc, annotated.doc);
      return { added: annotated.id };
    }),
});

/** The 임시 각주 file of a target, keyed as the side panel keys it. */
function tempFileOf(target: Target, agent: AgentToolContext["agent"]): string {
  if (target?.agent && target.doc) throw new Error("target에는 agent와 doc 중 하나만 지정하세요.");
  if (target?.doc) {
    const docPath = isAbsolute(target.doc) ? target.doc : resolve(agent.cwd, target.doc);
    return `doc:${docPath.replace(/\\/g, "/")}`;
  }
  return `agent:${target?.agent ?? agent.id}`;
}

const struckTool = defineAgentTool({
  name: "comments_struck",
  title: "List struck passages",
  description:
    "List passages the reader struck out (Ctrl+Shift+S) on a document or an agent conversation. Struck passages are NOT in the " +
    "document or its footnotes; they live only in the side panel. Each item has id, text (the passage as rendered, so Markdown " +
    "marks may be missing), and hint (rendered characters before it, to pick among repeats). When the reader asks to delete " +
    "struck passages: find each text in the source, delete it, then call comments_struck_clear with the handled ids.",
  input: z.object({ target: targetSchema }),
  execute: ({ target }, { agent }) =>
    guarded(async () => {
      const file = tempFileOf(target, agent);
      const items = (await readTempNotes({ file })).notes
        .filter((n) => n.struck)
        .map((n) => ({ id: n.id, text: n.text, hint: n.hint, ...(n.scope ? { scope: n.scope } : {}) }));
      return { file, count: items.length, items };
    }),
});

const struckClearTool = defineAgentTool({
  name: "comments_struck_clear",
  title: "Clear struck passages",
  description:
    "Remove struck marks (ids from comments_struck) after their passages were deleted from the source, so the side panel stops showing them.",
  input: z.object({ target: targetSchema, ids: z.array(z.string()).min(1) }),
  execute: ({ target, ids }, { agent }) =>
    guarded(async () => {
      const file = tempFileOf(target, agent);
      const { notes } = await readTempNotes({ file });
      const removed = notes.filter((n) => n.struck && ids.includes(n.id)).map((n) => n.id);
      const missing = ids.filter((id) => !removed.includes(id));
      if (removed.length) await replaceTempNotes(file, notes.filter((n) => !removed.includes(n.id)));
      return { removed, ...(missing.length ? { missing } : {}) };
    }),
});

export const commentTools: AgentToolDefinition[] = [
  struckTool,
  struckClearTool,
  listTool,
  getTool,
  pendingTool,
  markUsedTool,
  excludedTool,
  replyTool,
  addTool,
];
