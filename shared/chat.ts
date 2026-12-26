import {
  defineAttachmentSource,
  defineRpc,
  defineSettings,
  type PluginAttachmentItem,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";
import {
  anchorRange,
  buildFootnote,
  type Footnote,
  type FootnotePassage,
  directiveNumbers,
  isWaiting,
  locateRendered,
  type Mark,
  type NoteAnchor,
  nextFootnoteLabel,
  prepareFootnotes,
  plainLine,
  setNoteMeta,
  orderMarks,
  wrapMark,
  type TextRange,
} from "./markdown";
import { ANSWER_MARK_BASE, answerMarkers } from "./answer-links";

export { anchorRange };

/**
 * Footnotes on agent messages. Messages never change, so a footnote points at a message and the
 * nth occurrence of a passage in it instead of marking the text. The footnotes of one agent live
 * in a plugin-owned comment file on the daemon, in the same format as a document's.
 */

/** Reads an agent's footnotes; empty when it has none. */
export const chatNotesReadRpc = defineRpc({
  name: "doc-ask.chat-notes.read",
  input: z.object({ agentId: z.string() }),
  output: z.object({ text: z.string() }),
});

/** Writes an agent's footnotes if the file still holds `base`. */
export const chatNotesWriteRpc = defineRpc({
  name: "doc-ask.chat-notes.write",
  input: z.object({ agentId: z.string(), text: z.string(), base: z.string() }),
  output: z.object({ status: z.enum(["written", "conflict"]) }),
});

/**
 * The reader's unsent instructions ride with their next message as one composer attachment of
 * this source. The plugin attaches it itself; the source's picker has nothing to offer, since
 * the search cannot tell which conversation it serves.
 */
export const directivesSearchRpc = defineRpc({
  name: "doc-ask.directives.search",
  input: z.object({ query: z.string() }),
  output: PluginAttachmentSearchPayloadSchema,
});

export const directivesSource = defineAttachmentSource({
  id: "directives",
  title: "지시",
  icon: "MessageSquareQuote",
  pickerTitle: "보낼 지시",
  searchPlaceholder: "보낼 지시는 자동으로 첨부됩니다",
  search: directivesSearchRpc,
});

const DIRECTIVES_HEADER =
  "[이전 답변에 대한 사용자 지시] 각 소제목은 지시 번호(사용자가 이 대화에서 지시를 단 순서. 이전 메시지에 실린 지시부터 이어 세므로 1부터 시작하지 않을 수 있다)와, 그 지시가 달린 답변이 몇 턴 전 답변인지(직전 답변 = 1턴 전)이고, 그 아래 인용(>)은 그 답변의 구절, 그 아래가 그 구절에 대한 지시다. 사용자가 이 메시지에서 \"N번 지시\"라고 하면 이 번호다. 인용 안에 \"그 중:\"과 한 단계 더 깊은 인용이 있으면, 바깥 인용은 구절이 든 단락(길면 앞뒤를 …로 자름)이고 지시는 안쪽 인용의 구절에 대한 것이다. 인용 안에 \"각주(…) 중:\"과 이중 인용(> >)이 있으면, 그 지시는 답변 구절 자체가 아니라 사용자가 그 구절에 대해 따로 받은 AI 해설(각주)의 그 부분에 대한 것이다. 답변에서 어떤 지시에 답하거나 그 지시를 이행한 결과를 알리는 부분은 줄 맨 앞(제목이나 목록이면 그 기호 바로 뒤)에 [지시 N]을 그대로 붙여 시작한다. N은 위 지시 번호이고, 여러 지시를 함께 다루면 [지시 6] [지시 7]처럼 나란히 쓴다. 사용자의 화면에서 지시와 답변을 서로 잇는 표식이다.";

/**
 * The attachment carrying `pending` instructions; its id changes whenever what goes out does.
 * Its link names the instructions' labels, so the sent message can list them later.
 */
export function directivesAttachment(pending: {
  block: string;
  labels: readonly string[];
  items: readonly { comment: string }[];
}): PluginAttachmentItem {
  const text = `${DIRECTIVES_HEADER}\n\n${pending.block}`;
  // The chip shows the instructions themselves, without a hover.
  const comments = pending.items.map((item) => item.comment.replace(/\s+/g, " ").trim()).filter(Boolean);
  return {
    id: `directives:${messageKey(text)}`,
    identifier: `${pending.items.length}개`,
    title: comments.length ? comments.join(" · ") : "이전 답변에 대한 지시",
    // Paseo opens only http(s) links, so pressing the chip does nothing.
    url: `paseo-doc-ask:directives?labels=${pending.labels.join(",")}`,
    text,
    resourceType: directivesAttachmentType,
  };
}

/** The instruction labels an instructions attachment's link names; null for a link without them. */
export function directiveLabelsOf(url: string): string[] | null {
  const match = /[?&]labels=([^&]*)/.exec(url);
  return match ? match[1].split(",").filter(Boolean) : null;
}

/**
 * The instructions an already sent attachment carried, as list rows with their answers' ages as
 * that message named them: those `labels` name, or, for an attachment from before labels were
 * kept, those whose quoted passage and words appear in its `text`, in that order. Instructions
 * since deleted are left out.
 */
export function sentDirectives(notes: Footnote[], text: string, labels: readonly string[] | null): DirectiveEntry[] {
  const own = notes.filter((note) => note.meta.comment && note.meta.anchor);
  if (labels) {
    // Numbered, each instruction has its own heading, in label order.
    const numbered = [...text.matchAll(/^### 지시 \d+ \(/gm)];
    if (numbered.length === labels.length) {
      return labels.flatMap((label, i) => {
        const note = own.find((n) => n.label === label);
        const lineEnd = text.indexOf("\n", numbered[i].index);
        return note ? [directiveEntryOf(note, sentHeadingAt(text, lineEnd === -1 ? text.length : lineEnd))] : [];
      });
    }
    // Its instructions go in the text in label order, so each is looked for after the last.
    let cursor = 0;
    return labels.flatMap((label) => {
      const note = own.find((n) => n.label === label);
      if (!note) return [];
      const passage = (note.meta.anchor as NoteAnchor).quote.trim().split("\n")[0];
      const at = text.indexOf(passage, cursor);
      if (at !== -1) cursor = at;
      return [directiveEntryOf(note, at === -1 ? {} : sentHeadingAt(text, at))];
    });
  }
  return own
    .map((note) => {
      const quote = (note.meta.anchor as NoteAnchor).quote;
      return { note, at: text.indexOf(quoteComments([{ quote, comment: commentOf(note), footnote: note.meta.footnote }])) };
    })
    .filter(({ at }) => at !== -1)
    .sort((a, b) => a.at - b.at)
    .map(({ note, at }) => directiveEntryOf(note, sentHeadingAt(text, at)));
}

/**
 * The instruction number and answer age named in the last heading of a sent attachment's `text`
 * before `at`. No number for an attachment from before instructions were numbered.
 */
function sentHeadingAt(text: string, at: number): { number?: number; turnsAgo?: number } {
  let last: RegExpMatchArray | undefined;
  // "### 지시 3 (직전 답변)", or before instructions were numbered "### 직전 답변".
  const heading = /^### (?:지시 (\d+) \()?(직전 답변|\d+턴 전 답변|이전 답변\(시점 확인 안 됨\))\)?$/gm;
  for (const match of text.slice(0, at).matchAll(heading)) {
    last = match;
  }
  const number = last?.[1] ? Number(last[1]) : undefined;
  const name = last?.[2];
  const turns = name && /^(\d+)턴 전/.exec(name);
  const turnsAgo = name === "직전 답변" ? 1 : turns ? Number(turns[1]) : undefined;
  return { ...(number !== undefined ? { number } : {}), ...(turnsAgo !== undefined ? { turnsAgo } : {}) };
}

function directiveEntryOf(note: Footnote, sent: { number?: number; turnsAgo?: number }): DirectiveEntry {
  const anchor = note.meta.anchor as NoteAnchor;
  return {
    label: note.label,
    quote: note.meta.footnote?.quote ?? anchor.quote,
    comment: commentOf(note),
    ...sent,
  };
}

/** The resource type that marks the instructions attachment among a composer's attachments. */
export const directivesAttachmentType = "doc-ask-directives";

/**
 * A stable key for a message: a hash of its text. The provider's message id cannot be used:
 * Claude gives the API message id while an answer streams but the transcript entry's uuid when
 * the conversation is replayed after a restart, so footnotes keyed by id would vanish.
 */
export function messageKey(text: string): string {
  text = text.trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `h:${hash.toString(16)}:${text.length}`;
}

/** The anchor for `range` of `text`: the passage and how many times it occurs before. */
export function anchorAt(message: string, text: string, range: TextRange): NoteAnchor {
  const quote = text.slice(range.from, range.to);
  let occurrence = 0;
  for (let i = text.indexOf(quote); i !== -1 && i < range.from; i = text.indexOf(quote, i + 1)) occurrence++;
  return { message, quote, occurrence };
}

/**
 * An agent's footnotes in label order, numbered: AI explanations from 1, then the reader's
 * instructions after them. Instructions show no number, so explanations number without gaps;
 * theirs only tells footnotes apart for hover and click.
 */
export function chatNotes(comments: string): Footnote[] {
  const byLabel = prepareFootnotes("", comments).notes.sort(
    (a, b) => (Number(a.label) || 0) - (Number(b.label) || 0),
  );
  const ordered = [...byLabel.filter((note) => !note.meta.comment), ...byLabel.filter((note) => note.meta.comment)];
  return ordered.map((note, index) => ({
    ...note,
    number: index + 1,
    ...(note.meta.anchor ? { passage: plainLine(note.meta.anchor.quote) } : {}),
  }));
}

const NO_MARKS: Mark[] = [];

/** The footnotes on message `key` that still find their passage, in passage order. */
function placedNotes(text: string, key: string, notes: Footnote[]): { note: Footnote; range: TextRange }[] {
  return notes
    .filter((note) => note.meta.anchor?.message === key)
    .map((note) => ({ note, range: anchorRange(text, note.meta.anchor as NoteAnchor) }))
    .filter((entry): entry is { note: Footnote; range: TextRange } => entry.range !== null)
    .sort((a, b) => a.range.from - b.range.from || a.range.to - b.range.to || a.note.number - b.note.number);
}

/**
 * Prepares one message for display. Each passage is wrapped in sentinels, with no number:
 * hovering or clicking it opens the footnote. AI explanations and the reader's instructions get
 * their own sentinels; passages may overlap or nest, so every footnote stays painted and reachable.
 */
export function chatMarks(text: string, key: string, notes: Footnote[]): { body: string; marks: Mark[] } {
  // Most messages carry no footnote: return the text as is, with one shared empty list.
  const answered = notes.filter((note) => note.meta.answers?.includes(key));
  if (answered.length === 0 && !notes.some((note) => note.meta.anchor?.message === key)) return { body: text, marks: NO_MARKS };
  const placed = placedNotes(text, key, notes);
  // An instruction on a footnote's passage is painted in the side panel, not on the answer.
  const shown = placed.filter(({ note }) => !note.meta.comment || !note.meta.footnote);

  // Insertions by offset: closing sentinels first, then opening ones.
  const opens = new Map<number, string>();
  const closes = new Map<number, string>();
  const marks: Mark[] = shown.map(({ note }) => ({
    text: note.meta.anchor?.quote ?? "",
    number: note.number,
    ...(note.meta.comment ? { comment: true } : {}),
    ...(note.meta.comment && note.meta.sent ? { sent: true } : {}),
  }));
  // The markers of the instructions this message answers.
  const numbers = answered.length ? directiveNumbers(notes) : null;
  const linked = new Set(answered.map((note) => numbers?.get(note.label)));
  const answers = linked.size ? answerMarkers(text).filter((marker) => linked.has(marker.number)) : [];
  for (const { number, from, to } of answers) {
    marks.push({ text: text.slice(from, to), number: ANSWER_MARK_BASE + number, answer: true });
  }
  // Outer passages open first and close last, so sentinels at one offset nest.
  const nested = [
    ...shown.map(({ note, range }) => ({ range, comment: note.meta.comment === true })),
    ...answers.map(({ from, to }) => ({ range: { from, to }, comment: false })),
  ].map((entry, index) => ({ ...entry, index }));
  nested.sort((a, b) => a.range.from - b.range.from || b.range.to - a.range.to);
  nested.forEach(({ range, comment, index }) => {
    const [open, close] = wrapMark("\0", index, comment).split("\0");
    opens.set(range.from, (opens.get(range.from) ?? "") + open);
    closes.set(range.to, close + (closes.get(range.to) ?? ""));
  });
  const offsets = [...new Set([...opens.keys(), ...closes.keys()])].sort((a, b) => b - a);
  let body = text;
  for (const offset of offsets) {
    body = body.slice(0, offset) + (closes.get(offset) ?? "") + (opens.get(offset) ?? "") + body.slice(offset);
  }
  return { body: orderMarks(body, marks), marks };
}

interface QuotedComment {
  quote: string;
  comment: string;
  /** Set when the comment is on a passage of the footnote on `quote`, not on `quote` itself. */
  footnote?: Pick<FootnotePassage, "title" | "quote">;
  /** The paragraph around the passage the comment is on (`paragraphAround`), when known. */
  context?: string;
}

const quoteLines = (text: string, prefix: string) =>
  text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");

/** `passage` quoted with `prefix`; with its paragraph `context`, that quoted and the passage nested under it. */
function quoteInContext(passage: string, context: string | undefined, prefix: string): string {
  if (!context) return quoteLines(passage, prefix);
  return `${quoteLines(context, prefix)}\n${prefix.trimEnd()}\n${prefix}그 중:\n${quoteLines(passage, `${prefix}> `)}`;
}

/** Characters of a paragraph kept on each side of the passage. */
const CONTEXT_CHARS = 200;
/** A line that starts a block of its own: a list item, heading or table row. */
const STARTS_BLOCK = /^\s*(?:[-*+]\s|\d+[.)]\s|#|\|)/;
/** A line that is a block by itself: a heading or table row. */
const ONE_LINE_BLOCK = /^\s*(?:#|\|)/;

/**
 * The block of Markdown `text` that `range` lies in, for showing where a passage comes from: its
 * paragraph, list item or table row, cut to `CONTEXT_CHARS` on each side of the passage. Null when
 * the passage is the whole block.
 */
export function paragraphAround(text: string, range: TextRange): string | null {
  const lines = text.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const lineOf = (at: number) => {
    let i = 0;
    while (i + 1 < starts.length && starts[i + 1] <= at) i++;
    return i;
  };
  let top = lineOf(range.from);
  let bottom = lineOf(Math.max(range.from, range.to - 1));
  while (top > 0 && !STARTS_BLOCK.test(lines[top]) && lines[top - 1].trim() !== "" && !ONE_LINE_BLOCK.test(lines[top - 1])) top--;
  while (
    bottom + 1 < lines.length &&
    !ONE_LINE_BLOCK.test(lines[bottom]) &&
    lines[bottom + 1].trim() !== "" &&
    !STARTS_BLOCK.test(lines[bottom + 1])
  ) {
    bottom++;
  }
  let before = text.slice(starts[top], range.from);
  let after = text.slice(range.to, starts[bottom] + lines[bottom].length);
  if (before.length > CONTEXT_CHARS) before = `…${before.slice(-CONTEXT_CHARS)}`;
  if (after.length > CONTEXT_CHARS) after = `${after.slice(0, CONTEXT_CHARS)}…`;
  const passage = text.slice(range.from, range.to);
  const paragraph = `${before}${passage}${after}`.trim();
  return paragraph === passage.trim() ? null : paragraph;
}

/**
 * Each passage quoted, followed by its comment. A comment on a footnote's passage quotes the
 * answer's passage, then, nested under the footnote's title, the footnote's passage. With its
 * `context`, the passage is quoted inside its paragraph.
 */
function quoteComments(entries: QuotedComment[]): string {
  return entries
    .map(({ quote, comment, footnote, context }) => {
      const quoted = footnote
        ? `${quoteLines(quote, "> ")}\n>\n> 각주(${footnote.title}) 중:\n${quoteInContext(footnote.quote, context, "> > ")}`
        : quoteInContext(quote, context, "> ");
      // An empty comment only points at the passage.
      return comment ? `${quoted}\n\n${comment}` : quoted;
    })
    .join("\n\n");
}

/**
 * The reader's instruction on `quote`, a passage of footnote `parentLabel` (an AI explanation
 * of an answer passage). It hangs on the same answer passage, so it goes out grouped with that
 * answer, and keeps the footnote's title and the passage in case the footnote changes. Null
 * when the footnote is gone or carries no anchor.
 */
export function commentOnFootnote(
  comments: string,
  parentLabel: string,
  quote: string,
  comment: string,
  options: { excluded?: boolean; images?: string[]; bookmark?: { bookmark?: true; bookmarkedAt?: string } } = {},
): { comments: string; id: string } | null {
  const parent = chatNotes(comments).find((note) => note.label === parentLabel);
  if (!parent?.meta.anchor || parent.meta.comment) return null;
  const title = (parent.content.split("\n")[0] ?? "").replace(/\*\*/g, "").trim() || `각주 ${parent.number}`;
  const id = nextFootnoteLabel(comments);
  const existing = comments.replace(/\s+$/, "");
  const definition = buildFootnote(id, "지시", quote, comment);
  const appended = existing === "" ? `${definition}\n` : `${existing}\n\n${definition}\n`;
  const meta = {
    anchor: parent.meta.anchor,
    comment: true,
    footnote: { label: parentLabel, title, quote },
    ...options.bookmark,
    ...(options.excluded ? { excluded: true } : {}),
    ...(options.images?.length ? { images: options.images } : {}),
  };
  return { comments: setNoteMeta(appended, id, meta) ?? appended, id };
}

/** A comment's own words: the definition starts with its bold title, such as "지시: …". */
function commentOf(note: Footnote): string {
  return note.content.replace(/^\*\*[^\n]*\*\*\s*/, "").trim();
}

/** What is known of an answer: its text, and how many turns ago it came (1: the latest). */
export interface AnswerInfo {
  text?: string;
  turnsAgo?: number;
}

/** How an answer `turnsAgo` turns back is named to the agent. */
export function answerAge(turnsAgo: number | undefined): string {
  if (turnsAgo === undefined) return "이전 답변(시점 확인 안 됨)";
  return turnsAgo <= 1 ? "직전 답변" : `${turnsAgo}턴 전 답변`;
}

/**
 * The reader's comments not yet sent to the agent and not held back, on every answer, by their
 * number (`directiveNumbers`): each headed by its number and how many turns ago its answer came,
 * its passage quoted and followed by its comment. `answers` tells the text (for the paragraph
 * around the passage) and age of the answers it knows; comments on others still go, after their
 * passage alone. Null when there are none.
 */
export function unsentComments(
  notes: Footnote[],
  answers: ReadonlyMap<string, AnswerInfo>,
): { block: string; labels: string[]; items: { quote: string; comment: string; turnsAgo?: number }[] } | null {
  const numbers = directiveNumbers(notes);
  const entries = unsentByAnswer(notes, answers, false)
    .flatMap(({ turnsAgo, entries }) => entries.map((entry) => ({ ...entry, turnsAgo, number: numbers.get(entry.label) ?? 0 })))
    .sort((a, b) => a.number - b.number);
  if (entries.length === 0) return null;
  return {
    block: entries
      .map((entry) => `### 지시 ${entry.number} (${answerAge(entry.turnsAgo)})\n\n${quoteComments([entry])}`)
      .join("\n\n"),
    labels: entries.map((entry) => entry.label),
    items: entries.map(({ quote, comment, footnote, turnsAgo }) => ({
      quote: footnote?.quote ?? quote,
      comment,
      ...(turnsAgo !== undefined ? { turnsAgo } : {}),
    })),
  };
}

/** One unsent instruction as a list shows it. */
export interface DirectiveEntry {
  label: string;
  /** The passage it is on: of the answer, or of the footnote it was made on. */
  quote: string;
  comment: string;
  turnsAgo?: number;
  /** For an instruction already sent, the number its message gave it. */
  number?: number;
}

/**
 * Every unsent instruction, held back or not, for a list the reader can switch them on and off
 * in: those going out by their number (`directiveNumbers`), then the held-back ones in the order
 * `unsentComments` would send them.
 */
export function unsentDirectives(notes: Footnote[], answers: ReadonlyMap<string, AnswerInfo>): DirectiveEntry[] {
  const numbers = directiveNumbers(notes);
  const waiting = new Set(notes.filter((note) => isWaiting(note.meta)).map((note) => note.label));
  const rank = (entry: DirectiveEntry) => (waiting.has(entry.label) ? (numbers.get(entry.label) ?? 0) : Infinity);
  return unsentByAnswer(notes, answers, true)
    .flatMap(({ turnsAgo, entries }) =>
      entries.map(({ label, quote, comment, footnote }) => ({
        label,
        quote: footnote?.quote ?? quote,
        comment,
        ...(turnsAgo !== undefined ? { turnsAgo } : {}),
      })),
    )
    .sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
}

/** Unsent instructions grouped by answer, oldest answer first, each group in passage order. */
function unsentByAnswer(notes: Footnote[], answers: ReadonlyMap<string, AnswerInfo>, withExcluded: boolean) {
  const groups = new Map<string, Footnote[]>();
  for (const note of notes) {
    const anchor = note.meta.anchor;
    if (!note.meta.comment || note.meta.sent || (note.meta.excluded && !withExcluded) || !anchor) continue;
    const group = groups.get(anchor.message);
    if (group) group.push(note);
    else groups.set(anchor.message, [note]);
  }
  const byLabel = (a: Footnote, b: Footnote) => (Number(a.label) || 0) - (Number(b.label) || 0);
  const answersInOrder = [...groups].map(([key, group]) => {
    const { text, turnsAgo } = answers.get(key) ?? {};
    const at = (note: Footnote) => (text ? (anchorRange(text, note.meta.anchor as NoteAnchor)?.from ?? Infinity) : Infinity);
    const ordered = [...group].sort((a, b) => at(a) - at(b) || byLabel(a, b));
    return {
      turnsAgo,
      first: Math.min(...group.map((note) => Number(note.label) || 0)),
      entries: ordered.map((note) => {
        const context = contextOf(note, notes, text);
        return {
          label: note.label,
          quote: (note.meta.anchor as NoteAnchor).quote,
          comment: commentOf(note),
          footnote: note.meta.footnote,
          ...(context ? { context } : {}),
        };
      }),
    };
  });
  // Oldest answer first; one of unknown age lies beyond the turns looked at, so it comes first.
  answersInOrder.sort((a, b) => (b.turnsAgo ?? Infinity) - (a.turnsAgo ?? Infinity) || a.first - b.first);
  return answersInOrder;
}

/**
 * The paragraph around the passage instruction `note` is on: in the footnote it was made on, or
 * else in the answer `text`. Undefined when that text is not known or the passage is not found.
 */
function contextOf(note: Footnote, notes: Footnote[], text: string | undefined): string | undefined {
  const footnote = note.meta.footnote;
  if (footnote) {
    const body = notes.find((n) => n.label === footnote.label)?.content;
    if (!body) return undefined;
    const at = body.indexOf(footnote.quote);
    const range = at !== -1 ? { from: at, to: at + footnote.quote.length } : locateRendered(body, footnote.quote);
    return (range && paragraphAround(body, range)) ?? undefined;
  }
  const range = text ? anchorRange(text, note.meta.anchor as NoteAnchor) : null;
  return (range && text && paragraphAround(text, range)) ?? undefined;
}

/**
 * How many turns ago each answer in `timeline` (oldest first) came, by message key: 1 for the
 * answers after the last user message, 2 for those before it, and so on.
 */
export function answerAges(timeline: readonly { type: string; text?: string }[]): Map<string, number> {
  const ages = new Map<string, number>();
  let userMessages = 0;
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i];
    if (item.type === "user_message") userMessages++;
    else if (item.type === "assistant_message" && item.text) {
      const key = messageKey(item.text);
      if (!ages.has(key)) ages.set(key, userMessages + 1);
    }
  }
  return ages;
}

/** Where the latest answer with message key `key` ends among timeline `entries`; null when it is not there. */
export function answerSeq(
  entries: readonly { item: { type: string; text?: string }; seqEnd: number }[],
  key: string,
): number | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const { item, seqEnd } = entries[i];
    if (item.type === "assistant_message" && item.text && messageKey(item.text) === key) return seqEnd;
  }
  return null;
}

