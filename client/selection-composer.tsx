import { copyText, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { type MutableRefObject, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type GestureResponderEvent, Pressable, type TextInput as NativeTextInput, Text, View, type ViewStyle } from "react-native";
import type { AskMode } from "../shared/explain";
import { keptLength } from "../shared/markdown";
import { IconButton } from "./controls";
import { ImageStrip, useImageAttachments } from "./image-attachments";
import { textareaKeys } from "./textarea-keys";
import type { Theme } from "./doc-ask-panel";
import { newTempNoteId, useTempNotes } from "./temp-notes";
import { takeAnnouncedRequest, trackPending, usePendingPassages } from "./pending-passages";
import { caretToEnd, holdHighlight, keepSelectionOnPress, type PendingPainter, paintPending, paintTempNotes, type TempPainter, watchCtrlTab, watchSelection } from "./web";

/**
 * The box that opens where a selection ends, shared by documents and agent answers: a focused
 * text field (Enter saves the typed text as the reader's comment, even empty; Ctrl+Enter asks it
 * as a question or, when empty, asks for 설명, as Enter also does where no comment can be saved;
 * Ctrl+C when empty copies the selection;
 * Ctrl+Shift+S when empty strikes the passage out, kept like a 임시 각주 until released;
 * Shift+Enter breaks the line; Esc cancels) and icon buttons: 설명/질문 (routed by whether text is
 * typed), 시각화 and 절대경로, which use the typed text as the request, and saving it as a comment.
 */

/** Whether Shift was held for a press; only the web reports it. */
function shiftHeld(event: GestureResponderEvent | undefined): boolean {
  return (event?.nativeEvent as { shiftKey?: boolean } | undefined)?.shiftKey === true;
}

/** Wide enough for the key hint on one line next to the buttons. */
const BAR_WIDTH = 480;
const LINE_HEIGHT = 20;
const MAX_INPUT_HEIGHT = 160;
/** Top and bottom padding of the text field. */
const INPUT_PADDING = 6;
/** Tooltips of the box's buttons, with what the typed text does and the matching key. */
/** The box's ask buttons; "auto" asks a question when text is typed, else for 설명. */
const COMPOSER_ACTIONS: readonly { mode: AskMode | "auto"; icon: string; tip: string }[] = [
  { mode: "auto", icon: "Lightbulb", tip: "설명/질문: 입력이 있으면 질문으로, 비었으면 쉽게 설명" },
  { mode: "visual", icon: "Shapes", tip: "시각화: 표, 다이어그램, 그림으로 설명. 입력한 내용은 요청사항으로 쓴다" },
  { mode: "path", icon: "FolderSearch", tip: "절대경로: 선택한 부분이 가리키는 파일·폴더의 절대 경로를 출력. 입력한 내용은 요청사항으로 쓴다" },
];

/** Smallest size the box can be dragged to: the buttons and the hint still fit. */
const MIN_WIDTH = 300;
const MIN_HEIGHT = 86;
/** The size the reader gave the box with its corner grip, kept for the boxes opened after it. */
let composerSize: { width: number; height: number } | null = null;

/** How far below the pointer the box opens; mirrors `watchSelection`'s offset. */
const POINTER_GAP = 12;

/** A finished selection waiting for input. */
export interface SelectionDraft {
  id: number;
  text: string;
  /** Rendered text before the selection; `keptLength` turns it into a source-search hint. */
  prefix: string;
  top: number;
  left: number;
  /** Top of the selected line under the pointer; a box opened above ends above it. */
  lineTop?: number;
  /** The selected DOM range, kept highlighted while the box has focus. */
  range: unknown;
  /** Text to start with: what a reopened 임시 각주 held. */
  initial?: string;
  /** The 임시 각주 this box was reopened from. */
  tempId?: string;
  /** The instruction this box edits; closing it unsaved leaves the instruction as it was. */
  editLabel?: string;
  /** Whether the instruction is held back from the next message, to start with. */
  excluded?: boolean;
  /** Images to start with, by stored id: those of a reopened 임시 각주 or an edited instruction. */
  images?: string[];
  /** Where the passage shows as pending while an answer about it is written. */
  pendingKey?: string;
  /** Whether the passage is struck out; closing the box keeps it struck. */
  struck?: boolean;
  /** Sending its text failed: the box stays through clicks elsewhere until Esc or a send. */
  held?: boolean;
}

/** Where 임시 각주 of a view are kept: `file` names the document or agent, `scope` the message. */
export interface TempNoteTarget {
  file: string | null;
  scope: string;
}

/**
 * Follows selections inside `container`. Typing or selecting inside the box does not replace
 * the draft it belongs to. A box closed without being sent (Esc, a click elsewhere, a new
 * selection) keeps what was typed as a 임시 각주 of `temp`, painted on its passage; clicking it
 * reopens the box with that text.
 *
 * With `confirmClose`, closing a box that holds typed text without sending it waits for
 * `settleClose`: the box shows `closing` and asks whether to close.
 */
export function useSelectionDraft(
  container: RefObject<View | null>,
  temp?: TempNoteTarget,
  confirmClose = false,
  /** Names the view for passages pending an answer; by default the 임시 각주 target. */
  pendingKey: string | undefined = temp?.file ? `${temp.file}|${temp.scope}` : undefined,
): {
  draft: SelectionDraft | null;
  /** Closes the box; `submitted` when its text was sent, which consumes a reopened 임시 각주. */
  close: (submitted?: boolean) => void;
  /** Closes the box without asking. */
  discard: () => void;
  /** Whether the box is asking to close. */
  closing: boolean;
  /** Answers that question: `confirmed` closes the box, otherwise it stays open. */
  settleClose: (confirmed: boolean) => void;
  focused: MutableRefObject<boolean>;
  /** What is typed in the open box, kept by the box. */
  typed: MutableRefObject<string>;
  /** The stored ids of the images pasted into the open box, kept by the box. */
  attached: MutableRefObject<string[]>;
  /** Opens the box on `selection`, such as an instruction to edit. */
  open: (selection: Omit<SelectionDraft, "id">) => void;
  /** Strikes the open box's passage out, or releases it, and closes the box. */
  strike: (struck: boolean) => void;
} {
  const [draft, setDraft] = useState<SelectionDraft | null>(null);
  const focused = useRef(false);
  const count = useRef(0);
  const typed = useRef("");
  const attached = useRef<string[]>([]);
  const open = useRef<SelectionDraft | null>(null);
  const tempNotes = useTempNotes(temp?.file ?? null, temp?.scope ?? "");
  const tempRef = useRef(tempNotes);
  tempRef.current = tempNotes;
  const [closing, setClosing] = useState(false);
  /** Where the box goes once closing it is confirmed. */
  const pending = useRef<{ next: SelectionDraft | null } | null>(null);

  const replace = useCallback((next: SelectionDraft | null, submitted = false) => {
    const previous = open.current;
    if (previous && !previous.editLabel) {
      const store = tempRef.current;
      if (submitted && !previous.struck) {
        if (previous.tempId) store.drop(previous.tempId);
      } else {
        // A struck passage stays struck after its text is sent; only the sent text goes.
        const images = submitted ? [] : attached.current;
        store.keep({
          id: previous.tempId ?? newTempNoteId(),
          text: previous.text,
          hint: keptLength(previous.prefix),
          input: submitted ? "" : typed.current,
          ...(images.length ? { images } : {}),
          ...(previous.struck ? { struck: true } : {}),
        });
      }
    }
    pending.current = null;
    setClosing(false);
    if (next && pendingKey) next = { ...next, pendingKey };
    open.current = next;
    typed.current = next?.initial ?? "";
    attached.current = next?.images ?? [];
    if (!next) focused.current = false;
    setDraft(next);
  }, [pendingKey]);

  // Leaving typed text unsent asks first when `confirmClose`; nothing else moves the box meanwhile.
  const request = useCallback(
    (next: SelectionDraft | null, submitted = false) => {
      if (pending.current) return;
      const current = open.current;
      // An instruction reopened for editing and left as it was closes without asking.
      const untouched = current?.editLabel !== undefined && typed.current === (current.initial ?? "");
      if (confirmClose && !submitted && current && !untouched && (typed.current.trim() || attached.current.length)) {
        pending.current = { next };
        setClosing(true);
        return;
      }
      replace(next, submitted);
    },
    [confirmClose, replace],
  );
  const settleClose = useCallback(
    (confirmed: boolean) => {
      const waiting = pending.current;
      if (!waiting) return;
      if (confirmed) return replace(waiting.next);
      pending.current = null;
      setClosing(false);
    },
    [replace],
  );

  useEffect(
    () =>
      watchSelection(container.current, (selection) => {
        if (focused.current || open.current?.held) return;
        if (!selection && !open.current) return;
        request(selection ? { id: ++count.current, ...selection } : null);
      }),
    [container, request],
  );
  const painter = useRef<TempPainter | null>(null);
  useEffect(() => {
    painter.current = paintTempNotes(container.current, (tempId, selection) => {
      const note = tempRef.current.find(tempId);
      if (note) replace({ id: ++count.current, ...selection, initial: note.input, images: note.images, tempId, struck: note.struck });
    });
    return () => {
      painter.current?.dispose();
      painter.current = null;
    };
  }, [container, replace]);
  useEffect(() => {
    painter.current?.set(tempNotes.notes);
  }, [tempNotes.notes]);
  // A passage asked about shows highlighted from the moment it is asked, until its answer is in.
  const pendingPassages = usePendingPassages(pendingKey);
  const pendingPainter = useRef<PendingPainter | null>(null);
  useEffect(() => {
    pendingPainter.current = paintPending(container.current);
    return () => {
      pendingPainter.current?.dispose();
      pendingPainter.current = null;
    };
  }, [container]);
  useEffect(() => {
    pendingPainter.current?.set(pendingPassages);
  }, [pendingPassages]);
  // Leaving the view keeps what was typed too.
  useEffect(() => () => replace(null), [replace]);
  useEffect(() => (draft ? holdHighlight(draft.range) : undefined), [draft]);
  const close = useCallback((submitted?: boolean) => request(null, submitted === true), [request]);
  const discard = useCallback(() => replace(null), [replace]);
  const openDraft = useCallback(
    (selection: Omit<SelectionDraft, "id">) => replace({ id: ++count.current, ...selection }),
    [replace],
  );
  const strike = useCallback(
    (struck: boolean) => {
      const current = open.current;
      if (!current || current.editLabel) return;
      open.current = { ...current, struck };
      replace(null);
    },
    [replace],
  );
  return { draft, close, discard, closing, settleClose, focused, typed, attached, open: openDraft, strike };
}

/** Key events from the text field; on web `nativeEvent` is the DOM keyboard event. */
interface KeyEvent {
  nativeEvent: {
    key: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  };
  preventDefault(): void;
}

export function SelectionComposer({
  draft,
  focused,
  typed,
  attached,
  theme,
  containerWidth,
  containerHeight,
  commentLabel = "지시",
  nextMessageToggle = false,
  nextLabel = "다음 메시지",
  onComment,
  onAsk,
  onSession,
  onClose,
  onStrike,
  closing = false,
  onSettleClose,
}: {
  draft: SelectionDraft;
  focused: MutableRefObject<boolean>;
  /** Follows the typed text, so closing the box can keep it as a 임시 각주. */
  typed: MutableRefObject<string>;
  /** Follows the pasted images' stored ids, so closing the box can keep them with the text. */
  attached: MutableRefObject<string[]>;
  theme: Theme;
  containerWidth: number;
  containerHeight: number;
  /** What a saved comment is called: "지시". */
  commentLabel?: string;
  /**
   * With a comment that goes out with the next message (an instruction): shows the toggle that
   * holds it back, passed to `onComment` as `excluded`.
   */
  nextMessageToggle?: boolean;
  /** What the instruction goes out with: "다음 메시지" in a conversation, "다음 질문" on a document. */
  nextLabel?: string;
  /**
   * Saves the typed text and pasted images (stored ids) as a comment; resolves true when saved.
   * Absent where there are no comments.
   */
  onComment?: (text: string, options: { excluded: boolean; images: string[] }) => Promise<boolean>;
  /**
   * Asks the AI; `text` is the typed request or question, if any; `images` the pasted ones.
   * Returns the request, while which the passage shows as pending; nothing when none started.
   */
  onAsk: (mode: AskMode, text: string | undefined, images: string[]) => Promise<unknown> | void;
  /**
   * Hands the passage and the typed text to an agent session (세션): the view's current one, or a
   * new one when `fresh` (the default; Shift+click turns it off). Resolves true when the box can close. Absent where there
   * are no sessions.
   */
  onSession?: (text: string, options: { fresh: boolean }) => Promise<boolean> | boolean;
  /** Closes the box; `submitted` once its text was sent. */
  onClose: (submitted?: boolean) => void;
  /**
   * Strikes the passage out (Ctrl+Shift+S with nothing typed) or releases it, closing the box.
   * Absent where struck passages are not kept.
   */
  onStrike?: (struck: boolean) => void;
  /** Whether closing waits for the reader to confirm dropping the typed text. */
  closing?: boolean;
  /** The reader's answer to `closing`. */
  onSettleClose?: (confirmed: boolean) => void;
}) {
  const bar = useRef<View>(null);
  const input = useRef<NativeTextInput>(null);
  const toast = useToast();
  const [text, setText] = useState(draft.initial ?? "");
  const [saving, setSaving] = useState(false);
  const [excluded, setExcluded] = useState(draft.excluded ?? false);
  const [layout, setLayout] = useState({ width: 0, height: 0 });
  const height = layout.height;
  const [size, setSize] = useState(composerSize);
  const resizeStart = useRef<{ x: number; y: number; width: number; height: number } | null>(null);
  useEffect(() => {
    setText(draft.initial ?? "");
    setExcluded(draft.excluded ?? false);
  }, [draft.id, draft.initial, draft.excluded]);
  const edit = (next: string) => {
    typed.current = next;
    setText(next);
  };
  // Text the box opens with (an instruction being edited, a 임시 각주) gets the caret after it,
  // and two lines of height when it takes two or more.
  const [startLines, setStartLines] = useState(1);
  useEffect(() => {
    setStartLines(1);
    if (!draft.initial) return;
    const frame = requestAnimationFrame(() =>
      setStartLines(caretToEnd(input.current, LINE_HEIGHT, INPUT_PADDING * 2) >= 2 ? 2 : 1),
    );
    return () => cancelAnimationFrame(frame);
  }, [draft.id, draft.initial]);
  const attachments = useImageAttachments(draft.images, draft.id, (ids) => {
    attached.current = ids;
  });
  const [needsQuestion, setNeedsQuestion] = useState(false);
  useEffect(() => setNeedsQuestion(false), [draft.id]);
  // Pasting an image into the text field attaches it.
  const { listen } = attachments;
  useEffect(() => listen(input.current), [draft.id, listen]);
  // Clearing the text and images before closing drops the 임시 각주.
  const removeTemp = () => {
    edit("");
    attached.current = [];
    onClose();
  };
  // Pressing a button must not blur the text field first.
  useEffect(() => keepSelectionOnPress(bar.current), [draft.id]);
  // Ctrl+Tab flips whether the instruction goes out with the next message.
  const hasToggle = !!onComment && nextMessageToggle;
  useEffect(
    () => (hasToggle ? watchCtrlTab(bar.current, () => setExcluded((value) => !value)) : undefined),
    [draft.id, hasToggle],
  );

  /** Whether the pasted images are all stored; until then nothing is sent. */
  const imagesReady = () => {
    if (!attachments.uploading) return true;
    toast.show("이미지를 올리는 중입니다. 잠시 후 다시 보내세요.");
    return false;
  };

  // An empty comment is allowed: it only points the agent at the passage.
  const save = async () => {
    const comment = text.trim();
    if (saving || !onComment || !imagesReady()) return;
    setSaving(true);
    try {
      if (await onComment(comment, { excluded, images: attachments.ids })) onClose(true);
      else draft.held = true;
    } finally {
      setSaving(false);
    }
  };

  const session = async (fresh: boolean) => {
    if (saving || !onSession) return;
    setSaving(true);
    try {
      if (await onSession(text.trim(), { fresh })) onClose(true);
    } finally {
      setSaving(false);
    }
  };

  const ask = (mode: AskMode) => {
    if (!imagesReady()) return;
    const typedText = text.trim() || undefined;
    // A question with images but no words has nothing to ask yet; the question dialog would drop them.
    if (mode === "question" && !typedText && attachments.ids.length > 0) {
      setNeedsQuestion(true);
      input.current?.focus();
      return;
    }
    takeAnnouncedRequest();
    const request = onAsk(mode, typedText, attachments.ids);
    const open = takeAnnouncedRequest();
    if (request && draft.pendingKey) {
      trackPending(draft.pendingKey, { text: draft.text, hint: keptLength(draft.prefix), ...(open ? { open } : {}) }, request);
    }
    onClose(true);
  };

  const copySelection = async () => {
    try {
      await copyText(draft.text);
      // The box and the selection stay, so the passage can still be asked about.
      toast.show("선택한 부분을 복사했습니다.", { variant: "success" });
    } catch {
      toast.error("복사하지 못했습니다.");
    }
  };

  const onKeyPress = (event: KeyEvent) => {
    const { key, shiftKey, ctrlKey, metaKey, isComposing, keyCode } = event.nativeEvent;
    const mod = ctrlKey || metaKey;
    // Enter while an IME is composing (Korean, Japanese, …) only finishes the character.
    if (key === "Enter" && !shiftKey && !isComposing && keyCode !== 229) {
      event.preventDefault();
      if (!mod && onComment) void save();
      else if (text.trim()) ask("question");
      else ask("term");
    } else if (mod && shiftKey && key.toLowerCase() === "s" && !text && attachments.ids.length === 0 && onStrike && !draft.editLabel) {
      event.preventDefault();
      onStrike(true);
    } else if (mod && key.toLowerCase() === "c" && !text) {
      // Nothing to copy in the empty field: copy the selected passage instead.
      event.preventDefault();
      void copySelection();
    } else if (key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (key === "Tab") {
      // paseo-textarea indents; a Tab it leaves (Shift+Tab with no indent) must not move focus
      // out of the box, which would close it.
      event.preventDefault();
    }
  };

  // Open below the pointer; when that would leave the container (a chat row clips its
  // content), open above it instead, whichever side has more room.
  const spaceBelow = containerHeight - draft.top;
  // Opening above keeps clear of the selected line too, when its top is known.
  const pointer = draft.lineTop ?? draft.top - POINTER_GAP;
  const above = containerHeight > 0 && height > spaceBelow && pointer > spaceBelow;
  const top = above ? Math.max(0, pointer - 8 - height) : draft.top;
  const width = size?.width ?? BAR_WIDTH;
  const left = Math.max(0, Math.min(draft.left, containerWidth - width));

  // The corner grip: dragging it sizes the box, which keeps that size until resized again.
  const grip = {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => true,
    onResponderTerminationRequest: () => false,
    onResponderGrant: (event: GestureResponderEvent) => {
      const { pageX, pageY } = event.nativeEvent;
      resizeStart.current = { x: pageX, y: pageY, width: layout.width || width, height: layout.height };
    },
    onResponderMove: (event: GestureResponderEvent) => {
      const start = resizeStart.current;
      if (!start) return;
      const { pageX, pageY } = event.nativeEvent;
      const next = {
        width: Math.max(MIN_WIDTH, Math.min(start.width + pageX - start.x, containerWidth > 0 ? containerWidth - left : Infinity)),
        height: Math.max(MIN_HEIGHT, start.height + pageY - start.y),
      };
      composerSize = next;
      setSize(next);
    },
    onResponderRelease: () => {
      resizeStart.current = null;
      input.current?.focus();
    },
  };

  const styles = useMemo(
    () => ({
      bar: {
        position: "absolute" as const,
        zIndex: 5,
        maxWidth: "100%" as const,
        gap: 6,
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        shadowColor: "#000",
        shadowOpacity: 0.18,
        shadowRadius: 10,
        shadowOffset: { width: 0, height: 3 },
      },
      input: {
        color: theme.colors.foreground,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: INPUT_PADDING,
        lineHeight: LINE_HEIGHT,
        textAlignVertical: "top" as const,
      },
      row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      gripArea: { position: "absolute" as const, right: 0, bottom: 0, width: 16, height: 16, cursor: "nwse-resize", userSelect: "none" } as unknown as ViewStyle,
      grip: {
        position: "absolute" as const,
        right: 3,
        bottom: 3,
        width: 9,
        height: 9,
        borderRightWidth: 2,
        borderBottomWidth: 2,
        borderBottomRightRadius: 3,
        borderColor: theme.colors.foregroundMuted,
      },
    }),
    [theme],
  );

  const inputHeight = Math.min(MAX_INPUT_HEIGHT, Math.max(text.split("\n").length, startLines) * LINE_HEIGHT + 14);
  return (
    <View
      ref={bar}
      style={[styles.bar, { top, left, width, opacity: height > 0 ? 1 : 0 }, size ? { height: size.height } : null]}
      onLayout={(event) => setLayout({ width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height })}
    >
      <TextInput
        ref={input}
        key={draft.id}
        autoFocus
        multiline
        {...textareaKeys}
        value={text}
        editable={!saving}
        onChangeText={edit}
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
        }}
        onKeyPress={(event) => onKeyPress(event as unknown as KeyEvent)}
        placeholder={
          needsQuestion
            ? "질문을 입력하세요"
            : draft.editLabel
              ? `${commentLabel} 수정 (이미지 붙여넣기 가능)`
              : "내용 입력 (이미지 붙여넣기 가능)"
        }
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel={`${commentLabel}, 또는 설명 요청이나 질문 내용`}
        style={[styles.input, size ? { flex: 1 } : { height: inputHeight }]}
      />
      <ImageStrip images={attachments.images} theme={theme} onRemove={attachments.remove} />
      <View style={styles.row}>
        {COMPOSER_ACTIONS.map((action) => (
          <IconButton
            key={action.mode}
            icon={action.icon}
            label={action.mode === "auto" ? `${action.tip} (${onComment ? "Ctrl+Enter" : "Enter"})` : action.tip}
            theme={theme}
            align="left"
            filled
            onPress={() => ask(action.mode === "auto" ? (text.trim() ? "question" : "term") : action.mode)}
          />
        ))}
        <View style={{ flex: 1 }} />
        {onComment && nextMessageToggle ? (
          <IconButton
            icon={excluded ? "Ban" : "Send"}
            label={
              excluded
                ? `${nextLabel}에서 제외: 이 ${commentLabel}는 보내지 않는다. 누르면 포함 (Ctrl+Tab)`
                : `${nextLabel}에 포함: 이 ${commentLabel}를 ${nextLabel}에 붙여 보낸다. 누르면 제외 (Ctrl+Tab)`
            }
            theme={theme}
            align="left"
            color={excluded ? theme.colors.foregroundMuted : theme.colors.accent}
            onPress={() => {
              setExcluded((value) => !value);
              input.current?.focus();
            }}
          />
        ) : null}
        {onComment ? (
          <IconButton
            icon="PenLine"
            label={`${commentLabel}: 입력한 내용을 이 구절에 남긴다. 비어 있으면 구절만 남긴다. AI에게 묻지 않는다 (Enter)`}
            theme={theme}
            align="left"
            filled
            onPress={() => void save()}
          />
        ) : null}
        {onSession && !draft.editLabel ? (
          <IconButton
            icon="MessageSquarePlus"
            label="세션: 이 구절과 입력한 내용을 새 세션 에이전트에게 보낸다. Shift+클릭: 여기서 마지막으로 만든 세션 에이전트에게 보낸다(없거나 사라졌으면 새로 만든다). 구절에 세션 항목이 남고, 누르면 그 세션으로 이동한다"
            theme={theme}
            align="left"
            filled
            onPress={(event) => void session(!shiftHeld(event))}
          />
        ) : null}
        {draft.struck && onStrike ? (
          <IconButton
            icon="Strikethrough"
            label="취소선 해제: 눌러서 이 구절의 취소선과 투명화를 해제한다"
            theme={theme}
            align="left"
            color={theme.colors.accent}
            onPress={() => onStrike(false)}
          />
        ) : null}
        {draft.tempId ? (
          <IconButton
            icon="Trash2"
            label="임시 각주 삭제: 입력해 둔 내용을 지우고 닫는다"
            theme={theme}
            align="left"
            onPress={removeTemp}
          />
        ) : null}
      </View>
      <View accessibilityLabel="크기 조절" style={styles.gripArea} {...grip}>
        <View style={styles.grip} />
      </View>
      {onSettleClose ? (
        <ConfirmCloseModal
          open={closing}
          theme={theme}
          onAnswer={(confirmed) => {
            onSettleClose(confirmed);
            // Staying open returns to the text.
            if (!confirmed) input.current?.focus();
          }}
        />
      ) : null}
    </View>
  );
}

/** Asks whether to close the box and drop what was typed; dismissing it keeps the box. */
function ConfirmCloseModal({
  open,
  theme,
  onAnswer,
}: {
  open: boolean;
  theme: Theme;
  onAnswer: (confirmed: boolean) => void;
}) {
  const styles = useMemo(
    () => ({
      muted: { color: theme.colors.foregroundMuted },
      buttons: { flexDirection: "row" as const, justifyContent: "flex-end" as const, alignItems: "center" as const, gap: 16 },
      danger: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 6, backgroundColor: theme.colors.statusDanger },
      dangerLabel: { color: "#ffffff" },
    }),
    [theme],
  );
  return (
    <Modal title="입력 칸 닫기" open={open} onOpenChange={(next) => !next && onAnswer(false)}>
      <Modal.Content>
        <Text style={styles.muted}>입력한 내용이 있습니다. 닫으면 입력한 내용은 사라집니다. 닫을까요?</Text>
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={() => onAnswer(false)}>
            <Text style={styles.muted}>취소</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => onAnswer(true)} style={styles.danger}>
            <Text style={styles.dangerLabel}>닫기</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
