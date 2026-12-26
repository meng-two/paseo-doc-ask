import { z } from "zod";
import {
  PluginFileConflictError,
  PluginFileDeletedError,
  type PluginFilePanelProps,
  useFileText,
  useRpc,
  useSettings,
  useTabState,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { copyText, Loading, Markdown, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { type MutableRefObject, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { startBookmark } from "./bookmark-mode";
import { announceRequest } from "./pending-passages";
import { startRequest, useUnread } from "./request-status";
import { followUpDirectivesEnabled, onChatSettingsChange, setFollowUpDirectives } from "./chat-toggle";
import { type TextInput as NativeTextInput, Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import {
  type AskMode,
  commentsReadRpc,
  commentsWriteRpc,
  commitRpc,
  explainRpc,
  explainToEnd,
  explainWaitRpc,
  type SessionModelConfig,
  promptSettings,
} from "../shared/explain";
import {
  annotate,
  appendToFootnote,
  buildFootnote,
  nextFootnoteLabel,
  commentPathOf,
  definesFootnote,
  directiveNumbers,
  isWaiting,
  type Footnote,
  keptLength,
  locateRendered,
  locateSelection,
  type Mark,
  type NoteMeta,
  prepareFootnotes,
  removeFollowUp,
  removeFootnote,
  replaceFootnoteBody,
  setNoteMeta,
  toggledBookmark,
  markFollowUps,
  splitFollowUps,
  splitQuote,
  splitTitle,
  type TextRange,
} from "../shared/markdown";
import {
  decoratePreview,
  type DocViewerHandle,
  elementSize,
  type FootnoteHover,
  mountViewer,
  onEnterKey,
  type PreviewDecorations,
  type PreviewSearch,
  searchPreview,
  watchFindShortcut,
  watchFocusShortcut,
  watchShown,
} from "./web";
import { stepMatch } from "../shared/search";
import { onJumpRequest, takeJump } from "./jumps";
import { type SelectionDraft, SelectionComposer, useSelectionDraft } from "./selection-composer";
import { IconButton } from "./controls";
import { NoteTitle, TitledUnit } from "./note-title";
import { textareaKeys } from "./textarea-keys";
import { directoryOf } from "../shared/links";
import { RichMarkdown, useLocalImages } from "./rich-markdown";
import { followAnswer, newRequestId, openNotesPanel } from "./host";
import { SessionModelModal } from "./model-popover";
import { liveSessionOf, pickedModel, sendToSession, sessionPrompt, showAgentTab, startSession } from "./session";
import {
  type Message,
  type NoteSelection,
  type NotesActions,
  type NotesSnapshot,
  publishNotes,
  publishNotesIfIdle,
  refreshNotes,
  requestFollowUpFocus,
  withdrawNotes,
} from "./notes-store";
import { PathMenu } from "./path-menu";
import { useSystemLinkClicks, useLinkedMarkdown } from "./links";

export type Theme = PluginFilePanelProps["theme"];

/**
 * What the user selected, and how to find it again in the newest file text. A `note` selection
 * comes from a footnote shown in the message panel; its answer joins that footnote.
 */
type Anchor =
  | { view: "source"; text: string; range: TextRange }
  | { view: "preview"; text: string; hint: number }
  | { view: "note"; text: string; label: string; whole?: boolean };

/**
 * What the search bar asks the views to show. `nonce` changes on every request, so the view
 * scrolls back to the current match even when the query and index stay the same.
 */
interface SearchRequest {
  query: string;
  index: number;
  nonce: number;
}

interface AskRequest {
  anchor: Anchor;
  mode: AskMode;
  question?: string;
  /** Images pasted with the request, by stored id. */
  images?: string[];
}


/** What the selection box starts from to edit an instruction. */
type CommentDraft = Pick<SelectionDraft, "initial" | "editLabel" | "excluded" | "images">;

const MODE_LABEL: Record<AskMode, string> = { term: "설명", question: "질문", visual: "시각화", path: "절대경로" };
const TOOLTIP_WIDTH = 380;
const TOOLTIP_MAX_HEIGHT = 300;
/** How long leaving a footnote tooltip waits, in case the pointer only moved onto its button. */
const TOOLTIP_LEAVE_MS = 80;
/** How long the delete button in a tooltip waits for its second press. */
const DELETE_ARM_MS = 3000;

const viewSchema = z.object({ view: z.enum(["preview", "source"]) });
const defaultView = { view: "preview" } as const;

/**
 * The footnote each file tab last showed in the side panel, by `workspace` + path, so the panel
 * comes back to it when the tab is shown again or reopened. Kept for the browser session.
 */
const OPEN_NOTE_KEY = "paseo-doc-ask:open-note:";
const sessionStore = (globalThis as unknown as {
  sessionStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
}).sessionStorage;

function rememberedNote(key: string): Message | null {
  const label = sessionStore?.getItem(OPEN_NOTE_KEY + key);
  return label ? { kind: "note", title: "", status: "각주", answer: null, note: label } : null;
}

/** Web: Paseo's Markdown preview or a read-only source view, both answering selections. */
function DocAskViewer(props: PluginFilePanelProps) {
  const { file, theme, workspaceId, tab, layout } = props;
  const [view, setView] = useTabState(tab, viewSchema, defaultView);
  const [text, setText] = useState<string | null>(null);
  const latestText = useRef("");
  /** The newest request; it owns the side panel's message. */
  const latestRequest = useRef(0);
  /** The save in progress, which the next answer waits for. */
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const root = useRef<View>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const tabKey = `${workspaceId}\n${file.path}`;
  const [message, setMessage] = useState<Message | null>(() => rememberedNote(tabKey));
  // The footnote shown is remembered for this tab; a request in flight keeps the one it is on.
  useEffect(() => {
    if (message?.kind === "pending") return;
    if (message?.note) sessionStore?.setItem(OPEN_NOTE_KEY + tabKey, message.note);
    else sessionStore?.removeItem(OPEN_NOTE_KEY + tabKey);
  }, [message, tabKey]);
  // The side "주석" panel follows this viewer once it publishes; the latest state is kept here.
  const owner = useRef(Symbol("doc-ask-viewer")).current;
  const snapshotRef = useRef<NotesSnapshot | null>(null);
  /** Makes the side panel follow this document and opens it. */
  const showSidePanel = useCallback(() => {
    if (snapshotRef.current) publishNotes(snapshotRef.current);
    openNotesPanel(workspaceId);
  }, [workspaceId]);
  const [questionAnchor, setQuestionAnchor] = useState<Anchor | null>(null);
  const startExplain = useRpc(explainRpc);
  const waitExplain = useRpc(explainWaitRpc);
  const readComments = useRpc(commentsReadRpc);
  const writeComments = useRpc(commentsWriteRpc);
  const toast = useToast();
  // Footnote definitions live in the companion comment file; a file without one keeps them inline.
  const hasCommentFile = commentPathOf(file.path) !== null;
  const [comments, setComments] = useState("");
  const prepared = useMemo(() => (text === null ? null : prepareFootnotes(text, comments)), [text, comments]);
  const workspaceDirectory = useWorkspace(workspaceId, (workspace) => workspace?.directory ?? null);
  const linkedBody = useLinkedMarkdown(prepared?.body ?? null, file.path, workspaceDirectory);
  // A relative image path is read against the document's folder, then the workspace's.
  const imageBases = useMemo(() => [directoryOf(file.path), workspaceDirectory].filter((dir): dir is string => !!dir), [file.path, workspaceDirectory]);
  const previewBody = useLocalImages(linkedBody ?? prepared?.body ?? "", imageBases);

  const show = useCallback((next: string) => {
    latestText.current = next;
    setText(next);
  }, []);

  const loadComments = useCallback(async () => {
    if (!hasCommentFile) return "";
    const { text: loaded } = await readComments({ path: file.path });
    setComments(loaded);
    return loaded;
  }, [file, hasCommentFile, readComments]);

  const load = useCallback(async () => {
    try {
      const [doc] = await Promise.all([file.readText(), loadComments()]);
      show(doc);
      setLoadError(null);
    } catch (cause) {
      setLoadError(messageOf(cause));
    }
  }, [file, loadComments, show]);

  useEffect(() => {
    void load();
    return file.watch((event) => {
      if (event.type === "deleted") setLoadError("파일이 삭제되었습니다.");
      else void load();
    });
  }, [file, load]);

  /**
   * Writes an annotated document and its comment file. The definition goes in first, so a failed
   * document write leaves at most an unused note. Returns a failure message, or null when saved.
   */
  const saveAnnotated = useCallback(
    async (
      latest: string,
      latestComments: string,
      annotated: { doc: string; comments: string },
    ): Promise<string | null> => {
      const nextDoc = hasCommentFile
        ? annotated.doc
        : `${annotated.doc.replace(/\s+$/, "")}\n\n${annotated.comments}`;
      if (hasCommentFile) {
        try {
          const { status } = await writeComments({ path: file.path, text: annotated.comments, base: latestComments });
          if (status === "conflict") return "저장 실패: 그사이 주석 파일이 변경되었습니다.";
        } catch (cause) {
          return `저장 실패: 주석 파일을 쓰지 못했습니다. ${messageOf(cause)}`;
        }
      }
      try {
        await file.writeText(nextDoc);
      } catch (cause) {
        if (hasCommentFile) {
          // Take the definition back out; best effort, the note is harmless if it stays.
          void writeComments({ path: file.path, text: latestComments, base: annotated.comments })
            .then(() => loadComments())
            .catch(() => undefined);
        }
        return writeFailure(cause);
      }
      if (hasCommentFile) setComments(annotated.comments);
      show(nextDoc);
      return null;
    },
    [file, hasCommentFile, loadComments, show, writeComments],
  );

  /**
   * Rewrites the definitions of footnotes `labels` with `change`, each in whichever file defines
   * it. Returns a failure message, or null when saved.
   */
  const updateNotes = useCallback(
    async (
      labels: readonly string[],
      change: (text: string, label: string, meta: NoteMeta) => string | null,
    ): Promise<string | null> => {
      try {
        const [latest, latestComments] = await Promise.all([file.readText(), loadComments()]);
        let doc = latest;
        let notes = latestComments;
        for (const label of labels) {
          const inComments = hasCommentFile && definesFootnote(notes, label);
          const meta = notesRef.current.find((n) => n.label === label)?.meta ?? {};
          const next = change(inComments ? notes : doc, label, meta);
          if (next === null) return "이 각주를 찾지 못했습니다.";
          if (inComments) notes = next;
          else doc = next;
        }
        if (notes !== latestComments) {
          const { status } = await writeComments({ path: file.path, text: notes, base: latestComments });
          if (status === "conflict") return "저장 실패: 주석 파일이 그사이 변경되었습니다. 다시 시도해 주세요.";
          setComments(notes);
        }
        if (doc !== latest) {
          await file.writeText(doc);
          show(doc);
        }
        return null;
      } catch (cause) {
        return writeFailure(cause);
      }
    },
    [file, hasCommentFile, loadComments, show, writeComments],
  );

  const ask = useCallback(
    async ({ anchor, mode, question, images }: AskRequest) => {
      // Requests run together; the side panel shows the newest, older ones report by toast.
      const request = ++latestRequest.current;
      const label = MODE_LABEL[mode];
      const subject = mode === "question" && question ? question : anchor.text;
      const title = `${label}: ${subject}`;
      const note = anchor.view === "note" ? anchor.label : undefined;
      const report = (outcome: Message) => {
        if (latestRequest.current === request) setMessage(outcome);
        else if (outcome.kind === "failed") toast.error(`${shortTitle(title)} — ${outcome.status}`);
        else toast.show(`${shortTitle(title)} — ${outcome.status}`, { variant: "success" });
      };
      const requestId = newRequestId();
      setMessage({ kind: "pending", title, status: "AI에게 묻는 중…", answer: null, note, requestId });
      showSidePanel();
      // The answer shows while it is written, as long as this request owns the panel.
      let draftSoFar: string | null = null;
      let finished = false;
      // Clicking the passage while it is answered takes the panel back for this request.
      const takeBack = () => {
        if (finished) return;
        latestRequest.current = request;
        setMessage({ kind: "pending", title, status: "AI에게 묻는 중…", answer: draftSoFar, note, requestId });
        showSidePanel();
      };
      announceRequest(takeBack);
      // The side panel lists it with a spinner until answered, then marks the answer unread.
      const listed = startRequest(file.path, { title, ...(note ? { note } : {}), open: takeBack });
      const stopFollowing = followAnswer(requestId, (draft) => {
        draftSoFar = draft;
        if (latestRequest.current !== request) return;
        setMessage((current) =>
          current?.kind === "pending" && current.title === title ? { ...current, answer: draft } : current,
        );
      });
      // A question from the selection box never carries instructions. A follow-up on a footnote
      // carries that footnote's, while the follow-up switch is on. By their number.
      const numbers = directiveNumbers(notesRef.current);
      const carries = anchor.view === "note" && followUpDirectivesEnabled();
      const outgoing = notesRef.current
        .filter((n) => carries && isWaiting(n.meta) && n.meta.footnote?.label === note)
        .sort((a, b) => (numbers.get(a.label) ?? 0) - (numbers.get(b.label) ?? 0));
      const readerNotes = outgoing.map((n) => ({
        number: numbers.get(n.label) ?? 0,
        quote: n.passage ?? splitTitle(splitFollowUps(n.content)[0] ?? "")?.subject ?? "",
        comment: commentBody(n),
        ...(n.meta.images?.length ? { images: n.meta.images } : {}),
      }));
      let answer: string;
      let agentId: string | undefined;
      try {
        ({ answer, agentId } = await explainToEnd(startExplain, waitExplain, {
          workspaceId,
          path: file.path,
          document: latestText.current,
          selection: anchor.text,
          mode,
          question,
          context: note === undefined ? undefined : notesRef.current.find((n) => n.label === note)?.content,
          passage: note === undefined ? undefined : notesRef.current.find((n) => n.label === note)?.passage,
          requestId,
          ...(readerNotes.length ? { readerNotes } : {}),
          ...(images?.length ? { images } : {}),
        }));
      } catch (cause) {
        listed();
        report({ kind: "failed", title, status: `요청 실패: ${messageOf(cause)}`, answer: null, note });
        return;
      } finally {
        finished = true;
        stopFollowing();
      }

      const sessionField = agentId ? { agentId } : {};
      const failed = (status: string): Message => ({ kind: "failed", title, status, answer, note, ...sessionField });
      const save = async (): Promise<Message> => {
        let latest: string;
        let latestComments: string;
        try {
          // Merge into the newest versions so edits made while waiting are kept.
          [latest, latestComments] = await Promise.all([file.readText(), loadComments()]);
        } catch (cause) {
          return failed(`저장 실패: 파일을 읽지 못했습니다. ${messageOf(cause)}`);
        }

        if (anchor.view === "note") {
          // A follow-up joins the footnote it was asked from, in whichever file defines it.
          const inComments = hasCommentFile && definesFootnote(latestComments, anchor.label);
          // A follow-up asked about a passage of the footnote names that passage under its heading.
          const quote = anchor.whole ? undefined : anchor.text;
          const appended = appendToFootnote(inComments ? latestComments : latest, anchor.label, label, subject, answer, quote);
          if (appended === null) return failed("저장 실패: 이 각주를 찾지 못했습니다.");
          const existingMeta =
            prepareFootnotes("", inComments ? latestComments : latest).notes.find((n) => n.label === anchor.label)?.meta ?? {};
          const next = agentId
            ? (setNoteMeta(appended, anchor.label, { ...existingMeta, session: agentId }) ?? appended)
            : appended;
          try {
            if (inComments) {
              const { status } = await writeComments({ path: file.path, text: next, base: latestComments });
              if (status === "conflict") return failed("저장 실패: 답을 기다리는 동안 주석 파일이 변경되었습니다.");
              setComments(next);
            } else {
              await file.writeText(next);
              show(next);
            }
          } catch (cause) {
            return failed(writeFailure(cause));
          }
          return { kind: "saved", title, status: "각주에 추가했습니다.", answer, note, ...sessionField };
        }

        const at =
          anchor.view === "source"
            ? locateSelection(latest, anchor.range, anchor.text)
            : locateRendered(latest, anchor.text, anchor.hint);
        if (!at) return failed("저장 실패: 선택한 부분을 원문에서 찾지 못했습니다.");
        const annotated = annotate(latest, latestComments, at, label, subject, answer, {
          ...(agentId ? { session: agentId } : {}),
          bookmark: startBookmark(file.path),
        });
        const failure = await saveAnnotated(latest, latestComments, annotated);
        if (failure) return failed(failure);
        return { kind: "saved", title, status: "문서에 반영했습니다.", answer, note: annotated.id, ...sessionField };
      };
      // Once the answer is kept, the instructions that went with it count as sent.
      const saveAndMark = async (): Promise<Message> => {
        const outcome = await save();
        if (outcome.kind !== "saved" || outgoing.length === 0) return outcome;
        const failure = await updateNotes(
          outgoing.map((n) => n.label),
          (text, id, meta) => setNoteMeta(text, id, { ...meta, sent: true }),
        );
        if (failure) toast.error(`보낸 지시를 표시하지 못했습니다. ${failure}`);
        return outcome;
      };
      // Answers are saved one at a time, so two arriving together do not overwrite each other.
      const saved = saving.current.then(saveAndMark);
      saving.current = saved.catch(() => undefined);
      try {
        const outcome = await saved;
        listed(outcome.kind === "saved" ? outcome.note : undefined);
        report(outcome);
      } catch (cause) {
        listed();
        report(failed(`저장 실패: ${messageOf(cause)}`));
      }
    },
    [startExplain, waitExplain, file, hasCommentFile, loadComments, saveAnnotated, show, showSidePanel, toast, updateNotes, workspaceId, writeComments],
  );

  /**
   * Saves the reader's instruction (지시) on a selection as a footnote. Nothing goes to the AI
   * now: unless `excluded`, it goes out with the next question on this document. Existing
   * footnotes are kept. Resolves true when saved; failures show as toasts.
   */
  const addComment = useCallback(
    async (anchor: Anchor, comment: string, excluded: boolean, images: string[] = []): Promise<boolean> => {
      try {
        const [latest, latestComments] = await Promise.all([file.readText(), loadComments()]);
        const at =
          anchor.view === "source"
            ? locateSelection(latest, anchor.range, anchor.text)
            : anchor.view === "preview"
              ? locateRendered(latest, anchor.text, anchor.hint)
              : null;
        if (!at) {
          toast.error("선택한 부분을 원문에서 찾지 못했습니다.");
          return false;
        }
        const annotated = annotate(latest, latestComments, at, "지시", anchor.text, comment, { comment: true, excluded, images, bookmark: startBookmark(file.path) });
        const failure = await saveAnnotated(latest, latestComments, annotated);
        if (failure) {
          toast.error(failure);
          return false;
        }
        toast.show("지시를 달았습니다.", { variant: "success" });
        return true;
      } catch (cause) {
        toast.error(`저장 실패: ${messageOf(cause)}`);
        return false;
      }
    },
    [file, loadComments, saveAnnotated, toast],
  );

  /**
   * Hands a selection and what the reader typed to a session agent, and marks the passage with a
   * 세션 item that opens it. With `model`, a new agent in this workspace runs with it; without, the
   * document's current session (its latest 세션 item's agent) gets it, and nothing happens when
   * that agent is gone. Resolves true once handed over; failures show as toasts.
   */
  const addSession = useCallback(
    async (anchor: Anchor, text: string, model?: SessionModelConfig, instructions = ""): Promise<boolean> => {
      const prompt = sessionPrompt(`문서 \`${file.path}\``, anchor.text, text, instructions);
      let agentId: string;
      try {
        if (model) agentId = await startSession(workspaceId, pickedModel(model), prompt);
        else {
          const current = await liveSessionOf(notesRef.current);
          if (!current) return false;
          await sendToSession(workspaceId, current, prompt);
          agentId = current;
        }
      } catch (cause) {
        toast.error(`${model ? "세션을 시작하지" : "세션에 보내지"} 못했습니다: ${messageOf(cause)}`);
        return false;
      }
      const done = model ? "새 세션을 시작했습니다." : "세션에 보냈습니다.";
      try {
        const [latest, latestComments] = await Promise.all([file.readText(), loadComments()]);
        const at =
          anchor.view === "source"
            ? locateSelection(latest, anchor.range, anchor.text)
            : anchor.view === "preview"
              ? locateRendered(latest, anchor.text, anchor.hint)
              : null;
        const failure = at
          ? await saveAnnotated(latest, latestComments, annotate(latest, latestComments, at, "세션", anchor.text, text, { agent: agentId }))
          : "선택한 부분을 원문에서 찾지 못했습니다.";
        if (failure) toast.error(`${done} 다만 항목을 남기지 못했습니다. ${failure}`);
        else toast.show(done, { variant: "success" });
      } catch (cause) {
        toast.error(`${done} 다만 항목을 남기지 못했습니다: ${messageOf(cause)}`);
      }
      return true;
    },
    [file, loadComments, saveAnnotated, toast, workspaceId],
  );

  /** Opens the agent of 세션 item `number`; false when it is not one. */
  const openSessionOf = useCallback(
    (number: number): boolean => {
      const agentId = notesRef.current.find((n) => n.number === number)?.meta.agent;
      if (!agentId) return false;
      showAgentTab(workspaceId, agentId);
      return true;
    },
    [workspaceId],
  );

  // The notes as currently shown, for requests that need a footnote's latest content.
  const notesRef = useRef<Footnote[]>([]);
  notesRef.current = prepared?.notes ?? [];

  /** Shows footnote `number` in the side panel, as right after an answer. */
  const openNote = useCallback((number: number) => {
    const note = notesRef.current.find((n) => n.number === number);
    if (!note) return;
    const status = note.meta.comment ? "지시" : `각주 ${number}`;
    // The reader moved to another footnote: requests in flight no longer take the panel back,
    // they report by toast. A follow-up on this same footnote keeps it.
    setMessage((current) => {
      if (!(current?.kind === "pending" && current.note === note.label)) latestRequest.current++;
      return { kind: "note", title: "", status, answer: null, note: note.label };
    });
    showSidePanel();
    requestFollowUpFocus();
  }, [showSidePanel]);

  /** Rewrites footnote `label`'s bookmark and memo in whichever file defines it. */
  const updateMeta = useCallback(
    async (label: string, change: (meta: NoteMeta) => NoteMeta) => {
      const failure = await updateNotes([label], (text, id, meta) => setNoteMeta(text, id, change(meta)));
      if (failure) toast.error(failure);
      return failure === null;
    },
    [toast, updateNotes],
  );

  /**
   * Rewrites the reader's instruction `label`. An edited instruction counts as unsent again, so
   * the new wording goes out with the next question.
   */
  const editComment = useCallback(
    async (label: string, comment: string, excluded: boolean, images: string[]) => {
      const failure = await updateNotes([label], (text, id, meta) => {
        const edited = replaceFootnoteBody(text, id, comment);
        return edited === null ? null : setNoteMeta(edited, id, { ...meta, sent: false, excluded, images });
      });
      if (failure) toast.error(failure);
      else toast.show("지시를 고쳤습니다.", { variant: "success" });
      return failure === null;
    },
    [toast, updateNotes],
  );
  /**
   * The reader's instruction on a passage of footnote `selection.label`, shown in the side panel.
   * It is defined beside the other notes but marks nothing in the document; it goes out with a
   * follow-up on that footnote. Returns an error message, or null when saved.
   */
  const addNoteComment = useCallback(
    async (selection: NoteSelection, comment: string, { excluded, images }: { excluded: boolean; images: string[] }) => {
      try {
        const [latest, latestComments] = await Promise.all([file.readText(), loadComments()]);
        const parent = notesRef.current.find((n) => n.label === selection.label);
        if (!parent) return "이 각주를 찾지 못했습니다.";
        const title = (parent.content.split("\n")[0] ?? "").replace(/\*\*/g, "").trim() || `각주 ${parent.number}`;
        const id = nextFootnoteLabel(`${latest}\n${latestComments}`);
        const plain = buildFootnote(id, "지시", selection.text, comment);
        const base = hasCommentFile ? latestComments.replace(/\s+$/, "") : "";
        const appended = base === "" ? `${plain}\n` : `${base}\n\n${plain}\n`;
        // Set among the others, so the instruction is numbered after them.
        const comments =
          setNoteMeta(appended, id, {
            comment: true,
            footnote: { label: selection.label, title, quote: selection.text },
            ...startBookmark(file.path),
            ...(excluded ? { excluded: true } : {}),
            ...(images.length ? { images } : {}),
          }) ?? appended;
        return await saveAnnotated(latest, latestComments, { doc: latest, comments });
      } catch (cause) {
        return `저장 실패: ${messageOf(cause)}`;
      }
    },
    [file, hasCommentFile, loadComments, saveAnnotated],
  );
  const editNoteComment = useCallback(
    (label: string, comment: string, { excluded, images }: { excluded: boolean; images: string[] }) =>
      updateNotes([label], (text, id, meta) => {
        const edited = replaceFootnoteBody(text, id, comment);
        return edited === null ? null : setNoteMeta(edited, id, { ...meta, sent: false, excluded, images });
      }),
    [updateNotes],
  );
  const removeNoteComment = useCallback(
    async (label: string) => {
      try {
        const latestComments = await loadComments();
        const latest = await file.readText();
        const removed = removeFootnote(latest, hasCommentFile ? latestComments : "", label);
        if (!removed.found) return false;
        if (removed.doc !== latest) {
          await file.writeText(removed.doc);
          show(removed.doc);
        }
        if (hasCommentFile && removed.comments !== latestComments) {
          const { status } = await writeComments({ path: file.path, text: removed.comments, base: latestComments });
          if (status === "conflict") return false;
          setComments(removed.comments);
        }
        return true;
      } catch {
        return false;
      }
    },
    [file, hasCommentFile, loadComments, show, writeComments],
  );
  const [memoLabel, setMemoLabel] = useState<string | null>(null);
  const [deleteLabel, setDeleteLabel] = useState<string | null>(null);

  /**
   * Removes footnote `label`: highlights and references from the document, then the definition.
   * The document goes first, so a failed second write leaves only an unused definition.
   */
  const deleteNote = useCallback(
    async (label: string) => {
      try {
        const [latest, latestComments] = await Promise.all([file.readText(), loadComments()]);
        const removed = removeFootnote(latest, hasCommentFile ? latestComments : "", label);
        if (!removed.found) {
          toast.error("이 각주를 찾지 못했습니다.");
          return false;
        }
        if (removed.doc !== latest) {
          await file.writeText(removed.doc);
          show(removed.doc);
        }
        if (hasCommentFile && removed.comments !== latestComments) {
          const { status } = await writeComments({ path: file.path, text: removed.comments, base: latestComments });
          if (status === "conflict") {
            toast.error("본문에서는 지웠지만 주석 파일이 그사이 변경되어 정의는 남았습니다.");
            return false;
          }
          setComments(removed.comments);
        }
        setMessage((current) => (current?.note === label ? null : current));
        toast.show("각주를 삭제했습니다.", { variant: "success" });
        return true;
      } catch (cause) {
        toast.error(writeFailure(cause).replace("저장 실패", "삭제 실패"));
        return false;
      }
    },
    [file, hasCommentFile, loadComments, show, toast, writeComments],
  );

  // Jumps: show the preview, scroll footnote `label` into view, and open it in the panel. The
  // preview hands over its reveal function once mounted.
  const revealRef = useRef<((number: number) => Promise<boolean>) | null>(null);
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  const revealTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const jumpTo = useCallback(
    (label: string) => {
      setView({ view: "preview" });
      setJumpTarget(label);
    },
    [setView],
  );
  useEffect(() => {
    if (jumpTarget === null || !prepared || view.view !== "preview" || !revealRef.current) return;
    setJumpTarget(null);
    const note = prepared.notes.find((n) => n.label === jumpTarget);
    if (!note) {
      toast.error("이 문서에서 해당 각주를 찾지 못했습니다.");
      return;
    }
    // Open the panel first: it shrinks the preview, which would cut a scroll already under way.
    openNote(note.number);
    const reveal = revealRef.current;
    if (revealTimer.current) clearTimeout(revealTimer.current);
    revealTimer.current = setTimeout(() => void reveal(note.number), 150);
  }, [jumpTarget, openNote, prepared, toast, view.view]);
  useEffect(
    () => () => {
      if (revealTimer.current) clearTimeout(revealTimer.current);
    },
    [],
  );
  // A bookmark in another panel may have opened this file to show one of its footnotes.
  useEffect(() => {
    const pending = takeJump(file.path);
    if (pending) jumpTo(pending);
    return onJumpRequest(file.path, () => {
      // Let Paseo switch to this tab first.
      setTimeout(() => {
        const label = takeJump(file.path);
        if (label) jumpTo(label);
      }, 300);
    });
  }, [file, jumpTo]);

  /** What the selection box starts from to edit instruction `number`; null for other footnotes. */
  const commentDraft = useCallback((number: number): CommentDraft | null => {
    const note = notesRef.current.find((n) => n.number === number);
    if (!note?.meta.comment) return null;
    return { initial: commentBody(note), editLabel: note.label, excluded: note.meta.excluded ?? false, images: note.meta.images };
  }, []);
  /** Opens instruction `number` for editing in the preview; false when it cannot. */
  const editRef = useRef<((number: number) => boolean) | null>(null);

  /** 설명 or 질문 on a selection; `text` typed in the selection box is the request or question. */
  const onAction = useCallback(
    (anchor: Anchor, mode: AskMode, text?: string, images?: string[]) => {
      if (mode === "question" && !text) setQuestionAnchor(anchor);
      else return ask({ anchor, mode, question: text, images });
    },
    [ask],
  );

  // Footnote tooltip. It lives at the panel root so it draws above the message panel; it stays
  // open briefly after the pointer leaves the reference so the pointer can move onto it.
  const [hover, setHover] = useState<FootnoteHover | null>(null);
  const overTip = useRef(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onHover = useCallback((next: FootnoteHover | null, immediate?: boolean) => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (next) setHover(next);
    else if (immediate) setHover(null);
    else {
      hideTimer.current = setTimeout(() => {
        if (!overTip.current) setHover(null);
      }, 200);
    }
  }, []);
  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );
  const hoveredNote = hover ? prepared?.notes.find((note) => note.number === hover.number) : undefined;

  const commit = useRpc(commitRpc);
  const [committing, setCommitting] = useState(false);
  const commitFootnotes = useCallback(async () => {
    const title = `각주 커밋: ${file.name}`;
    setCommitting(true);
    setMessage({ kind: "pending", title, status: "해설 세션이 각주 변경만 골라 커밋하는 중…", answer: null });
    try {
      // Queued behind any question in flight on the same explainer session.
      const { committed, summary } = await commit({ workspaceId, path: file.path });
      setMessage({
        kind: committed ? "saved" : "failed",
        title,
        status: committed ? "각주 변경을 커밋했습니다." : "커밋하지 않았습니다.",
        answer: summary,
      });
    } catch (cause) {
      setMessage({ kind: "failed", title, status: `커밋 요청 실패: ${messageOf(cause)}`, answer: null });
    } finally {
      setCommitting(false);
    }
  }, [commit, file, workspaceId]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState<SearchRequest>({ query: "", index: 0, nonce: 0 });
  const [searchCount, setSearchCount] = useState(0);
  const searchInput = useRef<NativeTextInput>(null);
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setTimeout(() => searchInput.current?.focus(), 0);
  }, []);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearch((current) => ({ query: "", index: 0, nonce: current.nonce + 1 }));
    setSearchCount(0);
  }, []);
  const setSearchQuery = useCallback(
    (query: string) => setSearch((current) => ({ query, index: 0, nonce: current.nonce + 1 })),
    [],
  );
  const stepSearch = useCallback(
    (step: number) =>
      setSearch((current) => ({
        ...current,
        index: stepMatch(current.index, searchCount, step),
        nonce: current.nonce + 1,
      })),
    [searchCount],
  );
  useEffect(() => watchFindShortcut(root.current, openSearch), [openSearch]);

  // What the side panel shows and does for this document. Actions stay stable and call the latest.
  const actionsRef = useRef<NotesActions | null>(null);
  actionsRef.current = {
    ask: (selection, mode, question, images) =>
      onAction({ view: "note", text: selection.text, label: selection.label, whole: selection.whole }, mode, question, images),
    toggleBookmark: (label) => void updateMeta(label, toggledBookmark),
    toggleExcluded: (label) => void updateMeta(label, (meta) => ({ ...meta, excluded: !meta.excluded })),
    toggleSent: (label) => void updateMeta(label, (meta) => ({ ...meta, sent: !meta.sent })),
    addComment: addNoteComment,
    editComment: editNoteComment,
    commentText: (label) => {
      const target = notesRef.current.find((n) => n.label === label);
      return target ? commentBody(target) : "";
    },
    removeComment: removeNoteComment,
    removeFollowUp: async (label, index) => {
      const failure = await updateNotes([label], (text, id) => removeFollowUp(text, id, index));
      if (failure) toast.error(failure);
      return failure === null;
    },
    editMemo: setMemoLabel,
    deleteNote: setDeleteLabel,
    openNote: jumpTo,
    closeMessage: () => {
      // Closed by the reader: an answer arriving later does not reopen it.
      latestRequest.current++;
      setMessage(null);
    },
  };
  const actions = useMemo<NotesActions>(
    () => ({
      ask: (selection, mode, question, images) => actionsRef.current?.ask(selection, mode, question, images) ?? undefined,
      toggleBookmark: (label) => actionsRef.current?.toggleBookmark(label),
      toggleExcluded: (label) => actionsRef.current?.toggleExcluded?.(label),
      toggleSent: (label) => actionsRef.current?.toggleSent?.(label),
      addComment: (selection, comment, options) =>
        actionsRef.current?.addComment?.(selection, comment, options) ?? Promise.resolve("연결되지 않았습니다."),
      editComment: (label, comment, options) =>
        actionsRef.current?.editComment?.(label, comment, options) ?? Promise.resolve("연결되지 않았습니다."),
      commentText: (label) => actionsRef.current?.commentText?.(label) ?? "",
      removeComment: (label) => actionsRef.current?.removeComment?.(label) ?? Promise.resolve(false),
      removeFollowUp: (label, index) => actionsRef.current?.removeFollowUp?.(label, index) ?? Promise.resolve(false),
      editMemo: (label) => actionsRef.current?.editMemo(label),
      deleteNote: (label) => actionsRef.current?.deleteNote(label),
      openNote: (label) => actionsRef.current?.openNote(label),
      closeMessage: () => actionsRef.current?.closeMessage(),
    }),
    [],
  );
  const unreadLabels = useUnread(file.path);
  const unreadNumbers = useMemo(
    () => (prepared?.notes ?? []).filter((n) => unreadLabels.has(n.label)).map((n) => n.number),
    [prepared, unreadLabels],
  );
  snapshotRef.current = {
    owner,
    workspaceId,
    path: file.path,
    name: file.name,
    notes: prepared?.notes ?? [],
    message,
    actions,
    commit: { run: () => void commitFootnotes(), busy: committing },
  };
  useEffect(() => {
    if (snapshotRef.current) refreshNotes(snapshotRef.current);
  }, [prepared, message, file, committing]);
  useEffect(() => {
    // A panel with nothing to show follows the document that opened first.
    if (snapshotRef.current) publishNotesIfIdle(snapshotRef.current);
    return () => withdrawNotes(owner);
  }, [owner]);
  // Opening this document's tab makes the side panel follow it.
  useEffect(
    () =>
      watchShown(root.current, (shown) => {
        if (shown && snapshotRef.current) publishNotes(snapshotRef.current);
      }),
    [],
  );

  const styles = useMemo(
    () => ({
      panel: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
      toolbar: { flexDirection: "row" as const, gap: 16, paddingHorizontal: 16, paddingVertical: 10 },
      tab: { color: theme.colors.foregroundMuted },
      tabActive: { color: theme.colors.foreground, fontWeight: "600" as const },
      error: { color: theme.colors.statusDanger, paddingHorizontal: 16, paddingVertical: 8 },
    }),
    [theme],
  );

  return (
    <View ref={root} style={styles.panel}>
      <View style={styles.toolbar}>
        {(["preview", "source"] as const).map((id) => (
          <Pressable
            key={id}
            accessibilityRole="button"
            accessibilityState={{ selected: view.view === id }}
            onPress={() => setView({ view: id })}
          >
            <Text style={view.view === id ? styles.tabActive : styles.tab}>
              {id === "preview" ? "Preview" : "Source"}
            </Text>
          </Pressable>
        ))}
      </View>
      {searchOpen ? (
        <SearchBar
          theme={theme}
          inputRef={searchInput}
          search={search}
          count={searchCount}
          onQuery={setSearchQuery}
          onStep={stepSearch}
          onClose={closeSearch}
        />
      ) : null}
      {loadError ? <Text style={styles.error}>{loadError}</Text> : null}
      {text === null || prepared === null ? (
        loadError ? null : <Loading />
      ) : view.view === "preview" ? (
        <PreviewView
          documentPath={file.path}
          linkBases={imageBases}
          body={previewBody}
          marks={prepared.marks}
          unread={unreadNumbers}
          theme={theme}
          compact={layout.compact}
          overlay={root}
          onHover={onHover}
          onOpenNote={openNote}
          revealRef={revealRef}
          onAction={onAction}
          onComment={addComment}
          onEditComment={editComment}
          workspaceId={workspaceId}
          onSession={addSession}
          openSessionOf={openSessionOf}
          commentDraft={commentDraft}
          editRef={editRef}
          search={search}
          onSearchCount={setSearchCount}
        />
      ) : (
        <SourceView text={text} theme={theme} onAction={onAction} search={search} onSearchCount={setSearchCount} />
      )}
      {hover && hoveredNote ? (
        <FootnoteTooltip
          hover={hover}
          note={hoveredNote}
          theme={theme}
          nextLabel="다음 질문"
          onOpen={() => {
            // The body opens the box on the passage (an instruction's for editing); the title
            // line opens the footnote in the side panel.
            if (!editRef.current?.(hover.number)) openNote(hover.number);
            overTip.current = false;
            setHover(null);
          }}
          onHoverChange={(over) => {
            overTip.current = over;
            if (!over) setHover(null);
          }}
          onToggleExcluded={(label) => void updateMeta(label, (meta) => ({ ...meta, excluded: !meta.excluded }))}
          onOpenInPanel={() => {
            openNote(hover.number);
            overTip.current = false;
            setHover(null);
          }}
          onDelete={(label) => {
            overTip.current = false;
            setHover(null);
            void deleteNote(label);
          }}
        />
      ) : null}
      <QuestionModal
        selected={questionAnchor?.text ?? null}
        theme={theme}
        onClose={() => setQuestionAnchor(null)}
        onSubmit={(question) => {
          if (questionAnchor) void ask({ anchor: questionAnchor, mode: "question", question });
          setQuestionAnchor(null);
        }}
      />
      <DeleteNoteModal
        note={deleteLabel === null ? null : (prepared?.notes.find((n) => n.label === deleteLabel) ?? null)}
        theme={theme}
        onClose={() => setDeleteLabel(null)}
        onConfirm={async () => {
          if (deleteLabel !== null && (await deleteNote(deleteLabel))) setDeleteLabel(null);
        }}
      />
      <MemoModal
        memo={memoLabel === null ? null : (prepared?.notes.find((n) => n.label === memoLabel)?.meta.memo ?? "")}
        theme={theme}
        onClose={() => setMemoLabel(null)}
        onSave={async (memo) => {
          if (memoLabel !== null && (await updateMeta(memoLabel, (meta) => ({ ...meta, memo })))) setMemoLabel(null);
        }}
      />
    </View>
  );
}