/** Marks footnotes `labels` in `comments` as sent to the agent, right after its answer `sentAfter` when known. */
export function markSent(comments: string, labels: readonly string[], sentAfter?: string): string {
  for (const note of chatNotes(comments)) {
    if (!labels.includes(note.label)) continue;
    comments = setNoteMeta(comments, note.label, { ...note.meta, sent: true, sentAfter }) ?? comments;
  }
  return comments;
}

/**
 * Adds a footnote on `range` of a message and appends its definition with its anchor. Footnotes
 * it overlaps are kept. Returns the new comment text and the new label.
 */
export function annotateChat(
  comments: string,
  text: string,
  key: string,
  range: TextRange,
  heading: string,
  subject: string,
  answer: string,
  options: {
    comment?: boolean;
    excluded?: boolean;
    images?: string[];
    session?: string;
    agent?: string;
    /** Starts the footnote bookmarked. */
    bookmark?: { bookmark?: true; bookmarkedAt?: string };
  } = {},
): { comments: string; id: string } {
  const id = nextFootnoteLabel(comments);
  const existing = comments.replace(/\s+$/, "");
  const definition = buildFootnote(id, heading, subject, answer);
  const appended = existing === "" ? `${definition}\n` : `${existing}\n\n${definition}\n`;
  const meta = {
    anchor: anchorAt(key, text, range),
    ...(options.comment ? { comment: true } : {}),
    ...(options.comment && options.excluded ? { excluded: true } : {}),
    ...(options.comment && options.images?.length ? { images: options.images } : {}),
    ...(options.session ? { session: options.session } : {}),
    ...(options.agent ? { agent: options.agent } : {}),
    ...options.bookmark,
  };
  return { comments: setNoteMeta(appended, id, meta) ?? appended, id };
}

