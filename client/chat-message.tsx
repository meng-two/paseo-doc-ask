import { type PluginTimelineItemProps, useAgent, useWorkspace } from "@getpaseo/plugin/client";
import { Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { z } from "zod";
import { chatMarks, ownerAgentId } from "../shared/chat";
import { keptLength } from "../shared/markdown";
import { ANSWER_MARK_BASE } from "../shared/answer-links";
import { type MessageSelection, ROW_TOP, useChatController } from "./chat-controller";
import { ChipPanel } from "./directive-attachment";
import { FootnoteTooltip, hasAnswer, QuestionModal } from "./doc-ask-panel";
import { SessionModelModal } from "./model-popover";
import { focusComposer } from "./host";
import { useSystemLinkClicks, useResolvedMarkdown } from "./links";
import { useReviewButtons } from "./review";
import { PathMenu } from "./path-menu";
import { useUnread } from "./request-status";
import { SelectionComposer, useSelectionDraft } from "./selection-composer";
import { agentModelOf, showAgentTab } from "./session";
import {
  chatViewport,
  decoratePreview,
  elementSize,
  type FootnoteHover,
  type PreviewDecorations,
  showRowTop,
  watchShown,
} from "./web";

/** The timeline item that replaces a completed assistant message. */
export const CHAT_MESSAGE_KIND = "doc-ask-assistant";
export const chatMessageSchema = z.object({ text: z.string(), key: z.string() });

/**
 * A completed assistant message drawn with Paseo's Markdown, plus footnotes: AI explanations as
 * yellow passages with superscript numbers, the reader's instructions as pink passages without
 * one. Hovering either shows it; clicking opens it in the side panel. Finishing a selection opens the
 * selection box (지시, 설명, 질문).
 */
export function ChatMessage({
  agentId,
  item,
  theme,
}: PluginTimelineItemProps<z.output<typeof chatMessageSchema>>) {
  const { text, key } = item.data;
  const toast = useToast();
  const { controller, notes } = useChatController(agentId);
  const { body, marks } = useMemo(() => chatMarks(text, key, notes), [key, notes, text]);
  // File links point at the files they mean: as written from the agent's cwd, then under the
  // workspace root, then by file name. The link text stays the same, so the marks still line up.
  const owner = ownerAgentId(agentId);
  const cwd = useAgent(owner, (agent) => agent.cwd) ?? "";
  const workspaceId = useAgent(owner, (agent) => agent.workspaceId);
  const directory = useWorkspace(workspaceId ?? "", (workspace) => workspace?.directory ?? null);
  const root = directory || cwd;
  const linkedBody = useResolvedMarkdown(body, [cwd || root, root], root) ?? body;
  const content = useRef<View>(null);
  const folderBases = useMemo(() => [cwd || root, root], [cwd, root]);
  useSystemLinkClicks(content, body, folderBases, root);
  useReviewButtons(content, body, folderBases, theme);
  const pathSource = useMemo(
    () => ({ workspaceId: workspaceId ?? null, path: `agent:${agentId}`, document: text, bases: folderBases, root, pendingKey: `agent:${agentId}|${key}` }),
    [workspaceId, agentId, text, folderBases, root, key],
  );
  const decorations = useRef<PreviewDecorations | null>(null);
  const [question, setQuestion] = useState<MessageSelection | null>(null);
  const tempTarget = useMemo(() => ({ file: `agent:${agentId}`, scope: key }), [agentId, key]);
  const { draft, close, focused, typed, attached, strike, open } = useSelectionDraft(content, tempTarget);
  // The session dialog, open after the 세션 button; it seeds the model from this agent's own.
  const [sessionDraft, setSessionDraft] = useState<{
    draft: NonNullable<typeof draft>;
    selection: MessageSelection;
    text: string;
    fresh: boolean;
  } | null>(null);
  const sessionInitial = useMemo(() => {
    if (!sessionDraft) return null;
    const own = agentModelOf(ownerAgentId(agentId));
    return own?.model ? { provider: own.provider, model: own.model, thinkingOptionId: own.thinking, modeId: own.mode } : null;
  }, [sessionDraft, agentId]);

  // Footnote tooltip; it stays open briefly after the pointer leaves the passage so the pointer
  // can move onto it.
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
  // An answer's `[지시 N]` marker shows the instruction it is about.
  const onAnswer = hover !== null && hover.number >= ANSWER_MARK_BASE;
  const hoveredNote = !hover
    ? undefined
    : onAnswer
      ? controller.answeredNote(hover.number)
      : notes.find((note) => note.number === hover.number);

  // Clicking an instruction opens it for editing, a 세션 item its agent; other footnotes open in
  // the side panel.
  const openNumber = useCallback(
    (number: number, point?: { x: number; y: number }) => {
      if (number >= ANSWER_MARK_BASE) {
        const answered = controller.answeredNote(number);
        if (answered) controller.openPassage(answered.label);
        return;
      }
      const note = controller.notes().find((n) => n.number === number);
      if (note?.meta.agent && workspaceId) return showAgentTab(workspaceId, note.meta.agent);
      const selection = note?.meta.comment ? decorations.current?.selectionOf(number, point) : null;
      if (!note || !selection) return controller.openNoteByNumber(number);
      open({
        ...selection,
        initial: controller.commentText(note.label),
        editLabel: note.label,
        excluded: note.meta.excluded ?? false,
        images: note.meta.images,
      });
    },
    [controller, open, workspaceId],
  );
  /** From a tooltip's body: the box on the passage, an instruction's for editing; else the side panel. */
  const openPassage = (number: number) => {
    const note = controller.notes().find((n) => n.number === number);
    if (note?.meta.comment) return openNumber(number);
    const selection = decorations.current?.selectionOf(number);
    if (selection) open(selection);
    else controller.openNoteByNumber(number);
  };
  useEffect(() => {
    decorations.current = decoratePreview(content.current, content.current, onHover, openNumber);
    return () => {
      decorations.current?.dispose();
      decorations.current = null;
    };
  }, [onHover, openNumber]);
  // Opening the agent's tab shows its rows: the side panel then follows this conversation.
  useEffect(() => {
    let shown = false;
    const stop = watchShown(content.current, (next) => {
      shown = next;
      controller.rowShown(next);
    });
    return () => {
      stop();
      if (shown) controller.rowShown(false);
    };
  }, [controller]);
  useEffect(() => {
    decorations.current?.setMarks(marks);
  }, [marks]);
  // Answers not read yet: a green dot ends their passage in this message.
  const unreadLabels = useUnread(`agent:${agentId}`);
  const unreadNumbers = useMemo(() => {
    const here = new Set(marks.map((mark) => mark.number));
    return notes.filter((n) => unreadLabels.has(n.label) && here.has(n.number)).map((n) => n.number);
  }, [marks, notes, unreadLabels]);
  useEffect(() => {
    decorations.current?.setUnread(unreadNumbers);
  }, [unreadNumbers]);
  useEffect(() => controller.noteAnswer(key, text), [controller, key, text]);
  useEffect(
    () => controller.registerRevealer(key, (number) => {
        if (number === ROW_TOP) showRowTop(content.current);
        else void decorations.current?.reveal(number);
      }),
    [controller, key],
  );

  const picked = (): MessageSelection | null =>
    draft ? { key, source: text, selected: draft.text, hint: keptLength(draft.prefix) } : null;
  // Measured only while the selection box is open, not on every row's layout.
  const size = draft ? elementSize(content.current) : null;
  // Room for the tooltip in the visible part of the chat, not just this row.
  const viewport = hover ? chatViewport(content.current) : null;
  const room =
    hover && viewport
      ? {
          above: viewport.top + hover.height - hover.bottom,
          below: viewport.height - viewport.top - hover.top,
        }
      : undefined;

  return (
    // The tooltip sits outside `content` so its text is not searched, selected or decorated.
    <View>
      {/* Sent messages' instruction chips need it where there is no composer (an archived agent). */}
      <ChipPanel theme={theme} />
      <View ref={content}>
        <Markdown>{linkedBody}</Markdown>
        {draft ? (
          <SelectionComposer
            draft={draft}
            focused={focused}
            typed={typed}
            attached={attached}
            theme={theme}
            containerWidth={size?.width ?? 0}
            containerHeight={size?.height ?? 0}
            commentLabel="지시"
            nextMessageToggle
            onClose={close}
            onStrike={strike}
            onComment={async (comment, { excluded, images }) => {
              if (draft.editLabel) {
                const failure = await controller.editComment(draft.editLabel, comment, excluded, images);
                if (failure) toast.error(failure);
                else toast.show("지시를 고쳤습니다.", { variant: "success" });
                return failure === null;
              }
              const selection = picked();
              if (!selection) return false;
              const failure = await controller.addComment(selection, comment, excluded, images);
              if (failure) {
                toast.error(failure);
                return false;
              }
              toast.show("지시를 달았습니다.", { variant: "success" });
              // Next comes the message the instruction goes out with: focus the composer (as Ctrl+L),
              // once the selection box has closed.
              setTimeout(() => focusComposer(agentId), 0);
              return true;
            }}
            onAsk={(mode, typed, images) => {
              const selection = picked();
              if (!selection) return;
              if (mode === "question" && !typed) setQuestion(selection);
              else return controller.askMessage(selection, mode, typed, images);
            }}
            onSession={async (typed, { fresh }) => {
              const selection = picked();
              if (!selection) return false;
              // Always ask where it goes and with which model; Shift preselects a new session.
              setSessionDraft({ draft, selection, text: typed, fresh });
              return true;
            }}
          />
        ) : null}
        {sessionDraft && workspaceId ? (
          <SessionModelModal
            passage={sessionDraft.selection.selected}
            defaultFresh={sessionDraft.fresh}
            initial={sessionInitial}
            workspaceId={workspaceId}
            theme={theme}
            onCancel={() => {
              const { id: _, ...selection } = sessionDraft.draft;
              setSessionDraft(null);
              open({ ...selection, initial: sessionDraft.text });
            }}
            onStart={({ fresh, model, instructions }) => {
              const { selection, text } = sessionDraft;
              setSessionDraft(null);
              const { id: _, ...reopen } = sessionDraft.draft;
              void controller.addSession(selection, text, fresh, model, instructions).then(({ started, failure, reused }) => {
                if (failure) toast.error(failure);
                // Nothing was sent: the box comes back with the text, and stays.
                if (!started) return open({ ...reopen, initial: text, held: true });
                if (!failure) toast.show(reused ? "세션에 보냈습니다." : "새 세션을 시작했습니다.", { variant: "success" });
              });
            }}
          />
        ) : null}
        {/* Mounted only while open: a closed dialog per message adds up over a long chat. */}
        {question ? (
          <QuestionModal
            selected={question.selected}
            theme={theme}
            onClose={() => setQuestion(null)}
            onSubmit={(asked) => {
              void controller.askMessage(question, "question", asked);
              setQuestion(null);
            }}
          />
        ) : null}
      </View>
      <PathMenu host={content} source={pathSource} theme={theme} />
      {/* The selection box takes over the passage; its tooltip would cover the box. */}
      {hover && hoveredNote && !draft ? (
        <FootnoteTooltip
          hover={hover}
          note={hoveredNote}
          theme={theme}
          room={room}
          onOpen={() => {
            if (onAnswer) controller.openPassage(hoveredNote.label);
            else openPassage(hoveredNote.number);
            overTip.current = false;
            setHover(null);
          }}
          onHoverChange={(over) => {
            overTip.current = over;
            if (!over) setHover(null);
          }}
          onToggleExcluded={onAnswer ? undefined : (label) => controller.actions.toggleExcluded?.(label)}
          answer={
            onAnswer || !hasAnswer(hoveredNote)
              ? undefined
              : {
                  load: () => controller.answerPreview(hoveredNote.label),
                  open: () => {
                    overTip.current = false;
                    setHover(null);
                    void controller.openAnswer(hoveredNote.label);
                  },
                }
          }
          onOpenInPanel={() => {
            controller.openNote(hoveredNote.label);
            overTip.current = false;
            setHover(null);
          }}
          onDelete={
            onAnswer
              ? undefined
              : (label) => {
                  overTip.current = false;
                  setHover(null);
                  void controller.removeNote(label).then((removed) => {
                    if (removed) toast.show("지시를 삭제했습니다.", { variant: "success" });
                  });
                }
          }
        />
      ) : null}
    </View>
  );
}
