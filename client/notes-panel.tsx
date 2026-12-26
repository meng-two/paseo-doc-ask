import { type PluginWorkspacePanelProps, useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, type NativeScrollEvent, type NativeSyntheticEvent, Pressable, ScrollView, Text, View } from "react-native";
import { IconButton, type PressState, Tooltip } from "./controls";
import { bookmarkOnly, onBookmarkOnlyChange, setBookmarkOnly } from "./bookmark-mode";
import { copyElementId, type FootnoteInstructions, hasAnswer, NoteDetail, PromptModal } from "./doc-ask-panel";
import { openBookmarksPanel } from "./host";
import { ModelPopover } from "./model-popover";
import { showAgentTab } from "./session";
import { KIND_ICON, KIND_LABEL } from "./note-title";
import { type NotesSnapshot, useFollowUpFocus, useNotes } from "./notes-store";
import { markRead, pendingRow, UNREAD_COLOR, usePendingRequests, useRevealTarget, useUnread } from "./request-status";
import { SessionsPopover, useWorkspaceSessions } from "./sessions-popover";
import {
  defaultModelConfig,
  explainCancelRpc,
  explainSessionRpc,
  modelSettings,
  promptSettings,
  resetRpc,
} from "../shared/explain";
import { directoryOf } from "../shared/links";
import { mixNotes, notesListSettings, separateNotes } from "../shared/notes-list";
import { directiveNumbers, type Footnote, type NoteKind, plainLine, splitFollowUps, splitTitle } from "../shared/markdown";

/** Height of the footnote list: about eight one-line rows. */
const LIST_HEIGHT = 240;
/** The list height the reader dragged to, kept across reloads (web). */
const LIST_HEIGHT_KEY = "paseo-doc-ask:list-height";
const MIN_LIST_HEIGHT = 60;

type PointerListener = (event: { clientY: number }) => void;
/** The browser globals the resizer uses; this project builds without the DOM types. */
const web = globalThis as unknown as {
  localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  innerHeight: number;
  addEventListener(type: string, listener: PointerListener): void;
  removeEventListener(type: string, listener: PointerListener): void;
  document: { body: { style: { cursor: string } } };
};

function savedListHeight(): number {
  const stored = Number(web.localStorage?.getItem(LIST_HEIGHT_KEY));
  return Number.isFinite(stored) && stored >= MIN_LIST_HEIGHT ? stored : LIST_HEIGHT;
}

/**
 * A bar between the list and the detail: dragging it sets the list's height (web only). Releasing
 * saves it.
 */
function ListResizer({ height, onChange, color }: { height: number; onChange: (height: number) => void; color: string }) {
  const [hovered, setHovered] = useState(false);
  const start = (event: { clientY: number; preventDefault: () => void }) => {
    event.preventDefault();
    const from = event.clientY;
    const initial = height;
    let latest = initial;
    const move = (e: { clientY: number }) => {
      const max = Math.max(MIN_LIST_HEIGHT, web.innerHeight - 160);
      latest = Math.min(max, Math.max(MIN_LIST_HEIGHT, initial + e.clientY - from));
      onChange(latest);
    };
    const up = () => {
      web.removeEventListener("pointermove", move);
      web.removeEventListener("pointerup", up);
      web.document.body.style.cursor = "";
      web.localStorage?.setItem(LIST_HEIGHT_KEY, String(Math.round(latest)));
    };
    web.document.body.style.cursor = "row-resize";
    web.addEventListener("pointermove", move);
    web.addEventListener("pointerup", up);
  };
  return (
    <View
      accessibilityLabel="목록 높이 조절"
      {...({
        onPointerDown: start,
        onPointerEnter: () => setHovered(true),
        onPointerLeave: () => setHovered(false),
        onDoubleClick: () => {
          onChange(LIST_HEIGHT);
          web.localStorage?.removeItem(LIST_HEIGHT_KEY);
        },
      } as object)}
      style={{ height: 6, marginTop: -3, marginBottom: -3, zIndex: 1, cursor: "row-resize", justifyContent: "center" } as object}
    >
      <View style={{ height: 2, backgroundColor: hovered ? color : "transparent" }} />
    </View>
  );
}
/** How long the context-clear button waits for its second press. */
const RESET_ARM_MS = 3000;

/**
 * The side "주석" panel: the open footnote of the document viewer last used, and that document's
 * footnote list. Selecting a footnote in the list jumps to it in the document.
 */
