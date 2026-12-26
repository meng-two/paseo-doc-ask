import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER_MARK_BASE, answerMarkers, answerOfTurn, answerSection, newAnswerLinks } from "../shared/answer-links.ts";
import { annotateChat, chatMarks, chatNotes, markSent, messageKey } from "../shared/chat.ts";
import { setNoteMeta } from "../shared/markdown.ts";

const numbers = (text) => answerMarkers(text).map((m) => m.number);

test("answerMarkers finds markers that start a line, outside code", () => {
  const text = "[지시 1] 답\n## [지시 2] 제목\n- **[지시 3]** 항목\n1. [지시 4] [지시 5] 함께\n| [지시 6] | 칸 |";
  assert.deepEqual(numbers(text), [1, 2, 3, 4, 5, 6]);
  for (const { from, to, number } of answerMarkers(text)) assert.equal(text.slice(from, to), `[지시 ${number}]`);
  assert.deepEqual(numbers("앞서 [지시 1]에서\n`[지시 2]` 형식\n```\n[지시 3]\n```\n[지시 4](url)\n[지시 5]: x"), []);
});

test("answerSection runs to the next marker or heading, without the marker", () => {
  const text = "머리\n\n[지시 1] 첫 답\n이어서\n\n**[지시 2]** 둘째\n\n## 다른 제목\n끝";
  assert.equal(answerSection(text, 1), "첫 답\n이어서");
  assert.equal(answerSection(text, 2), "둘째");
  assert.equal(answerSection(text, 3), null);
  // Subheadings and code stay in the part of a marked heading.
  assert.equal(answerSection("## [지시 1] 큰\n### 작은\n```\n# 주석\n```\n## 다음", 1), "## 큰\n### 작은\n```\n# 주석\n```");
  // Two instructions answered together share the part.
  assert.equal(answerSection("[지시 1] [지시 2] 함께", 2), "함께");
});

const asked = "가나다 라마바";
const setup = () => {
  const add = (c, from) =>
    annotateChat(c, asked, messageKey(asked), { from, to: from + 3 }, "지시", "x", "왜?", { comment: true }).comments;
  return add(add("", 0), 4);
};
const reply = "[지시 1] 이래서\n\n[지시 2] 저래서";
const answer = { key: messageKey(reply), text: reply, turnsAgo: 1 };
const ages = new Map([[messageKey(asked), 2], [answer.key, 1]]);

test("newAnswerLinks links only sent instructions on earlier answers, once", () => {
  const comments = markSent(setup(), ["1"], messageKey(asked));
  const links = newAnswerLinks(chatNotes(comments), [answer], ages);
  assert.deepEqual([...links], [["1", [answer.key]]]);
  const linked = setNoteMeta(comments, "1", { ...chatNotes(comments)[0].meta, answers: links.get("1") });
  assert.deepEqual(chatNotes(linked)[0].meta.answers, [answer.key]);
  assert.equal(chatNotes(linked)[0].meta.sentAfter, messageKey(asked));
  assert.equal(newAnswerLinks(chatNotes(linked), [answer], ages), null);
  // An answer of the instruction's own turn or before cannot be about it.
  assert.equal(newAnswerLinks(chatNotes(comments), [{ ...answer, turnsAgo: 2 }], ages), null);
  // A later answer comes last, and an older one found late does not displace it.
  const later = { key: "later", text: "[지시 1] 다시", turnsAgo: 1 };
  assert.deepEqual(
    newAnswerLinks(chatNotes(setNoteMeta(linked, "1", { ...chatNotes(linked)[0].meta, answers: ["later"] })), [{ ...answer, turnsAgo: 1.5 }, later], ages).get("1"),
    [answer.key, "later"],
  );
});

test("chatMarks marks the linked markers of an answer only", () => {
  let comments = markSent(setup(), ["1", "2"]);
  comments = setNoteMeta(comments, "2", { ...chatNotes(comments)[1].meta, answers: [answer.key] });
  const { body, marks } = chatMarks(reply, answer.key, chatNotes(comments));
  assert.deepEqual(marks.map(({ text, number, answer }) => [text, number, answer]), [["[지시 2]", ANSWER_MARK_BASE + 2, true]]);
  assert.equal(body, "[지시 1] 이래서\n\n\u2063[지시 2]\u2064 저래서");
});

test("answerOfTurn finds the last answer of the turn that followed", () => {
  const a = (text) => ({ type: "assistant_message", text });
  const user = { type: "user_message", text: "u" };
  const key = (text) => text;
  assert.equal(answerOfTurn([a("0"), user, a("1"), a("2"), user, a("3")], "0", key), "2");
  assert.equal(answerOfTurn([a("0"), user], "0", key), null);
  assert.equal(answerOfTurn([user, a("3")], "0", key), null);
});