/** Paseo's built-in Markdown preview layout: a gutter around a centered reading column. */
const CONTENT_MAX_WIDTH = 820;

function readingLayout(compact: boolean) {
  return {
    gutter: { width: "100%" as const, paddingHorizontal: compact ? 12 : 16, paddingVertical: 16 },
    frame: {
      width: "100%" as const,
      maxWidth: CONTENT_MAX_WIDTH,
      alignSelf: "center" as const,
      paddingHorizontal: 8,
    },
  };
}

interface PreviewProps {
  /** The document, for keeping its 임시 각주. */
  documentPath: string;
  /** Folders a relative link is tried against: the document's, then the workspace's. */
  linkBases: string[];
  body: string;
  marks: Mark[];
  /** Footnotes whose answers are not read yet: a green dot ends their passage. */
  unread: number[];
  theme: Theme;
  compact: boolean;
  overlay: RefObject<View | null>;
  onHover: (hover: FootnoteHover | null) => void;
  onOpenNote: (number: number) => void;
  /** Receives the preview's reveal function while it is mounted. */
  revealRef: MutableRefObject<((number: number) => Promise<boolean>) | null>;
  onAction: (anchor: Anchor, mode: AskMode, text?: string, images?: string[]) => Promise<void> | void;
  onComment: (anchor: Anchor, comment: string, excluded: boolean, images: string[]) => Promise<boolean>;
  onEditComment: (label: string, comment: string, excluded: boolean, images: string[]) => Promise<boolean>;
  /** The workspace a new session starts in. */
  workspaceId: string;
  /**
   * Hands a selection to a session: a new one with `model`, else the document's current one;
   * resolves true once handed over, false when there is no current session to reuse.
   */
  onSession: (anchor: Anchor, text: string, model?: SessionModelConfig, instructions?: string) => Promise<boolean>;
  /** Opens the agent of 세션 item `number`; false when it is not one. */
  openSessionOf: (number: number) => boolean;
  /** What editing footnote `number` starts from; null when it is not an instruction. */
  commentDraft: (number: number) => CommentDraft | null;
  /** Receives the preview's function that opens an instruction for editing. */
  editRef: MutableRefObject<((number: number) => boolean) | null>;
  search: SearchRequest;
  onSearchCount: (count: number) => void;
}