export function NotesPanel({ theme, layout, workspaceId, navigation }: PluginWorkspacePanelProps) {
  const notes = useNotes();
  const pad = layout.compact ? 12 : 14;
  // Opening a note (from the list or its passage in a tab) puts the cursor in its follow-up field.
  const focusRequest = useFollowUpFocus();
  // Each document or agent tab keeps its own list scroll position, and each footnote (질문,
  // 지시, …) opened below it its own detail position, in memory only.
  const scrollKey = notes && notes.workspaceId === workspaceId ? `${workspaceId}
${notes.path}` : null;
  const list = useRememberedScroll(scrollKey && `${scrollKey}
list`);
  const detail = useRememberedScroll(scrollKey && `${scrollKey}
detail
${notes?.message?.note ?? ""}`);
  const root = useWorkspace(workspaceId, (workspace) => workspace.directory);
  // A question being answered can be canceled, or its explainer session opened to watch it.
  const toast = useToast();
  const [listHeight, setListHeight] = useState(savedListHeight);
  // List rows by label, so the open footnote's status bar can scroll its row into view.
  const rowViews = useRef(new Map<string, View>());
  const onlyBookmarks = useSyncExternalStore(onBookmarkOnlyChange, () =>
    notes ? bookmarkOnly(notes.path) : false,
  );
  const listSettings = useSettings(notesListSettings);
  const { mixed, descending } = listSettings.status === "ready" ? listSettings.values : { mixed: false, descending: false };
  const saveList = async (patch: { mixed?: boolean; descending?: boolean }) => {
    if (listSettings.status !== "ready" || listSettings.saving) return;
    const saved = await listSettings.save({ mixed, descending, ...patch }, listSettings.revision);
    if (!saved) toast.error("목록 표시 설정을 저장하지 못했습니다. 다시 시도해 주세요.");
  };
  const cancel = useRpc(explainCancelRpc);
  const findSession = useRpc(explainSessionRpc);
  const pendingRequest = notes?.message?.kind === "pending" ? notes.message.requestId : undefined;
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const sessionsTriggerRef = useRef<View>(null);
  const modelTriggerRef = useRef<View>(null);
  useEffect(() => {
    setSessionsOpen(false);
    setModelOpen(false);
  }, [workspaceId]);
  const closeSessions = useCallback(() => setSessionsOpen(false), []);
  const closeModel = useCallback(() => setModelOpen(false), []);
  const toggleSessions = useCallback(() => {
    setModelOpen(false);
    setSessionsOpen((open) => !open);
  }, []);
  const toggleModel = useCallback(() => {
    setSessionsOpen(false);
    setModelOpen((open) => !open);
  }, []);
  const sessionsQuery = useWorkspaceSessions(workspaceId, sessionsOpen);
  const refetchSessions = sessionsQuery.refetch;
  useEffect(() => {
    if (sessionsOpen) void refetchSessions();
  }, [sessionsOpen, refetchSessions]);
  const pendingSessionQuery = useQuery({
    queryKey: ["doc-ask", "pending-session", pendingRequest ?? ""],
    enabled: Boolean(pendingRequest),
    refetchInterval: (query) => (query.state.data?.agentId ? false : 1000),
    queryFn: () => findSession({ requestId: pendingRequest! }),
  });
  const currentMessage = notes && notes.workspaceId === workspaceId ? notes.message : null;
  // Questions still being answered show as rows with a spinner; answers not yet read get a green
  // dot, until their footnote is shown here.
  const source = notes && notes.workspaceId === workspaceId ? notes.path : undefined;
  const pendingRequests = usePendingRequests(source);
  const unread = useUnread(source);
  const shownNote = currentMessage && currentMessage.kind !== "pending" ? currentMessage.note : undefined;
  useEffect(() => {
    if (source && shownNote !== undefined && unread.has(shownNote)) markRead(source, shownNote);
  }, [source, shownNote, unread]);
  // A question asked, and then its answer, scroll the list to their row.
  const revealTarget = useRevealTarget(source);
  const revealedSeq = useRef(revealTarget?.seq ?? 0);
  useEffect(() => {
    if (!revealTarget || revealTarget.seq <= revealedSeq.current) return;
    const element = rowViews.current.get(revealTarget.row) as unknown as
      | { scrollIntoView?: (options: object) => void }
      | undefined;
    // The answer's row appears once the notes reload; try again then.
    if (!element) return;
    revealedSeq.current = revealTarget.seq;
    element.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [revealTarget, notes?.notes, pendingRequests]);
  const currentOpenNote =
    currentMessage?.note === undefined || !notes || notes.workspaceId !== workspaceId
      ? undefined
      : notes.notes.find((n) => n.label === currentMessage.note);
  const activeIsPending = Boolean(pendingRequest);
  const activeSessionId = pendingRequest
    ? (pendingSessionQuery.data?.agentId ?? null)
    : !currentOpenNote?.meta.comment
      ? (currentOpenNote?.meta.session ?? currentMessage?.agentId ?? null)
      : null;
  const sessions = sessionsQuery.data ?? [];
  const hasRunningSession = sessions.some((session) => session.status === "running");
  const failedWith = (what: string, cause: unknown) =>
    toast.error(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
  const cancelRequest = async (requestId: string) => {
    try {
      const { canceled } = await cancel({ requestId });
      if (!canceled) toast.show("이미 끝난 질문입니다.");
    } catch (cause) {
      failedWith("질문을 취소하지 못했습니다", cause);
    }
  };
  const openSession = async (requestId: string) => {
    try {
      const { agentId } = await findSession({ requestId });
      if (agentId) navigation?.openAgent({ agentId });
      else toast.show("아직 비어 있는 해설 세션을 기다리는 중입니다.");
    } catch (cause) {
      failedWith("세션을 열지 못했습니다", cause);
    }
  };
  // A relative image path is read against the document's folder, then the workspace's.
  const documentPath = notes?.path.startsWith("agent:") ? null : (notes?.path ?? null);
  const imageBases = useMemo(
    () => [...(documentPath ? [directoryOf(documentPath)] : []), ...(root ? [root] : [])],
    [documentPath, root],
  );
  const styles = useMemo(
    () => ({
      screen: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
      empty: { padding: pad, gap: 8 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 },
      /** A header bar like Paseo's panel headers: the document name over a bottom border. */
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: pad,
        height: 36,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      document: { flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 13 },
      /** The footnote list keeps one height, scrolling inside, so the detail below stays put. */
      list: {
        height: LIST_HEIGHT,
        flexGrow: 0,
        flexShrink: 0,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      listContent: { paddingVertical: 4 },
      section: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: pad,
        paddingTop: 8,
        paddingBottom: 4,
      },
      sectionLabel: { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" as const },
      sectionCount: { color: theme.colors.foregroundMuted, fontSize: 12, opacity: 0.7 },
      listEmpty: { color: theme.colors.foregroundMuted, fontSize: 13, paddingHorizontal: pad, paddingVertical: 6 },
      text: { color: theme.colors.foreground, fontSize: 13 },
      counts: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, paddingTop: 2 },
      count: { flexDirection: "row" as const, alignItems: "center" as const, gap: 2 },
      countText: { fontSize: 11, fontVariant: ["tabular-nums" as const] },
      row: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 8,
        paddingHorizontal: pad,
        paddingVertical: 5,
      },
      body: { flex: 1, minWidth: 0, gap: 2 },
      memo: { color: theme.colors.foregroundMuted, fontSize: 12 },
      unread: { width: 8, height: 8, borderRadius: 4, backgroundColor: UNREAD_COLOR, marginTop: 6 },
      detailScroll: { flex: 1, minHeight: 0 },
      detail: { padding: pad },
    }),
    [theme, pad],
  );

  // An AI footnote of an agent conversation takes instructions on its passages.
  const instructions = useMemo((): FootnoteInstructions | undefined => {
    const { addComment, editComment, commentText, removeComment } = notes?.actions ?? {};
    const label = notes?.message?.note;
    const opened = label === undefined ? undefined : notes?.notes.find((n) => n.label === label);
    if (!addComment || !editComment || !commentText || !removeComment || !opened || opened.meta.comment) return undefined;
    return {
      notes: notes?.notes.filter((n) => n.meta.footnote?.label === opened.label) ?? [],
      add: addComment,
      edit: editComment,
      text: commentText,
      remove: removeComment,
    };
  }, [notes]);

  if (!notes || notes.workspaceId !== workspaceId) {
    return (
      <View style={styles.screen}>
        <View style={styles.empty}>
          <Text style={styles.muted}>
            문서 질문 패널로 연 문서나, AI 답변에 각주를 단 대화가 여기에 표시됩니다.
          </Text>
        </View>
      </View>
    );
  }

  const { message, actions, Dialogs } = notes;
  const openNote = message?.note === undefined ? undefined : notes.notes.find((n) => n.label === message.note);
  // The reader's own instructions are listed apart, on an agent answer and on a document alike.
  const chat = notes.path.startsWith("agent:");
  const ownLabel = "지시";
  // What an instruction goes out with: the next message, or on a document the next question.
  const next = chat ? "다음 메시지" : "다음 질문";
  // The star switch shows only bookmarked items of this document or conversation.
  const shown = onlyBookmarks ? notes.notes.filter((note) => note.meta.bookmark) : notes.notes;
  const { footnotes, own } = separateNotes(shown, descending);
  const numbers = directiveNumbers(notes.notes);

  // A sent instruction is struck through instead of labelled.
  const struck = { color: theme.colors.foregroundMuted, textDecorationLine: "line-through" as const };

  // How many instructions each footnote carries on its passages.
  const instructionCounts = new Map<string, number>();
  for (const n of notes.notes) {
    const on = n.meta.comment ? n.meta.footnote?.label : undefined;
    if (on) instructionCounts.set(on, (instructionCounts.get(on) ?? 0) + 1);
  }
  /** Small counts at a row's right: questions (its own plus follow-ups) from 2, instructions from 1. */
  const counts = (note: Footnote) => {
    const questions = splitFollowUps(note.content).length;
    const instructions = instructionCounts.get(note.label) ?? 0;
    if (questions < 2 && instructions === 0) return null;
    const badge = (icon: string, count: number, color: string, label: string) => (
      <View accessibilityLabel={label} style={styles.count}>
        <Icon name={icon as "Star"} size={11} color={color} />
        <Text style={[styles.countText, { color }]}>{count}</Text>
      </View>
    );
    return (
      <View style={styles.counts}>
        {questions >= 2
          ? badge("MessageCircleQuestion", questions, theme.colors.foregroundMuted, `질문 ${questions}개`)
          : null}
        {instructions > 0 ? badge("MessageSquareQuote", instructions, theme.colors.accent, `지시 ${instructions}개`) : null}
      </View>
    );
  };

  const followUpPending = new Set(pendingRequests.flatMap((request) => (request.note ? [request.note] : [])));
  const newPending = pendingRequests.filter((request) => !request.note);

  const revealRow = (label: string) => {
    const element = rowViews.current.get(label) as unknown as
      | { scrollIntoView?: (options: object) => void; focus?: () => void }
      | undefined;
    element?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    element?.focus?.();
  };

  const row = (note: Footnote) => {
    const [title = "", ...rest] = note.content.split("\n");
    // An instruction shows no number in the answer: list it by its text, then its passage.
    const instruction = note.meta.comment === true;
    const sent = instruction && note.meta.sent === true;
    const active = note.label === message?.note;
    // A 세션 item opens its agent; its own button opens it here instead.
    const sessionAgent = note.meta.agent;
    return (
      <Pressable
        key={note.label}
        ref={(view: View | null) => {
          if (view) rowViews.current.set(note.label, view);
          else rowViews.current.delete(note.label);
        }}
        accessibilityRole="button"
        accessibilityLabel={
          sessionAgent ? "세션으로 이동" : instruction ? (sent ? "보낸 지시로 이동" : "지시로 이동") : `각주 ${note.number}로 이동`
        }
        style={({ pressed, hovered }: PressState) => [
          styles.row,
          {
            backgroundColor:
              active || pressed ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
          },
        ]}
        // Right-clicking copies the item's id.
        {...({
          onContextMenu: (event: { preventDefault: () => void }) => {
            event.preventDefault();
            copyElementId(note.label, toast);
          },
        } as object)}
        // Clicking the open item again closes it.
        onPress={() => {
          if (sessionAgent) return showAgentTab(workspaceId, sessionAgent);
          if (active) return actions.closeMessage();
          actions.openNote(note.label);
        }}
      >
        <NumberPill
          kind={instruction ? "지시" : (splitTitle(title)?.kind ?? null)}
          number={instruction ? numbers.get(note.label) : note.number}
          instruction={instruction}
          sent={sent}
          theme={theme}
          onPress={instruction && actions.toggleSent ? () => actions.toggleSent?.(note.label) : undefined}
        />
        <View style={styles.body}>
          {instruction ? (
            <>
              <Text style={[styles.text, sent && struck]} numberOfLines={2}>
                {rest.join(" ").trim()}
              </Text>
              <Text style={[styles.memo, sent && struck]} numberOfLines={1}>
                {note.meta.footnote ? `각주(${note.meta.footnote.title}) 중 ` : ""}“
                {note.meta.footnote?.quote ?? note.meta.anchor?.quote ?? note.passage ?? title.replace(/\*\*/g, "")}”
              </Text>
              {note.meta.answers?.length ? (
                <Text style={styles.memo} numberOfLines={1}>
                  ↳ 답변 {note.meta.answers.length}개 연결됨
                </Text>
              ) : null}
            </>
          ) : (
            <>
              <ListTitle title={title} theme={theme} />
              {shownPassage(note, title) ? (
                // The dragged passage.
                <Text style={styles.memo} numberOfLines={1} ellipsizeMode="tail">
                  {shownPassage(note, title)}
                </Text>
              ) : null}
            </>
          )}
          {note.meta.memo ? (
            <Text style={styles.memo} numberOfLines={2}>
              메모: {note.meta.memo}
            </Text>
          ) : null}
        </View>
        {instruction && !note.meta.sent && actions.toggleExcluded ? (
          <IconButton
            icon={note.meta.excluded ? "Ban" : "Send"}
            label={note.meta.excluded ? `${next}에 포함 (지금: 제외)` : `${next}에서 제외 (지금: 포함)`}
            theme={theme}
            align="right"
            color={note.meta.excluded ? theme.colors.foregroundMuted : theme.colors.accent}
            onPress={() => actions.toggleExcluded?.(note.label)}
          />
        ) : null}
        {actions.openAnswer && hasAnswer(note) ? (
          <IconButton
            icon="CornerDownRight"
            label={note.meta.answers?.length ? "답변으로 이동" : "답변으로 이동 (정확한 위치 모름: 그 턴의 마지막 답변)"}
            theme={theme}
            align="right"
            color={note.meta.answers?.length ? theme.colors.accent : undefined}
            onPress={() => actions.openAnswer?.(note.label)}
          />
        ) : null}
        {sessionAgent ? (
          <IconButton
            icon="PanelRightOpen"
            label="이 패널에서 열기: 메모, 북마크, 삭제"
            theme={theme}
            align="right"
            onPress={() => {
              if (active) return actions.closeMessage();
              actions.openNote(note.label);
            }}
          />
        ) : null}
        {sessionAgent ? (
          // Asks first, as 삭제 on an open footnote does; the agent itself is kept.
          <IconButton
            icon="Trash2"
            label="세션 항목 삭제: 구절의 칠과 이 항목을 지운다. 에이전트는 그대로 둔다"
            theme={theme}
            align="right"
            onPress={() => actions.deleteNote(note.label)}
          />
        ) : null}
        {instruction ? null : counts(note)}
        <IconButton
          icon="Star"
          label={note.meta.bookmark ? "북마크 해제" : "북마크"}
          theme={theme}
          align="right"
          color={note.meta.bookmark ? theme.colors.statusWarning : undefined}
          onPress={() => actions.toggleBookmark(note.label)}
        />
        {followUpPending.has(note.label) ? (
          <ActivityIndicator accessibilityLabel="후속 질문 답변 중" size={12} color={theme.colors.foregroundMuted} />
        ) : unread.has(note.label) ? (
          <View accessibilityLabel="읽지 않음" style={styles.unread} />
        ) : null}
      </Pressable>
    );
  };

  /** A question whose answer will be a new footnote: its title with a spinner until it is saved. */
  const pendingRowView = (request: (typeof pendingRequests)[number]) => {
    const key = pendingRow(request);
    return (
      <Pressable
        key={key}
        ref={(view: View | null) => {
          if (view) rowViews.current.set(key, view);
          else rowViews.current.delete(key);
        }}
        accessibilityRole="button"
        accessibilityLabel="답변 중인 질문 보기"
        style={({ pressed, hovered }: PressState) => [
          styles.row,
          { backgroundColor: pressed ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent" },
        ]}
        onPress={() => request.open?.()}
      >
        <NumberPill kind={splitTitle(`**${request.title}**`)?.kind ?? null} pending theme={theme} />
        <View style={styles.body}>
          <ListTitle title={`**${request.title}**`} theme={theme} />
        </View>
      </Pressable>
    );
  };

  // Questions being answered become the newest footnotes, so they stand at that end.
  const pendingViews = newPending.map(pendingRowView);
  const listed = mixed ? mixNotes(shown, chat, descending) : footnotes;

  // The header and the list stay put; only the open note below them scrolls.
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Icon name={chat ? "MessageSquare" : "FileText"} size={14} color={theme.colors.foregroundMuted} />
        <Text style={styles.document} numberOfLines={1}>
          {notes.name}
        </Text>
        <PanelTools
          workspaceId={workspaceId}
          theme={theme}
          commit={notes.commit}
          modelOpen={modelOpen}
          modelTriggerRef={modelTriggerRef}
          onToggleModel={toggleModel}
          sessionsOpen={sessionsOpen}
          sessionsCount={sessions.length}
          hasRunningSession={hasRunningSession}
          sessionsTriggerRef={sessionsTriggerRef}
          onToggleSessions={toggleSessions}
          bookmarkOnly={onlyBookmarks}
          onToggleBookmarkOnly={() => setBookmarkOnly(notes.path, !onlyBookmarks)}
        />
      </View>
      <ScrollView
        ref={list.ref}
        style={[styles.list, { height: listHeight }]}
        contentContainerStyle={styles.listContent}
        nestedScrollEnabled
        onScroll={list.onScroll}
        scrollEventThrottle={100}
        onContentSizeChange={list.onContentSizeChange}
      >
        <View style={styles.section}>
          <Text style={styles.sectionLabel}>각주</Text>
          <Text style={styles.sectionCount}>{footnotes.length}개</Text>
          {mixed ? (
            <>
              <Text style={styles.sectionLabel}>{ownLabel}</Text>
              <Text style={styles.sectionCount}>{own.length}개</Text>
            </>
          ) : null}
          <View style={{ flex: 1 }} />
          <IconButton
            icon={mixed ? "Rows3" : "Rows2"}
            label={mixed ? "각주와 지시를 섞어서 표시 중. 누르면 분리 (모든 목록에 적용)" : "각주와 지시를 분리해서 표시 중. 누르면 섞기 (모든 목록에 적용)"}
            theme={theme}
            color={mixed ? theme.colors.accent : undefined}
            onPress={() => void saveList({ mixed: !mixed })}
          />
          <IconButton
            icon={descending ? "ArrowDownWideNarrow" : "ArrowUpNarrowWide"}
            label={descending ? "내림차순. 누르면 오름차순 (모든 목록에 적용)" : "오름차순. 누르면 내림차순 (모든 목록에 적용)"}
            theme={theme}
            color={descending ? theme.colors.accent : undefined}
            onPress={() => void saveList({ descending: !descending })}
          />
        </View>
        {descending ? pendingViews : null}
        {listed.length === 0 && newPending.length === 0 ? (
          <Text style={styles.listEmpty}>아직 각주가 없습니다. 텍스트를 선택해 설명이나 질문을 요청하세요.</Text>
        ) : (
          listed.map(row)
        )}
        {descending ? null : pendingViews}
        {!mixed && own.length > 0 ? (
          <>
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>{ownLabel}</Text>
              <Text style={styles.sectionCount}>{own.length}개</Text>
            </View>
            {own.map(row)}
          </>
        ) : null}
      </ScrollView>
      {layout.platform === "web" ? (
        <ListResizer height={listHeight} onChange={setListHeight} color={theme.colors.accent} />
      ) : null}
      {message ? (
        // The status bar and the follow-up field stay put; only the footnote between them scrolls.
        <View style={[styles.detailScroll, styles.detail]}>
          <NoteDetail
            wrapBody={(body) => (
              <ScrollView
                ref={detail.ref}
                style={{ flex: 1, minHeight: 0 }}
                onScroll={detail.onScroll}
                scrollEventThrottle={100}
                // The view stays where it was scrolled while an answer is written and once it is saved.
                onContentSizeChange={() => void detail.onContentSizeChange()}
              >
                {body}
              </ScrollView>
            )}
            onPressHeader={message.note ? () => revealRow(message.note!) : undefined}
            message={message}
            theme={theme}
            note={openNote}
            onAsk={actions.ask}
            source={notes.path}
            onToggleBookmark={actions.toggleBookmark}
            onToggleExcluded={actions.toggleExcluded}
            onEditMemo={actions.editMemo}
            onDelete={actions.deleteNote}
            onRemoveFollowUp={actions.removeFollowUp}
            answerPreview={actions.answerPreview}
            onOpenAnswer={actions.openAnswer}
            imageBases={imageBases}
            focusRequest={focusRequest}
            instructions={instructions}
            onCancel={pendingRequest ? () => void cancelRequest(pendingRequest) : undefined}
            onOpenSession={pendingRequest && navigation ? () => void openSession(pendingRequest) : undefined}
          />
        </View>
      ) : null}
      {Dialogs ? <Dialogs theme={theme} /> : null}
      <ModelPopover
        open={modelOpen}
        workspaceId={workspaceId}
        theme={theme}
        rightOffset={pad}
        triggerRef={modelTriggerRef}
        onClose={closeModel}
        extra={<PromptSettingRow theme={theme} />}
      />
      <SessionsPopover
        open={sessionsOpen}
        workspaceId={workspaceId}
        sessions={sessions}
        isLoading={sessionsQuery.isLoading}
        error={sessionsQuery.error}
        activeSessionId={activeSessionId}
        activeIsPending={activeIsPending}
        canOpenAgent={Boolean(navigation)}
        theme={theme}
        rightOffset={pad}
        triggerRef={sessionsTriggerRef}
        onOpenAgent={(agentId) => navigation?.openAgent({ agentId })}
        onClose={closeSessions}
        extra={<ResetContextRow workspaceId={workspaceId} theme={theme} />}
      />
    </View>
  );
}

/** Scroll offsets of the panel's list and detail, by the tab they belong to. */
/** Scroll offsets by panel and tab, kept for the browser session so a reload keeps them too. */
const SCROLL_KEY = "paseo-doc-ask:panel-scroll";
const scrollStore = (globalThis as unknown as {
  sessionStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}).sessionStorage;
const savedScroll = new Map<string, number>(
  (() => {
    try {
      return JSON.parse(scrollStore?.getItem(SCROLL_KEY) ?? "[]") as [string, number][];
    } catch {
      return [];
    }
  })(),
);
let scrollSaveTimer: ReturnType<typeof setTimeout> | undefined;
function saveScroll(key: string, y: number): void {
  savedScroll.set(key, y);
  if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
  scrollSaveTimer = setTimeout(() => {
    // Only the newest offsets are kept, so the store stays small.
    const recent = [...savedScroll].slice(-200);
    scrollStore?.setItem(SCROLL_KEY, JSON.stringify(recent));
  }, 300);
}
/** How long after a tab switch a content resize may still move the view to the saved offset. */
const RESTORE_WINDOW_MS = 300;

/**
 * Saves a ScrollView's offset under `key` and puts it back when `key` returns. While the view
 * re-renders for another tab, the browser clamps the offset and reports scrolls; those are not
 * saved until the restore lands.
 */
function useRememberedScroll(key: string | null) {
  const ref = useRef<ScrollView>(null);
  const restoring = useRef(false);
  const restore = () => {
    if (key) ref.current?.scrollTo({ y: savedScroll.get(key) ?? 0, animated: false });
  };
  useLayoutEffect(() => {
    restoring.current = true;
    restore();
    const timer = setTimeout(() => {
      restoring.current = false;
    }, RESTORE_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return {
    ref,
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (key && !restoring.current) {
        // Re-inserted so the newest offsets come last.
        savedScroll.delete(key);
        saveScroll(key, event.nativeEvent.contentOffset.y);
      }
    },
    /** Re-applies a pending restore once the content has laid out. True when it did. */
    onContentSizeChange: (): boolean => {
      if (!restoring.current) return false;
      restoring.current = false;
      restore();
      return true;
    },
  };
}

/** An instruction's number is pink, as its passage is painted; a footnote's is yellow. */
const INSTRUCTION_COLOR = "rgb(232, 72, 150)";

/**
 * A list row's number with its kind's icon, in a pill of one shape and background for all rows;
 * the color tells footnotes and instructions apart. A sent instruction's is faint. With `onPress`
 * (an instruction's), pressing it switches whether the instruction counts as sent.
 */
function NumberPill({
  kind,
  number,
  instruction = false,
  sent = false,
  pending = false,
  theme,
  onPress,
}: {
  kind: NoteKind | null;
  number?: number;
  instruction?: boolean;
  sent?: boolean;
  /** A question still being answered: a spinner in place of the number. */
  pending?: boolean;
  theme: PluginWorkspacePanelProps["theme"];
  onPress?: () => void;
}) {
  const color = instruction ? INSTRUCTION_COLOR : theme.colors.statusWarning;
  const action = sent ? "보냄. 누르면 보내지 않은 것으로 표시" : "누르면 보낸 것으로 표시";
  const label = [kind ? KIND_LABEL[kind] : "각주", ...(onPress ? [action] : [])].join(" · ");
  const pill = (hovered: boolean) => ({
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    gap: 3,
    // Wide enough for two digits, so the titles line up.
    minWidth: 42,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: hovered ? color : theme.colors.border,
    backgroundColor: theme.colors.surface2,
  });
  const inside = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3, opacity: sent ? 0.55 : 1 }}>
      <Icon name={kind ? KIND_ICON[kind] : "StickyNote"} size={12} color={color} />
      {pending ? (
        <ActivityIndicator size={10} color={color} />
      ) : (
        <Text style={{ color, fontSize: 12, lineHeight: 16, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{number ?? "•"}</Text>
      )}
    </View>
  );
  return (
    <Tooltip label={label} theme={theme} align="left">
      {(hover) =>
        onPress ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={sent ? "보내지 않은 것으로 표시" : "보낸 것으로 표시"}
            onPress={() => {
              hover.onHoverOut();
              onPress();
            }}
            onHoverIn={hover.onHoverIn}
            onHoverOut={hover.onHoverOut}
            style={({ hovered }: PressState) => pill(hovered === true)}
          >
            {inside}
          </Pressable>
        ) : (
          // A plain view, not a pressable, so a click still reaches the row around it.
          <View {...({ onPointerEnter: hover.onHoverIn, onPointerLeave: hover.onHoverOut } as object)} style={pill(false)}>
            {inside}
          </View>
        )
      }
    </Tooltip>
  );
}

/** A list row's title: the subject, or the line as written. Its kind is told by the row's pill. */
function ListTitle({ title, theme }: { title: string; theme: PluginWorkspacePanelProps["theme"] }) {
  return (
    <Text style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 19 }} numberOfLines={2}>
      {splitTitle(title)?.subject ?? title.replace(/\*\*/g, "")}
    </Text>
  );
}

