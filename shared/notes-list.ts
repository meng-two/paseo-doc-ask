import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { directiveNumbers, type Footnote, isWaiting } from "./markdown";

/** How the 주석 panel lists footnotes and instructions: one choice for the whole host. */
export const notesListSettings = defineSettings({
  id: "notes-list",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Lists footnotes and instructions together instead of in two sections. */
    mixed: z.boolean().default(false),
    descending: z.boolean().default(false),
  }),
});

/**
 * Footnotes and the reader's instructions in two lists. Instructions going out come first, by
 * number; held-back ones next; those already sent last. `descending` reverses the footnotes and
 * the instructions inside each of those groups, but not the groups.
 */
export function separateNotes(notes: readonly Footnote[], descending: boolean): { footnotes: Footnote[]; own: Footnote[] } {
  const numbers = directiveNumbers(notes);
  const group = (note: Footnote) => (isWaiting(note.meta) ? 0 : note.meta.sent ? 2 : 1);
  const number = (note: Footnote) => numbers.get(note.label) ?? 0;
  const directed = (list: Footnote[]) => (descending ? list.reverse() : list);
  const footnotes = directed(notes.filter((note) => !note.meta.comment));
  const own = directed(notes.filter((note) => note.meta.comment).sort((a, b) => number(a) - number(b))).sort(
    (a, b) => group(a) - group(b),
  );
  return { footnotes, own };
}

/**
 * Footnotes and instructions in one list: a conversation's in the order they were made (their
 * labels), a document's in the order their passages come in it (their numbers).
 */
export function mixNotes(notes: readonly Footnote[], chat: boolean, descending: boolean): Footnote[] {
  const place = (note: Footnote) => (chat ? Number(note.label) || 0 : note.number);
  const mixed = [...notes].sort((a, b) => place(a) - place(b));
  return descending ? mixed.reverse() : mixed;
}