/**
 * Paseo's own Markdown rendering. Highlights and superscript references show their footnote on
 * hover, the notes are listed at the end, and a finished selection opens the selection box
 * (comment, 설명, 질문).
 */
function PreviewView({
  documentPath,
  linkBases,
  body,
  marks,
  unread,
  theme,
  compact,
  overlay,
  onHover,
  onOpenNote,
  revealRef,
  onAction,
  onComment,
  onEditComment,
  workspaceId,
  onSession,
  openSessionOf,
  commentDraft,
  editRef,
  search,
  onSearchCount,
}: PreviewProps) {
  const content = useRef<View>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const tempTarget = useMemo(() => ({ file: `doc:${documentPath}`, scope: "" }), [documentPath]);
  const { draft, close, focused, typed, attached, strike, open } = useSelectionDraft(content, tempTarget);
  useSystemLinkClicks(content, body, linkBases, linkBases.at(-1) ?? "");
  const decorations = useRef<ReturnType<typeof decoratePreview> | null>(null);
  const onHoverRef = useRef(onHover);
  onHoverRef.current = onHover;
  const onOpenRef = useRef(onOpenNote);
  onOpenRef.current = onOpenNote;
  const openSessionRef = useRef(openSessionOf);
  openSessionRef.current = openSessionOf;
  // A document tab has no model to copy: a new session asks for one, keeping the box's selection
  // and text to start from, or to reopen the box with when the reader cancels.
  const [sessionDraft, setSessionDraft] = useState<{ draft: SelectionDraft; anchor: Anchor; text: string; fresh: boolean } | null>(null);
  // Clicking an instruction opens it for editing where it is, as on an agent answer.
  const editNumber = useRef<(number: number, point?: { x: number; y: number }) => boolean>(() => false);
  editNumber.current = (number, point) => {
    const start = commentDraft(number);
    const selection = start ? decorations.current?.selectionOf(number, point) : null;
    if (!start || !selection) return false;
    open({ ...selection, ...start });
    return true;
  };

  useEffect(() => {
    decorations.current = decoratePreview(
      content.current,
      overlay.current,
      (hover) => onHoverRef.current(hover),
      (number, point) => {
        if (openSessionRef.current(number)) return;
        if (!editNumber.current(number, point)) onOpenRef.current(number);
      },
    );
    revealRef.current = (number) => decorations.current?.reveal(number) ?? Promise.resolve(false);
    // From a tooltip: an instruction opens for editing; another footnote opens a fresh box on
    // its passage.
    editRef.current = (number) => {
      if (editNumber.current(number)) return true;
      const selection = decorations.current?.selectionOf(number);
      if (!selection) return false;
      open(selection);
      return true;
    };
    return () => {
      revealRef.current = null;
      editRef.current = null;
      decorations.current?.dispose();
      decorations.current = null;
      onHoverRef.current(null);
    };
  }, [overlay, revealRef, editRef, open]);
  useEffect(() => {
    decorations.current?.setMarks(marks);
  }, [marks]);
  useEffect(() => {
    decorations.current?.setUnread(unread);
  }, [unread]);

  const finder = useRef<PreviewSearch | null>(null);
  const onSearchCountRef = useRef(onSearchCount);
  onSearchCountRef.current = onSearchCount;
  useEffect(() => {
    finder.current = searchPreview(content.current, (count) => onSearchCountRef.current(count));
    return () => {
      finder.current?.dispose();
      finder.current = null;
    };
  }, []);
  useEffect(() => {
    finder.current?.update(search.query, search.index);
  }, [search]);

  const styles = useMemo(
    () => ({
      ...readingLayout(compact),
      scroll: { flex: 1, minHeight: 0 },
    }),
    [compact],
  );
  const anchor = (): Anchor | null =>
    draft ? { view: "preview", text: draft.text, hint: keptLength(draft.prefix) } : null;
  const pathSource = useMemo(
    () => ({ workspaceId, path: documentPath, document: body, bases: linkBases, root: linkBases.at(-1) ?? "", pendingKey: `doc:${documentPath}|` }),
    [workspaceId, documentPath, body, linkBases],
  );

  return (
    // Scrolling moves the text away from a tooltip anchored to it.
    <ScrollView style={styles.scroll} onScroll={() => onHover(null)} scrollEventThrottle={100}>
      <View style={styles.gutter}>
        <View ref={content} style={styles.frame} onLayout={(event) => setSize(event.nativeEvent.layout)}>
          <Markdown>{body}</Markdown>
          {draft ? (
            <SelectionComposer
              draft={draft}
              focused={focused}
              typed={typed}
              attached={attached}
              theme={theme}
              containerWidth={size.width}
              containerHeight={size.height}
              commentLabel="지시"
              nextMessageToggle
              nextLabel="다음 질문"
              onClose={close}
              onStrike={strike}
              onComment={async (comment, { excluded, images }) => {
                if (draft.editLabel) return onEditComment(draft.editLabel, comment, excluded, images);
                const picked = anchor();
                return picked ? onComment(picked, comment, excluded, images) : false;
              }}
              onAsk={(mode, typed, images) => {
                const picked = anchor();
                if (picked) return onAction(picked, mode, typed, images);
              }}
              onSession={async (text, { fresh }) => {
                const picked = anchor();
                if (!picked) return false;
                // Always ask where it goes and with which model; Shift preselects a new session.
                setSessionDraft({ draft, anchor: picked, text, fresh });
                return true;
              }}
            />
          ) : null}
          <SessionModelModal
            passage={sessionDraft?.anchor.text ?? null}
            defaultFresh={sessionDraft?.fresh ?? false}
            workspaceId={workspaceId}
            theme={theme}
            onCancel={() => {
              if (!sessionDraft) return;
              const { id: _, ...selection } = sessionDraft.draft;
              setSessionDraft(null);
              open({ ...selection, initial: sessionDraft.text });
            }}
            onStart={({ fresh, model, instructions }) => {
              if (!sessionDraft) return;
              const { anchor: picked, text } = sessionDraft;
              setSessionDraft(null);
              void (async () => {
                // The open session takes it; with none, a new one starts with the chosen model.
                if (!fresh && (await onSession(picked, text, undefined, instructions))) return;
                await onSession(picked, text, model, instructions);
              })();
            }}
          />
        </View>
        <PathMenu host={content} source={pathSource} theme={theme} />
      </View>
    </ScrollView>
  );
}