/**
 * The side panel's header tools: the workspace's bookmarks, 각주 커밋 for the open document,
 * the prompt sent with every question (marked while one is set), model/effort settings, a
 * 2-press context reset, and the workspace's explainer sessions list.
 */
function PanelTools({
  workspaceId,
  theme,
  commit,
  modelOpen,
  modelTriggerRef,
  onToggleModel,
  sessionsOpen,
  sessionsCount,
  hasRunningSession,
  sessionsTriggerRef,
  onToggleSessions,
  bookmarkOnly,
  onToggleBookmarkOnly,
}: {
  /** Whether the list shows only bookmarked items, and new ones start bookmarked. */
  bookmarkOnly: boolean;
  onToggleBookmarkOnly: () => void;
  workspaceId: string;
  theme: PluginWorkspacePanelProps["theme"];
  commit: NotesSnapshot["commit"];
  modelOpen: boolean;
  modelTriggerRef: RefObject<View | null>;
  onToggleModel: () => void;
  sessionsOpen: boolean;
  sessionsCount: number;
  hasRunningSession: boolean;
  sessionsTriggerRef: RefObject<View | null>;
  onToggleSessions: () => void;
}) {
  const model = useSettings(modelSettings);
  const modelValue = model.status === "ready" ? model.values : defaultModelConfig();
  const modelSummary = `${modelValue.model}${modelValue.thinkingOptionId ? ` · ${modelValue.thinkingOptionId}` : ""}`;

  return (
    <>
      <IconButton
        icon="Star"
        label={
          bookmarkOnly
            ? "북마크만 보는 중 (새 질문·지시는 북마크된 채로 추가). 누르면 모두 보기"
            : "이 목록에서 북마크만 보기 (켜면 새 질문·지시도 북마크된 채로 추가)"
        }
        theme={theme}
        color={bookmarkOnly ? theme.colors.statusWarning : undefined}
        onPress={onToggleBookmarkOnly}
      />
      <IconButton icon="Bookmark" label="워크스페이스 북마크 목록" theme={theme} onPress={() => openBookmarksPanel(workspaceId)} />
      {commit ? (
        <IconButton
          icon="GitCommitHorizontal"
          label={commit.busy ? "각주 커밋 중…" : "이 문서의 각주 변경만 git 커밋"}
          theme={theme}
          color={commit.busy ? theme.colors.accent : undefined}
          onPress={() => {
            if (!commit.busy) commit.run();
          }}
        />
      ) : null}
      <View ref={modelTriggerRef} collapsable={false}>
        <IconButton
          icon="Cpu"
          label={`모델 설정 (해설: ${modelSummary})`}
          theme={theme}
          color={modelOpen ? theme.colors.accent : undefined}
          onPress={onToggleModel}
        />
      </View>
      <View ref={sessionsTriggerRef} collapsable={false}>
        <IconButton
          icon="MessageCircleQuestion"
          label={`이 워크스페이스의 답변용 세션 (${sessionsCount}개)`}
          theme={theme}
          color={sessionsOpen || hasRunningSession ? theme.colors.accent : undefined}
          onPress={onToggleSessions}
        />
        {sessionsCount > 0 ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 4,
              right: 4,
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: hasRunningSession || sessionsOpen ? theme.colors.accent : theme.colors.foregroundMuted,
            }}
          />
        ) : null}
      </View>
    </>
  );
}

