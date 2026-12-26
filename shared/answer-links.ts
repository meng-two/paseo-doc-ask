import { directiveNumbers, type Footnote } from "./markdown";

/**
 * Links from the reader's instructions to the answers about them. The agent heads each part of an
 * answer that answers or reports on instruction N with `[지시 N]` (`DIRECTIVES_HEADER` asks for
 * it); an instruction keeps only the keys of the answers holding its marker, never their text.
 */

/** Hover, click and reveal tell a marker in an answer by this plus its instruction's number. */
export const ANSWER_MARK_BASE = 1_000_000;

export interface AnswerMarker {
  number: number;
  from: number;
  to: number;
}

const FENCE = /^\s*(```|~~~)/;
/** What may stand before a marker on its line: heading, quote, list, table and emphasis marks. */
const LINE_START = /^[\s>#*_+\-|]*(?:\d+[.)]\s+)?[\s*_]*/;
/** One marker; not a link's label or a reference. */
const MARKER = /^\[지시 (\d+)\](?![([:])/;
const HEADING = /^\s*(#{1,6})\s/;

/** Each line of `text` with its offset, and whether it is in or bounds a code fence. */
function linesOf(text: string): { line: string; from: number; code: boolean }[] {
  let from = 0;
  let inFence = false;
  return text.split("\n").map((line) => {
    const bound = FENCE.test(line);
    const entry = { line, from, code: inFence || bound };
    if (bound) inFence = !inFence;
    from += line.length + 1;
    return entry;
  });
}

function markersOnLine(line: string, from: number): AnswerMarker[] {
  const markers: AnswerMarker[] = [];
  let at = LINE_START.exec(line)?.[0].length ?? 0;
  for (let match = MARKER.exec(line.slice(at)); match; match = MARKER.exec(line.slice(at))) {
    markers.push({ number: Number(match[1]), from: from + at, to: from + at + match[0].length });
    at += match[0].length;
    // Several instructions answered together: `[지시 6] [지시 7]`.
    at += /^[\s,·*_]*/.exec(line.slice(at))?.[0].length ?? 0;
  }
  return markers;
}

/** The `[지시 N]` markers of an answer: those starting a line, outside code. */
export function answerMarkers(text: string): AnswerMarker[] {
  if (!text.includes("[지시 ")) return [];
  return linesOf(text).flatMap(({ line, from, code }) => (code ? [] : markersOnLine(line, from)));
}

/** The longest preview of an answer's part. */
const PREVIEW_CHARS = 1200;

/**
 * The part of an answer about instruction `number`: from its marker up to the next marker or
 * heading (a subheading stays in when the marker is in a heading). Null without the marker.
 */
export function answerSection(text: string, number: number): string | null {
  const lines = linesOf(text);
  const markers = lines.map(({ line, from, code }) => (code ? [] : markersOnLine(line, from)));
  const first = markers.findIndex((found) => found.some((marker) => marker.number === number));
  if (first === -1) return null;
  const level = HEADING.exec(lines[first].line)?.[1].length ?? 6;
  let end = first + 1;
  while (end < lines.length) {
    const heading = lines[end].code ? null : HEADING.exec(lines[end].line);
    if (markers[end].length > 0 || (heading && heading[1].length <= level)) break;
    end++;
  }
  const found = markers[first];
  const { line, from } = lines[first];
  let before = line.slice(0, found[0].from - from);
  let after = line.slice(found[found.length - 1].to - from);
  // A marker in bold of its own, `**[지시 6]**`, leaves with it.
  if (before.endsWith("**") && after.startsWith("**")) {
    before = before.slice(0, -2);
    after = after.slice(2);
  }
  const head = before + after.trimStart();
  const section = [head, ...lines.slice(first + 1, end).map((entry) => entry.line)].join("\n").trim();
  return section.length > PREVIEW_CHARS ? `${section.slice(0, PREVIEW_CHARS)}…` : section;
}

/** A completed answer: its message key, text, and how many turns ago it came. */
export interface AnsweredMessage {
  key: string;
  text: string;
  turnsAgo: number;
}

/**
 * The answers to link to instructions, by label, latest last: null when `answers` (oldest first)
 * hold no new one. Only an instruction already sent, on an answer of an earlier turn, takes a
 * marker, so an answer that merely shows a number links nothing. `ages` tells the turns of the
 * answers looked at; one without lies further back.
 */
export function newAnswerLinks(
  notes: readonly Footnote[],
  answers: readonly AnsweredMessage[],
  ages: ReadonlyMap<string, number>,
): Map<string, string[]> | null {
  const numbers = directiveNumbers(notes);
  const byNumber = new Map(notes.filter((note) => note.meta.sent && note.meta.anchor).map((note) => [numbers.get(note.label), note]));
  if (byNumber.size === 0) return null;
  const added = new Map<string, Set<string>>();
  for (const { key, text, turnsAgo } of answers) {
    for (const { number } of answerMarkers(text)) {
      const note = byNumber.get(number);
      const asked = note?.meta.anchor?.message;
      if (!note || !asked || note.meta.answers?.includes(key)) continue;
      if ((ages.get(asked) ?? Infinity) <= turnsAgo) continue;
      const keys = added.get(note.label) ?? new Set(note.meta.answers);
      added.set(note.label, keys.add(key));
    }
  }
  if (added.size === 0) return null;
  const order = new Map(answers.map(({ key }, index) => [key, index]));
  const place = (key: string) => order.get(key) ?? -1;
  return new Map([...added].map(([label, keys]) => [label, [...keys].sort((a, b) => place(a) - place(b))]));
}

/**
 * The last answer of the turn started by the message sent after the answer `sentAfter`, for an
 * instruction whose answer holds no marker. `timeline` is oldest first; null when there is none.
 */
export function answerOfTurn(
  timeline: readonly { type: string; text?: string }[],
  sentAfter: string,
  keyOf: (text: string) => string,
): string | null {
  let at = timeline.length - 1;
  while (at >= 0 && !(timeline[at].type === "assistant_message" && keyOf(timeline[at].text ?? "") === sentAfter)) at--;
  if (at < 0) return null;
  while (at < timeline.length && timeline[at].type !== "user_message") at++;
  let answer: string | null = null;
  for (at++; at < timeline.length && timeline[at].type !== "user_message"; at++) {
    const { type, text } = timeline[at];
    if (type === "assistant_message" && text) answer = keyOf(text);
  }
  return answer;
}