/** Whether instruction `note` has an answer to go to: a linked one, or that of the turn it went out in. */
export function hasAnswer(note: Footnote): boolean {
  return note.meta.comment === true && Boolean(note.meta.answers?.length || (note.meta.sent && note.meta.sentAfter));
}

/** Under an instruction, in its tooltip or the side panel: the agent's answer about it, with a button that goes there. */
function AnswerPreview({
  note,
  theme,
  load,
  onOpen,
  onHoverChange,
}: {
  note: Footnote;
  theme: Theme;
  load: () => Promise<string | null>;
  onOpen: () => void;
  onHoverChange?: (over: boolean) => void;
}) {
  const latest = note.meta.answers?.at(-1);
  const [preview, setPreview] = useState<{ key: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!latest) return;
    let live = true;
    load()
      .catch(() => null)
      .then((text) => {
        if (live) setPreview({ key: latest, text });
      });
    return () => {
      live = false;
    };
    // `load` reads the answer `latest` names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.label, latest]);
  const count = note.meta.answers?.length ?? 0;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
  const shown = preview?.key === latest ? preview : null;
  return (
    <View
      style={[
        { gap: 4 },
        // Set off from the instruction above it in a tooltip; the side panel gives it a card.
        onHoverChange && { borderTopWidth: 1, borderTopColor: theme.colors.border, marginTop: 4, paddingTop: 6 },
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={[muted, { flex: 1 }]}>{count > 1 ? `답변 (${count}개 중 최신)` : count === 1 ? "답변" : "답변 (정확한 위치 모름)"}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={onOpen}
          onHoverIn={() => onHoverChange?.(true)}
          onHoverOut={() => onHoverChange?.(false)}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12 }}>답변으로 이동</Text>
        </Pressable>
      </View>
      {!latest ? null : !shown ? (
        <Text style={muted}>불러오는 중…</Text>
      ) : shown.text ? (
        <Markdown>{shown.text}</Markdown>
      ) : (
        <Text style={muted}>미리 볼 내용이 없습니다.</Text>
      )}
    </View>
  );
}