/** In the model settings: opens the prompt sent with every question. */
function PromptSettingRow({ theme }: { theme: PluginWorkspacePanelProps["theme"] }) {
  const prompt = useSettings(promptSettings);
  const hasPrompt = prompt.status === "ready" && prompt.values.extraPrompt.trim() !== "";
  const [promptOpen, setPromptOpen] = useState(false);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        onPress={() => setPromptOpen(true)}
        style={({ hovered }: PressState) => [
          {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 6,
        paddingHorizontal: 4,
        borderRadius: 6,
      },
          hovered ? { backgroundColor: theme.colors.surface2 } : null,
        ]}
      >
        <Icon name="ScrollText" size={14} color={hasPrompt ? theme.colors.accent : theme.colors.foregroundMuted} />
        <Text style={{ flex: 1, fontSize: 13, color: theme.colors.foreground }}>함께 보낼 지시 프롬프트</Text>
        <Text style={{ fontSize: 12, color: hasPrompt ? theme.colors.accent : theme.colors.foregroundMuted }}>
          {hasPrompt ? "설정됨" : "없음"}
        </Text>
      </Pressable>
      <PromptModal open={promptOpen} theme={theme} onClose={() => setPromptOpen(false)} />
    </>
  );
}

/** In the sessions list: clears the explainer's context, on a second press. */
function ResetContextRow({ workspaceId, theme }: { workspaceId: string; theme: PluginWorkspacePanelProps["theme"] }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const reset = useRpc(resetRpc);
  const [resetting, setResetting] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);
  useEffect(() => setResetArmed(false), [workspaceId]);
  useEffect(() => {
    if (!resetArmed) return;
    const timer = setTimeout(() => setResetArmed(false), RESET_ARM_MS);
    return () => clearTimeout(timer);
  }, [resetArmed]);

  const resetContext = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      // Runs after any question in flight; the next question starts a fresh session.
      await reset({ workspaceId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["doc-ask", "workspace-sessions", workspaceId] }),
        queryClient.invalidateQueries({ queryKey: ["doc-ask", "sessions"] }),
      ]);
      toast.show("컨텍스트를 지웠습니다. 다음 요청부터 새 세션으로 시작합니다.", { variant: "success" });
    } catch (cause) {
      toast.error(`컨텍스트를 지우지 못했습니다: ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setResetting(false);
    }
  };
  const label = resetting
    ? "컨텍스트 지우는 중…"
    : resetArmed
      ? "한 번 더 누르면 컨텍스트 지우기"
      : "해설 에이전트 컨텍스트 지우기";
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        if (resetting) return;
        if (!resetArmed) {
          setResetArmed(true);
          toast.show("한 번 더 누르면 컨텍스트를 지웁니다.", { variant: "warning", durationMs: RESET_ARM_MS });
          return;
        }
        setResetArmed(false);
        void resetContext();
      }}
      style={({ hovered }: PressState) => [
        {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 6,
        paddingHorizontal: 4,
        borderRadius: 6,
      },
        hovered ? { backgroundColor: theme.colors.surface2 } : null,
      ]}
    >
      <Icon
        name="Eraser"
        size={14}
        color={resetting ? theme.colors.accent : resetArmed ? theme.colors.statusDanger : theme.colors.foregroundMuted}
      />
      <Text style={{ fontSize: 13, color: resetArmed ? theme.colors.statusDanger : theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

/**
 * The dragged passage a list row shows under its title, or null when the title already is that
 * passage, as for a plain 설명: a question is titled by the question instead. A long passage is
 * cut short in the title, so its start is what must match.
 */
function shownPassage(note: Footnote, title: string): string | null {
  const passage = note.passage;
  if (!passage) return null;
  const subject = plainLine(splitTitle(title)?.subject ?? "").replace(/…$/, "");
  return subject && plainLine(passage).startsWith(subject) ? null : passage;
}