/** Whether completed assistant messages are drawn by the plugin so they can carry footnotes. */
export const chatSettings = defineSettings({
  id: "chat",
  scope: "host",
  version: 1,
  schema: z.object({
    annotate: z.boolean().default(false),
    /** Sends the reader's comments on the latest answer along with their next message. */
    includeComments: z.boolean().default(true),
  }),
});

/**
 * The Paseo agent behind a conversation id. A provider subagent's tab is named
 * `provider:<parent agent id>:<subagent id>` and Paseo knows only the parent as an agent, so its
 * workspace, folder, title and model are the parent's. Its footnotes stay under its own id.
 */
export function ownerAgentId(agentId: string): string {
  const parent = /^provider:([^:]+):[^:]+$/.exec(agentId)?.[1];
  return parent ? decodeURIComponent(parent) : agentId;
}

/** The footnote file name of a conversation; Windows forbids the `:` of a subagent's id. */
export function chatNotesFileName(agentId: string): string {
  if (!/^(?:[\w-]+|provider:[\w%.-]+:[\w%.-]+)$/.test(agentId)) throw new Error(`올바르지 않은 에이전트 ID입니다: ${agentId}`);
  return `${agentId.replaceAll(":", "~")}.comment.md`;
}

/** The conversation id a footnote file name stands for; null for other files. */
export function chatNotesAgentId(fileName: string): string | null {
  const name = /^([\w-]+|provider~[\w%.-]+~[\w%.-]+)\.comment\.md$/.exec(fileName)?.[1];
  return name ? name.replaceAll("~", ":") : null;
}