/** A footnote's content floating by its reference, kept inside the panel. */
export function FootnoteTooltip({
  hover,
  note,
  theme,
  room,
  onOpen,
  onHoverChange,
  onToggleExcluded,
  onDelete,
  onOpenInPanel,
  answer,
  nextLabel = "다음 메시지",
}: {
  hover: FootnoteHover;
  note: Footnote;
  theme: Theme;
  /**
   * Visible space above and below the reference when it is not the overlay's own, as in a chat
   * row. Rows drawn later cover the space below a row, so the tooltip opens above when it fits.
   */
  room?: { above: number; below: number };
  /** Pressing the tooltip opens the footnote in the message panel. */
  onOpen: () => void;
  onHoverChange: (over: boolean) => void;
  /** For an unsent instruction: holds it back from the next message, or lets it go again. */
  onToggleExcluded?: (label: string) => void;
  /** For an instruction: removes it at once; the button asks for a second press first. */
  onDelete?: (label: string) => void;
  /** Pressing the title line opens the footnote in the side panel; the rest still does `onOpen`. */
  onOpenInPanel?: () => void;
  /** For an instruction with an answer: reads the part about it, and goes there. */
  answer?: { load: () => Promise<string | null>; open: () => void };
  /** What an instruction goes out with: "다음 메시지" in a conversation, "다음 질문" on a document. */
  nextLabel?: string;
}) {
  // Moving onto a button inside reads as leaving the tooltip; a leave waits a moment and is
  // dropped if the pointer is still over the tooltip or one of its buttons.
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const overButton = useRef(false);
  const cancelLeave = () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
  };
  useEffect(() => cancelLeave, []);
  const enter = () => {
    cancelLeave();
    onHoverChange(true);
  };
  const leave = () => {
    cancelLeave();
    leaveTimer.current = setTimeout(() => {
      if (!overButton.current) onHoverChange(false);
    }, TOOLTIP_LEAVE_MS);
  };
  const buttonHover = (over: boolean) => {
    overButton.current = over;
    if (over) enter();
    else leave();
  };
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), DELETE_ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  const instruction = note.meta.comment === true;
  const canToggle = instruction && !note.meta.sent && onToggleExcluded !== undefined;
  const canDelete = instruction && onDelete !== undefined;
  const width = Math.min(TOOLTIP_WIDTH, hover.width - 16);
  const left = Math.max(8, Math.min(hover.left, hover.width - width - 8));
  const spaceBelow = room ? room.below - 8 : hover.height - hover.top - 8;
  const spaceAbove = room ? room.above - 8 : hover.height - hover.bottom - 8;
  const below = room
    ? spaceAbove < 160 && spaceBelow > spaceAbove
    : spaceBelow >= 160 || spaceBelow >= spaceAbove;
  const place: ViewStyle = below
    ? { top: hover.top, maxHeight: Math.min(TOOLTIP_MAX_HEIGHT, spaceBelow) }
    : { bottom: hover.bottom, maxHeight: Math.min(TOOLTIP_MAX_HEIGHT, spaceAbove) };
  const style = useMemo(
    () => ({
      position: "absolute" as const,
      zIndex: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface2,
      shadowColor: "#000",
      shadowOpacity: 0.2,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 4 },
      // On the web a pressable may be a <button>, which centers its text.
      textAlign: "left" as const,
    }),
    [theme],
  );
  const buttons =
    canToggle || canDelete ? (
      <>
        {canToggle ? (
          <IconButton
            icon={note.meta.excluded ? "Ban" : "Send"}
            label={note.meta.excluded ? `${nextLabel}에서 제외됨. 누르면 포함` : `${nextLabel}에 포함됨. 누르면 제외`}
            theme={theme}
            align="right"
            color={note.meta.excluded ? theme.colors.foregroundMuted : theme.colors.accent}
            onPress={() => onToggleExcluded?.(note.label)}
            onHoverChange={buttonHover}
          />
        ) : null}
        {canDelete ? (
          <IconButton
            icon="Trash2"
            label={armed ? "한 번 더 누르면 이 지시를 삭제" : "지시 삭제 (두 번 눌러 삭제)"}
            theme={theme}
            align="right"
            color={armed ? theme.colors.statusDanger : theme.colors.foregroundMuted}
            onPress={() => {
              if (!armed) return setArmed(true);
              setArmed(false);
              onDelete?.(note.label);
            }}
            onHoverChange={buttonHover}
          />
        ) : null}
      </>
    ) : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="이 각주를 아래 창에 열기"
      style={[style, place, { left, width }]}
      onPress={onOpen}
      onHoverIn={enter}
      onHoverOut={leave}
    >
      <ScrollView contentContainerStyle={{ padding: 12, gap: 6 }}>
        {hover.overlap ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {hover.overlap === "instruction"
              ? "질문과 겹친 구절: 지시를 표시 중. Shift를 누른 채 올리거나 클릭하면 질문으로 전환"
              : "지시와 겹친 구절: 질문을 표시 중. Shift를 누른 채 올리거나 클릭하면 지시로 전환"}
          </Text>
        ) : null}
        {note.meta.memo ? (
          <Text style={{ color: theme.colors.foregroundMuted }} numberOfLines={3}>
            메모: {note.meta.memo}
          </Text>
        ) : null}
        {splitFollowUps(note.content).map((unit, i) => (
          // The instruction's buttons sit at the right end of its title line.
          <TitledUnit
            key={i}
            unit={unit}
            theme={theme}
            trailing={i === 0 ? buttons : undefined}
            onPressTitle={i === 0 ? onOpenInPanel : undefined}
            titleHint="주석 패널에서 보기"
            onTitleHover={buttonHover}
          >
            {(body) => <Markdown>{body}</Markdown>}
          </TitledUnit>
        ))}
        {answer ? (
          <AnswerPreview note={note} theme={theme} load={answer.load} onOpen={answer.open} onHoverChange={buttonHover} />
        ) : null}
      </ScrollView>
    </Pressable>
  );
}

