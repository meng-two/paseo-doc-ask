import assert from "node:assert/strict";
import { test } from "node:test";
import { mixNotes, separateNotes } from "../shared/notes-list.ts";

const note = (label, number, meta = {}) => ({ label, number, content: "", meta });
const labels = (notes) => notes.map((n) => n.label);

// As `chatNotes` gives them: explanations first, then instructions.
const chat = [
  note("1", 1),
  note("4", 2),
  note("2", 3, { comment: true, sent: true, number: 1 }),
  note("3", 4, { comment: true, number: 2 }),
  note("5", 5, { comment: true, excluded: true, number: 3 }),
  note("6", 6, { comment: true, number: 4 }),
  note("7", 7, { comment: true, sent: true, number: 5 }),
];

test("separateNotes keeps waiting, held-back and sent instructions in that order either way", () => {
  const up = separateNotes(chat, false);
  assert.deepEqual(labels(up.footnotes), ["1", "4"]);
  assert.deepEqual(labels(up.own), ["3", "6", "5", "2", "7"]);
  const down = separateNotes(chat, true);
  assert.deepEqual(labels(down.footnotes), ["4", "1"]);
  assert.deepEqual(labels(down.own), ["6", "3", "5", "7", "2"]);
});

test("separateNotes numbers a bookmarked subset in the same order", () => {
  assert.deepEqual(labels(separateNotes([chat[3], chat[5]], false).own), ["3", "6"]);
});

test("mixNotes orders a conversation by creation and a document by passage", () => {
  assert.deepEqual(labels(mixNotes(chat, true, false)), ["1", "2", "3", "4", "5", "6", "7"]);
  assert.deepEqual(labels(mixNotes(chat, true, true)), ["7", "6", "5", "4", "3", "2", "1"]);
  const doc = [note("3", 1), note("1", 2, { comment: true }), note("2", 3)];
  assert.deepEqual(labels(mixNotes(doc, false, false)), ["3", "1", "2"]);
  assert.deepEqual(labels(mixNotes(doc, false, true)), ["2", "1", "3"]);
});