/** The document's footnotes, numbered, below a divider. */
function FootnoteList({ notes, theme }: { notes: Footnote[]; theme: Theme }) {
  const styles = useMemo(
    () => ({
      section: {
        marginTop: 32,
        paddingTop: 16,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        gap: 12,
      },
      heading: { color: theme.colors.foregroundMuted, fontWeight: "600" as const },
      row: { flexDirection: "row" as const, gap: 8 },
      number: { color: theme.colors.foregroundMuted, minWidth: 24, paddingTop: 2 },
      body: { flex: 1, minWidth: 0 },
    }),
    [theme],
  );
  if (notes.length === 0) return null;
  return (
    <View style={styles.section}>
      <Text style={styles.heading}>각주</Text>
      {notes.map((note) => (
        <View key={note.label} style={styles.row}>
          <Text style={styles.number}>
            {note.meta.bookmark ? "★" : ""}
            {note.number}.
          </Text>
          <View style={styles.body}>
            {splitFollowUps(note.content).map((unit, i) => (
              <TitledUnit key={i} unit={unit} theme={theme}>
                {(body) => <Markdown>{body}</Markdown>}
              </TitledUnit>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}

interface SourceProps {
  text: string;
  theme: Theme;
  onAction: (anchor: Anchor, mode: AskMode) => void;
  search: SearchRequest;
  onSearchCount: (count: number) => void;
}

/** The find bar under the toolbar: Enter goes to the next match, Shift+Enter back, Esc closes. */
function SearchBar({
  theme,
  inputRef,
  search,
  count,
  onQuery,
  onStep,
  onClose,
}: {
  theme: Theme;
  inputRef: RefObject<NativeTextInput | null>;
  search: SearchRequest;
  count: number;
  onQuery: (query: string) => void;
  onStep: (step: number) => void;
  onClose: () => void;
}) {
  const styles = useMemo(
    () => ({
      bar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingHorizontal: 16,
        paddingBottom: 8,
      },
      input: {
        flex: 1,
        minWidth: 0,
        maxWidth: 420,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        color: theme.colors.foreground,
      },
      count: { color: theme.colors.foregroundMuted, minWidth: 52 },
      button: { color: theme.colors.foreground },
      disabled: { color: theme.colors.foregroundMuted },
    }),
    [theme],
  );
  const current = count === 0 ? 0 : Math.min(search.index, count - 1) + 1;
  return (
    <View style={styles.bar}>
      <TextInput
        ref={inputRef}
        value={search.query}
        onChangeText={onQuery}
        placeholder="문서에서 검색"
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel="문서에서 검색"
        selectTextOnFocus
        blurOnSubmit={false}
        onKeyPress={(event) => {
          const { key, shiftKey } = event.nativeEvent as { key: string; shiftKey?: boolean };
          if (key === "Enter") {
            event.preventDefault();
            onStep(shiftKey ? -1 : 1);
          } else if (key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
        style={styles.input}
      />
      <Text style={styles.count}>{search.query ? `${current}/${count}` : ""}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="이전 결과" disabled={count === 0} onPress={() => onStep(-1)}>
        <Text style={count === 0 ? styles.disabled : styles.button}>↑</Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="다음 결과" disabled={count === 0} onPress={() => onStep(1)}>
        <Text style={count === 0 ? styles.disabled : styles.button}>↓</Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="검색 닫기" onPress={onClose}>
        <Text style={styles.button}>✕</Text>
      </Pressable>
    </View>
  );
}

/** Read-only CodeMirror source; selections show the ask buttons as an editor tooltip. */
function SourceView({ text, theme, onAction, search, onSearchCount }: SourceProps) {
  const parent = useRef<View>(null);
  const viewer = useRef<DocViewerHandle | null>(null);
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const onSearchCountRef = useRef(onSearchCount);
  onSearchCountRef.current = onSearchCount;
  const searchRef = useRef(search);
  searchRef.current = search;
  const initialText = useRef(text);

  useLayoutEffect(() => {
    viewer.current = mountViewer(
      parent.current,
      initialText.current,
      theme,
      (range, selected, mode) => onActionRef.current({ view: "source", text: selected, range }, mode),
      (count) => onSearchCountRef.current(count),
    );
    // A theme change mounts a new editor; keep the current search on it.
    if (searchRef.current.query) viewer.current?.search(searchRef.current.query, searchRef.current.index);
    return () => {
      viewer.current?.destroy();
      viewer.current = null;
    };
  }, [theme]);

  useEffect(() => {
    initialText.current = text;
    viewer.current?.setText(text);
  }, [text]);

  useEffect(() => {
    viewer.current?.search(search.query, search.index);
  }, [search]);

  return <View ref={parent} style={{ flex: 1, minHeight: 0 }} />;
}

export function QuestionModal({
  selected,
  theme,
  onClose,
  onSubmit,
}: {
  /** The selected passage; null while closed. */
  selected: string | null;
  theme: Theme;
  onClose: () => void;
  onSubmit: (question: string) => void;
}) {
  const [question, setQuestion] = useState("");
  useEffect(() => {
    if (selected !== null) setQuestion("");
  }, [selected]);
  const styles = useMemo(() => modalStyles(theme), [theme]);
  const submit = () => {
    if (question.trim()) onSubmit(question.trim());
  };
  return (
    <Modal title="질문" open={selected !== null} onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <Text style={styles.muted} numberOfLines={3}>
          선택: {selected}
        </Text>
        <TextInput
          autoFocus
          value={question}
          onChangeText={setQuestion}
          onSubmitEditing={submit}
          returnKeyType="send"
          placeholder="이 부분에 대해 무엇이 궁금한가요?"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.input}
        />
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={onClose}>
            <Text style={styles.secondary}>취소</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={!question.trim()} onPress={submit} style={styles.primary}>
            <Text style={styles.primaryLabel}>질문하기</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Edits the extra instructions sent with every request, stored in the host's plugin settings. */
export function PromptModal({ open, theme, onClose }: { open: boolean; theme: Theme; onClose: () => void }) {
  const settings = useSettings(promptSettings);
  const [draft, setDraft] = useState("");
  const revision = useRef<string | null>(null);
  const ready = settings.status === "ready";
  useEffect(() => {
    if (open && settings.status === "ready") {
      setDraft(settings.values.extraPrompt);
      revision.current = settings.revision;
    }
    // Seed the draft once per opening; later saves must not overwrite typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready]);
  const styles = useMemo(() => modalStyles(theme), [theme]);
  const save = async () => {
    if (!revision.current) return;
    if (await settings.save({ extraPrompt: draft }, revision.current)) onClose();
  };
  return (
    <Modal title="함께 보낼 프롬프트" open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content>
        <Text style={styles.muted}>모든 설명·질문 요청에 함께 전달됩니다. 예: 간단간결히 설명한다.</Text>
        {ready ? (
          <TextInput
            multiline
            {...textareaKeys}
            value={draft}
            onChangeText={setDraft}
            placeholder="예: 간단간결히 설명한다."
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[styles.input, { minHeight: 120, textAlignVertical: "top" }]}
          />
        ) : (
          <Text style={styles.muted}>
            {settings.status === "loading" ? "불러오는 중…" : `설정을 읽지 못했습니다: ${settings.error}`}
          </Text>
        )}
        {settings.saveError ? <Text style={styles.danger}>저장 실패: {settings.saveError}</Text> : null}
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={onClose}>
            <Text style={styles.secondary}>취소</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!ready || settings.saving}
            onPress={save}
            style={styles.primary}
          >
            <Text style={styles.primaryLabel}>{settings.saving ? "저장 중…" : "저장"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Confirms removing a footnote; `note` is null while closed. */
export function DeleteNoteModal({
  note,
  theme,
  onClose,
  onConfirm,
}: {
  note: Footnote | null;
  theme: Theme;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [deleting, setDeleting] = useState(false);
  const styles = useMemo(
    () => ({
      ...modalStyles(theme),
      title: { color: theme.colors.foreground, fontWeight: "600" as const },
      danger: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 6, backgroundColor: theme.colors.statusDanger },
      dangerLabel: { color: "#ffffff" },
    }),
    [theme],
  );
  const confirm = async () => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      await onConfirm();
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };
  // Enter confirms the deletion, whichever control has focus (the close button usually does).
  const deletingRef = useRef(false);
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  const open = note !== null;
  useEffect(() => (open ? onEnterKey(() => void confirmRef.current()) : undefined), [open]);
  const extras = [note?.meta.bookmark ? "북마크" : null, note?.meta.memo ? "메모" : null].filter(Boolean);
  return (
    <Modal title="각주 삭제" open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content>
        <Text style={styles.title} numberOfLines={2}>
          {note ? `${note.number}. ${(note.content.split("\n")[0] ?? "").replace(/\*\*/g, "")}` : ""}
        </Text>
        <Text style={styles.muted}>
          이 각주의 형광펜, 본문 참조, 내용{extras.length > 0 ? `(${extras.join("·")} 포함)` : ""}을 모두 지웁니다. 되돌릴 수
          없습니다.
        </Text>
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={onClose}>
            <Text style={styles.secondary}>취소</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={deleting} onPress={confirm} style={styles.danger}>
            <Text style={styles.dangerLabel}>{deleting ? "삭제 중…" : "삭제"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Edits one footnote's memo; `memo` is null while closed. */
export function MemoModal({
  memo,
  theme,
  onClose,
  onSave,
}: {
  memo: string | null;
  theme: Theme;
  onClose: () => void;
  onSave: (memo: string) => Promise<void>;
}) {
  const open = memo !== null;
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open) setDraft(memo ?? "");
    // Seed once per opening; a later file reload must not overwrite typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const styles = useMemo(() => modalStyles(theme), [theme]);
  const save = async () => {
    setSaving(true);
    try {
      await onSave(draft);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal title="메모" open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content>
        <Text style={styles.muted}>이 각주에 남길 메모입니다. 비우고 저장하면 지워집니다.</Text>
        <TextInput
          autoFocus
          multiline
          {...textareaKeys}
          value={draft}
          onChangeText={setDraft}
          placeholder="메모"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[styles.input, { minHeight: 100, textAlignVertical: "top" }]}
        />
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={onClose}>
            <Text style={styles.secondary}>취소</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={saving} onPress={save} style={styles.primary}>
            <Text style={styles.primaryLabel}>{saving ? "저장 중…" : "저장"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}


function modalStyles(theme: Theme) {
  return {
    muted: { color: theme.colors.foregroundMuted },
    danger: { color: theme.colors.statusDanger },
    input: {
      color: theme.colors.foreground,
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
    },
    buttons: {
      flexDirection: "row" as const,
      justifyContent: "flex-end" as const,
      alignItems: "center" as const,
      gap: 16,
    },
    secondary: { color: theme.colors.foregroundMuted },
    primary: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 6, backgroundColor: theme.colors.accent },
    primaryLabel: { color: theme.colors.accentForeground },
  };
}

/** Mark numbers of instructions in the side panel start here, past any follow-up's index. */
const INSTRUCTION_MARK_BASE = 100000;

/** The reader's instructions on passages of one AI footnote, and how to add or edit one. */
export interface FootnoteInstructions {
  notes: Footnote[];
  add: NonNullable<NotesActions["addComment"]>;
  edit: NonNullable<NotesActions["editComment"]>;
  text: NonNullable<NotesActions["commentText"]>;
  remove: NonNullable<NotesActions["removeComment"]>;
}

/**
 * The open footnote, or a request's status and answer, as the side "주석" panel shows it.
 * Selecting text in a shown footnote offers 설명/질문, and the field below it asks about the whole
 * footnote; the answers join that footnote.
 */
export function NoteDetail({
  message,
  theme,
  note,
  onAsk,
  source,
  onToggleBookmark,
  onToggleExcluded,
  onEditMemo,
  onDelete,
  imageBases,
  focusRequest,
  instructions,
  onCancel,
  onOpenSession,
  wrapBody,
  onPressHeader,
  onRemoveFollowUp,
  answerPreview,
  onOpenAnswer,
}: {
  /**
   * Wraps the scrolling middle (memo, answer) so the status bar above and the follow-up field
   * below stay put. Without it everything flows as one column.
   */
  wrapBody?: (body: ReactNode) => ReactNode;
  /** Pressing the status bar off its buttons: shows the footnote in the list. */
  onPressHeader?: () => void;
  message: Message;
  theme: Theme;
  /** The footnote the message is about, with its current content, if any. */
  note: Footnote | undefined;
  /**
   * For an AI footnote in an agent conversation: the reader's instructions on its passages,
   * painted pink, and how to add or edit one.
   */
  instructions?: FootnoteInstructions;
  onAsk: (selection: NoteSelection, mode: AskMode, question?: string, images?: string[]) => Promise<unknown> | void;
  /** The document or conversation the footnote belongs to, naming its passages pending an answer. */
  source?: string;
  onToggleBookmark: (label: string) => void;
  /** Present for an agent conversation, whose unsent instructions can be held back. */
  onToggleExcluded?: (label: string) => void;
  onEditMemo: (label: string) => void;
  onDelete: (label: string) => void;
  /** Removes follow-up `index` (1 = first) of footnote `label`. */
  onRemoveFollowUp?: (label: string, index: number) => Promise<boolean>;
  /** For an agent conversation: reads the answer about instruction `label`, and goes there. */
  answerPreview?: (label: string) => Promise<string | null>;
  onOpenAnswer?: (label: string) => void;
  /** Folders a relative image path in the footnote is tried against, in order. */
  imageBases: readonly string[];
  /** Changes whenever the follow-up field should take focus, such as on opening from the list. */
  focusRequest?: number;
  /** Present while a question is being answered: cancels it. */
  onCancel?: () => void;
  /** Present while a question is being answered, where agents can be opened: opens its session. */
  onOpenSession?: () => void;
}) {
  const toast = useToast();
  // A footnote shows its latest content, which accumulates follow-ups; a failed save shows the
  // answer that could not be stored.
  const showsNote = message.note !== undefined && note !== undefined && message.kind !== "failed";
  const answer = showsNote ? note.content : message.answer;
  // A follow-up being written shows below the footnote it will join.
  const draft = showsNote && message.kind === "pending" ? message.answer : null;
  const streamsCard = !showsNote && message.kind === "pending" && !!message.title;
  const memo = showsNote ? note.meta.memo : undefined;
  const content = useRef<View>(null);
  // Selecting text in the footnote opens the same box as in documents and agent answers.
  // Closing it with text typed asks first.
  const {
    draft: selection,
    close: closeSelection,
    discard: discardSelection,
    closing,
    settleClose,
    focused,
    typed,
    attached,
    open: openSelection,
  } = useSelectionDraft(content, undefined, true, source && note ? `note:${source}#${note.label}` : undefined);
  // Only a footnote can be asked about; a request's status text is not.
  useEffect(() => {
    if (selection && !showsNote) discardSelection();
  }, [selection, showsNote, discardSelection]);
  // The box belongs to the footnote it was opened on.
  useEffect(() => discardSelection(), [message.note, discardSelection]);
  const draftKey = showsNote ? `${source ?? ""}#${note.label}` : null;
  const [followUp, setFollowUpState] = useState(() => (draftKey ? (followUpDrafts.get(draftKey) ?? "") : ""));
  const setFollowUp = (text: string) => {
    setFollowUpState(text);
    if (!draftKey) return;
    if (text) followUpDrafts.set(draftKey, text);
    else followUpDrafts.delete(draftKey);
  };
  // Unsent, not held back instructions on this footnote ride with the follow-up while the
  // "지시 포함" switch is on, and are marked used.
  const includeOn = useSyncExternalStore(onChatSettingsChange, followUpDirectivesEnabled);
  const riding = (instructions?.notes ?? []).filter((n) => !n.meta.sent && !n.meta.excluded).length;
  const followUpField = useRef<NativeTextInput>(null);
  useEffect(() => {
    // After the opened footnote's field has mounted.
    if (focusRequest) setTimeout(() => followUpField.current?.focus(), 0);
  }, [focusRequest]);
  // Ctrl+Shift+L moves the cursor here from anywhere.
  useEffect(() => watchFocusShortcut(followUpField), []);
  // Each footnote keeps its own unsent follow-up, across footnotes and tabs.
  useEffect(() => setFollowUpState(draftKey ? (followUpDrafts.get(draftKey) ?? "") : ""), [draftKey]);

  // A follow-up on a passage links both ways: the passage is painted, shows the follow-up on
  // hover and scrolls to it on click; the follow-up's quote (or heading) scrolls to the passage.
  const units = useMemo(() => (showsNote && answer ? splitFollowUps(answer) : []), [showsNote, answer]);
  const linked = useMemo(() => markFollowUps(units), [units]);
  const decorations = useRef<PreviewDecorations | null>(null);
  const unitViews = useRef(new Map<number, View>());
  const [flashedUnit, setFlashedUnit] = useState<number | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [hover, setHover] = useState<FootnoteHover | null>(null);
  const overTip = useRef(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The tooltip stays open briefly after the pointer leaves the passage so the pointer can reach it.
  const onHover = useCallback((next: FootnoteHover | null, immediate?: boolean) => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (next) setHover(next);
    else if (immediate) setHover(null);
    else {
      hideTimer.current = setTimeout(() => {
        if (!overTip.current) setHover(null);
      }, 200);
    }
  }, []);
  const showUnit = useCallback((index: number) => {
    setHover(null);
    const element = unitViews.current.get(index) as unknown as
      | { scrollIntoView?: (options: object) => void }
      | undefined;
    element?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setFlashedUnit(index);
    flashTimer.current = setTimeout(() => setFlashedUnit(null), 1400);
  }, []);
  // The reader's instructions on passages of this footnote, painted pink after the follow-up
  // links; clicking one opens it for editing.
  const ownInstructions = useMemo(() => (showsNote ? (instructions?.notes ?? []) : []), [showsNote, instructions?.notes]);
  const marks = useMemo(() => {
    const source = answer ?? "";
    // Marks are found in order, so instructions go by where their passage sits.
    const at = (quote: string) => {
      const index = source.indexOf(quote);
      return index === -1 ? Infinity : index;
    };
    const instructionMarks = ownInstructions
      .map((n, i) => ({
        text: n.meta.footnote?.quote ?? "",
        number: INSTRUCTION_MARK_BASE + i,
        comment: true,
        ...(n.meta.sent ? { sent: true } : {}),
      }))
      .sort((a, b) => at(a.text) - at(b.text));
    return [...linked.marks, ...instructionMarks];
  }, [answer, linked.marks, ownInstructions]);
  // Right-clicking an instruction's passage copies its id.
  const menuRef = useRef<(number: number) => boolean>(() => false);
  menuRef.current = (number) => {
    const target = number >= INSTRUCTION_MARK_BASE ? ownInstructions[number - INSTRUCTION_MARK_BASE] : undefined;
    if (!target) return false;
    copyElementId(target.label, toast);
    return true;
  };
  const editInstructionRef = useRef<(index: number, point?: { x: number; y: number }) => void>(() => {});
  editInstructionRef.current = (index, point) => {
    const target = ownInstructions[index];
    const picked = target ? decorations.current?.selectionOf(INSTRUCTION_MARK_BASE + index, point) : null;
    if (!target || !picked || !instructions) return;
    setHover(null);
    openSelection({
      ...picked,
      initial: instructions.text(target.label),
      editLabel: target.label,
      excluded: target.meta.excluded ?? false,
      images: target.meta.images,
    });
  };
  useEffect(() => {
    decorations.current = decoratePreview(
      content.current,
      content.current,
      onHover,
      (number, point) => {
        if (number >= INSTRUCTION_MARK_BASE) editInstructionRef.current(number - INSTRUCTION_MARK_BASE, point);
        else showUnit(number);
      },
      false,
      (number) => menuRef.current(number),
    );
    return () => {
      decorations.current?.dispose();
      decorations.current = null;
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, [onHover, showUnit]);
  useEffect(() => {
    decorations.current?.setMarks(marks);
  }, [marks]);
  const showPassage = (index: number) => {
    const link = linked.links.get(index);
    if (link) void decorations.current?.reveal(link.shown);
  };
  // The tooltip shows every follow-up on the hovered passage, or the hovered instruction.
  const hoveredInstruction =
    hover && hover.number >= INSTRUCTION_MARK_BASE ? ownInstructions[hover.number - INSTRUCTION_MARK_BASE] : undefined;
  const hoveredUnits =
    hover && showsNote && !hoveredInstruction
      ? units.filter((_, i) => i === hover.number || linked.links.get(i)?.shown === hover.number)
      : [];

  /** Asks the typed question about the whole footnote, named by its title line. */
  const askFollowUp = () => {
    const question = followUp.trim();
    if (!question || !showsNote) return;
    const title = (note.content.split("\n")[0] ?? "").replace(/\*\*/g, "").trim() || `각주 ${note.number}`;
    onAsk({ text: title, label: note.label, whole: true }, "question", question);
    setFollowUp("");
  };

  const styles = useMemo(
    () => ({
      box: { gap: 10 },
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 2 },
      status: {
        flex: 1,
        minWidth: 0,
        fontSize: 12,
        fontWeight: "500" as const,
        color:
          message.kind === "failed"
            ? theme.colors.statusDanger
            : message.kind === "saved"
              ? theme.colors.statusSuccess
              : theme.colors.foregroundMuted,
      },
      memo: {
        borderLeftWidth: 2,
        borderLeftColor: theme.colors.statusWarning,
        paddingLeft: 10,
        paddingVertical: 2,
        gap: 2,
      },
      memoLabel: { color: theme.colors.foregroundMuted, fontSize: 12 },
      memoText: { color: theme.colors.foreground, fontSize: 13 },
      units: { gap: 8 },
      hidden: { display: "none" as const },
      unit: {
        backgroundColor: theme.colors.surface1,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
      },
      flashedUnit: { backgroundColor: theme.colors.surface2 },
      quote: { borderLeftWidth: 3, borderLeftColor: theme.colors.accent, paddingLeft: 10, paddingVertical: 2 },
      quoteText: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 },
      followUp: {
        color: theme.colors.foreground,
        fontSize: 13,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        minHeight: 36,
        maxHeight: 160,
      },
    }),
    [theme, message.kind],
  );

  async function copyAnswer() {
    if (!answer) return;
    try {
      await copyText(answer);
      toast.show("답을 복사했습니다.", { variant: "success" });
    } catch {
      toast.error("복사하지 못했습니다. 텍스트를 직접 선택해 복사하세요.");
    }
  }

  const header = (
      <View style={styles.header}>
        {onPressHeader ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="목록에서 이 항목 보기"
            onPress={onPressHeader}
            style={{ flex: 1, minWidth: 0, alignSelf: "stretch", justifyContent: "center" }}
          >
            <Text style={styles.status}>{message.status}</Text>
          </Pressable>
        ) : (
          <Text style={styles.status}>{message.status}</Text>
        )}
        {onOpenSession ? (
          <IconButton icon="ExternalLink" label="세션 열기" theme={theme} onPress={onOpenSession} />
        ) : null}
        {onCancel ? (
          <IconButton icon="X" label="취소" theme={theme} color={theme.colors.statusDanger} onPress={onCancel} />
        ) : null}
        {showsNote ? (
          <>
            <IconButton
              icon="Star"
              label={note.meta.bookmark ? "북마크 해제" : "북마크"}
              theme={theme}
              color={note.meta.bookmark ? theme.colors.statusWarning : undefined}
              onPress={() => onToggleBookmark(note.label)}
            />
            <IconButton icon="StickyNote" label="메모 편집" theme={theme} onPress={() => onEditMemo(note.label)} />
            {onToggleExcluded && note.meta.comment && !note.meta.sent ? (
              <IconButton
                icon={note.meta.excluded ? "Ban" : "Send"}
                // A conversation's instructions carry an anchor and go with the next message; a
                // document's go with the next question.
                label={`${note.meta.anchor ? "다음 메시지" : "다음 질문"}${note.meta.excluded ? "에 포함 (지금: 제외)" : "에서 제외 (지금: 포함)"}`}
                theme={theme}
                color={note.meta.excluded ? theme.colors.foregroundMuted : theme.colors.accent}
                onPress={() => onToggleExcluded(note.label)}
              />
            ) : null}
          </>
        ) : null}
        {answer ? <IconButton icon="Copy" label="내용 복사" theme={theme} onPress={copyAnswer} /> : null}
        {showsNote ? (
          <IconButton
            icon="Trash2"
            label="각주 삭제"
            theme={theme}
            color={theme.colors.statusDanger}
            onPress={() => onDelete(note.label)}
          />
        ) : null}
      </View>
  );
  const body = (
    <>
      {memo ? (
        <View style={styles.memo}>
          <Text style={styles.memoLabel}>메모</Text>
          <Text selectable style={styles.memoText}>
            {memo}
          </Text>
        </View>
      ) : null}
      {/* A footnote starts with its own bold title. */}
      {/* A new question being answered is drawn as the card its footnote will become. */}
      {streamsCard ? (
        <View style={styles.unit}>
          <TitledUnit unit={`**${message.title!.replace(/\s+/g, " ").trim()}**\n\n${message.answer ?? ""}`} theme={theme}>
            {(body) => <RichMarkdown text={body} theme={theme} bases={imageBases} />}
          </TitledUnit>
        </View>
      ) : message.title && !showsNote ? (
        <RequestTitle title={message.title} theme={theme} />
      ) : null}
      {/* Always mounted: the selection box watches it from the first render. */}
      <View ref={content} style={answer && !streamsCard ? styles.units : styles.hidden}>
        {answer ? (
          <>
          {/* A footnote shows its original note and each follow-up as a unit of its own. */}
          {showsNote ? (
            linked.units.map((unit, i) => {
              const link = linked.links.get(i);
              return (
                <View
                  key={i}
                  ref={(view) => {
                    if (view) unitViews.current.set(i, view);
                    else unitViews.current.delete(i);
                  }}
                  style={[styles.unit, flashedUnit === i && styles.flashedUnit]}
                >
                  {i > 0 && onRemoveFollowUp && message.kind !== "pending" ? (
                    // A follow-up can be taken out; the original note goes with the whole footnote.
                    <View style={{ position: "absolute", top: 2, right: 2, zIndex: 1 }}>
                      <IconButton
                        icon="X"
                        label="이 후속 질문 삭제"
                        theme={theme}
                        onPress={() => {
                          const confirmed = (globalThis as { confirm?: (text: string) => boolean }).confirm?.(
                            "이 후속 질문과 답을 삭제할까요?",
                          );
                          if (confirmed === false) return;
                          void onRemoveFollowUp(note.label, i).then((removed) => {
                            if (removed) toast.show("후속 질문을 삭제했습니다.", { variant: "success" });
                          });
                        }}
                      />
                    </View>
                  ) : null}
                  <TitledUnit
                    unit={unit}
                    theme={theme}
                    onPressTitle={link && !link.quoted ? () => showPassage(i) : undefined}
                    titleHint="질문한 구절로 이동"
                  >
                    {(body) => {
                      const quoted = link?.quoted ? splitQuote(body) : null;
                      if (!quoted) return <RichMarkdown text={body} theme={theme} bases={imageBases} />;
                      return (
                        <>
                          <Pressable
                            accessibilityRole="link"
                            accessibilityLabel="질문한 구절로 이동"
                            onPress={() => showPassage(i)}
                            style={styles.quote}
                          >
                            <Text style={styles.quoteText}>{quoted.quote}</Text>
                          </Pressable>
                          {quoted.rest.trim() ? (
                            <RichMarkdown text={quoted.rest} theme={theme} bases={imageBases} />
                          ) : null}
                        </>
                      );
                    }}
                  </TitledUnit>
                </View>
              );
            })
          ) : streamsCard ? null : (
            <RichMarkdown text={answer} theme={theme} bases={imageBases} />
          )}
          {draft ? (
            <View style={styles.unit}>
              <RichMarkdown text={draft} theme={theme} bases={imageBases} />
            </View>
          ) : null}
          {selection && showsNote ? (
            <SelectionComposer
              draft={selection}
              focused={focused}
              typed={typed}
              attached={attached}
              theme={theme}
              containerWidth={elementSize(content.current).width}
              containerHeight={elementSize(content.current).height}
              onClose={closeSelection}
              closing={closing}
              onSettleClose={settleClose}
              onAsk={(mode, text, images) => onAsk({ text: selection.text, label: note.label }, mode, text, images)}
              {...(instructions
                ? {
                    commentLabel: "지시",
                    nextMessageToggle: true,
                    onComment: async (comment: string, options: { excluded: boolean; images: string[] }) => {
                      const editing = selection.editLabel;
                      const failure = editing
                        ? await instructions.edit(editing, comment, options)
                        : await instructions.add({ text: selection.text, label: note.label }, comment, options);
                      if (failure) toast.error(failure);
                      else toast.show(editing ? "지시를 고쳤습니다." : "지시를 달았습니다.", { variant: "success" });
                      return failure === null;
                    },
                  }
                : {})}
            />
          ) : null}
          {hoveredInstruction && hover ? (
            <FootnoteTooltip
              hover={hover}
              note={hoveredInstruction}
              theme={theme}
              onOpen={() => editInstructionRef.current(hover.number - INSTRUCTION_MARK_BASE)}
              onHoverChange={(over) => {
                overTip.current = over;
                if (!over) onHover(null);
              }}
              onToggleExcluded={onToggleExcluded}
              answer={
                answerPreview && onOpenAnswer && hasAnswer(hoveredInstruction)
                  ? {
                      load: () => answerPreview(hoveredInstruction.label),
                      open: () => {
                        overTip.current = false;
                        onHover(null);
                        onOpenAnswer(hoveredInstruction.label);
                      },
                    }
                  : undefined
              }
              onDelete={(label) => {
                overTip.current = false;
                setHover(null);
                void instructions?.remove(label).then((removed) => {
                  if (removed) toast.show("지시를 삭제했습니다.", { variant: "success" });
                });
              }}
            />
          ) : null}
          {hover && showsNote && hoveredUnits.length > 0 ? (
            <FootnoteTooltip
              hover={hover}
              note={{ ...note, content: hoveredUnits.join("\n\n"), meta: {} }}
              theme={theme}
              onOpen={() => showUnit(hover.number)}
              onHoverChange={(over) => {
                overTip.current = over;
                if (!over) onHover(null);
              }}
            />
          ) : null}
          </>
        ) : null}
      </View>
      {/* Outside `content`, so its text is not taken for the footnote's. */}
      {showsNote && answerPreview && onOpenAnswer && hasAnswer(note) ? (
        <View style={styles.unit}>
          <AnswerPreview note={note} theme={theme} load={() => answerPreview(note.label)} onOpen={() => onOpenAnswer(note.label)} />
        </View>
      ) : null}
    </>
  );
  const footer = (
    <>
      {showsNote && riding > 0 ? (
        <Pressable
          onPress={() => setFollowUpDirectives(!includeOn)}
          accessibilityRole="switch"
          accessibilityState={{ checked: includeOn }}
          accessibilityLabel="후속 질문에 지시 포함"
          style={{
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: includeOn ? theme.colors.accent : theme.colors.border,
            backgroundColor: includeOn ? theme.colors.surface2 : "transparent",
          }}
        >
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: includeOn ? theme.colors.accent : theme.colors.foregroundMuted,
            }}
          />
          <Text style={{ fontSize: 12, color: includeOn ? theme.colors.foreground : theme.colors.foregroundMuted }}>
            {includeOn ? `지시 ${riding}개 함께 전송` : `지시 ${riding}개 제외`}
          </Text>
        </Pressable>
      ) : null}
      {showsNote ? (
        <TextInput
          ref={followUpField}
          value={followUp}
          onChangeText={setFollowUp}
          onKeyPress={(event) => {
            // Enter sends; Shift+Enter breaks the line. An IME composing a character keeps Enter.
            const key = event.nativeEvent as unknown as { key: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number };
            if (key.key !== "Enter" || key.shiftKey || key.isComposing || key.keyCode === 229) return;
            event.preventDefault();
            askFollowUp();
          }}
          multiline
          {...textareaKeys}
          editable={message.kind !== "pending"}
          placeholder="이 각주에 대해 후속 질문 (Enter 전송, Shift+Enter 줄바꿈)"
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel="이 각주에 대한 후속 질문"
          style={styles.followUp}
        />
      ) : null}
    </>
  );

  if (!wrapBody) {
    return (
      <View style={styles.box}>
        {header}
        {body}
        {footer}
      </View>
    );
  }
  return (
    <View style={[styles.box, { flex: 1, minHeight: 0 }]}>
      {header}
      {wrapBody(<View style={styles.box}>{body}</View>)}
      {footer}
    </View>
  );
}

/** Unsent follow-up questions by footnote (`source#label`), kept while the app runs. */
const followUpDrafts = new Map<string, string>();

/** Native has no selection or hover: Paseo's Markdown preview with footnotes listed at the end. */
function NativePreview({ file, theme, layout }: PluginFilePanelProps) {
  const text = useFileText(file);
  const prepared = useMemo(
    () => (text.status === "ready" ? prepareFootnotes(text.text) : null),
    [text],
  );
  const styles = useMemo(
    () => ({
      ...readingLayout(layout.compact),
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      note: { color: theme.colors.foregroundMuted, marginBottom: 12 },
      error: { color: theme.colors.statusDanger, padding: 16 },
    }),
    [theme, layout.compact],
  );
  if (text.status === "loading") return <Loading />;
  if (text.status === "error") return <Text style={styles.error}>{text.error.message}</Text>;
  return (
    <ScrollView style={styles.screen}>
      <View style={styles.gutter}>
        <View style={styles.frame}>
          <Text style={styles.note}>선택해서 묻기는 데스크톱과 웹에서만 지원합니다.</Text>
          <Markdown>{prepared?.body ?? ""}</Markdown>
          <FootnoteList notes={prepared?.notes ?? []} theme={theme} />
        </View>
      </View>
    </ScrollView>
  );
}

export function DocAskPanel(props: PluginFilePanelProps) {
  return props.layout.platform === "web" ? <DocAskViewer {...props} /> : <NativePreview {...props} />;
}

/** Copies the id (label) of a footnote, instruction or question, as a right-click does. */
export function copyElementId(label: string, toast: { show: (text: string, options?: { variant?: "success" }) => void; error: (text: string) => void }): void {
  copyText(label).then(
    () => toast.show(`ID를 복사했습니다: ${label}`, { variant: "success" }),
    () => toast.error("ID를 복사하지 못했습니다."),
  );
}

/** The words of the reader's instruction, without its title and follow-ups. */
function commentBody(note: Footnote): string {
  const first = splitFollowUps(note.content)[0] ?? "";
  return (splitTitle(first)?.body ?? first).trim();
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A request's title cut short for a toast. */
export function shortTitle(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat;
}

/** The save-failure line for a rejected document write. */
function writeFailure(cause: unknown): string {
  if (cause instanceof PluginFileConflictError) return "저장 실패: 답을 기다리는 동안 파일이 디스크에서 변경되었습니다.";
  if (cause instanceof PluginFileDeletedError) return "저장 실패: 파일이 삭제되었습니다.";
  return `저장 실패: ${messageOf(cause)}`;
}

/** A request's `kind: subject` title, as the side panel shows it while it runs or after it fails. */
function RequestTitle({ title, theme }: { title: string; theme: Theme }) {
  const titled = splitTitle(`**${title.replace(/\s+/g, " ").trim()}**`);
  if (!titled) {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }} numberOfLines={2}>
        {title}
      </Text>
    );
  }
  return <NoteTitle kind={titled.kind} subject={titled.subject} theme={theme} bold={false} lines={2} />;
}
