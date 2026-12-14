import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import { explainCancelRpc, explainRpc, explainToEnd, explainWaitRpc } from "../shared/explain";
import {
  findFoldersRpc,
  firstAbsolutePath,
  openWithDefaultAppRpc,
  relativeTo,
  resolveLinksRpc,
  revealInSystemRpc,
} from "../shared/links";
import type { PressState } from "./controls";
import type { Theme } from "./doc-ask-panel";
import { newRequestId, pluginClient } from "./host";
import { keptLength } from "../shared/markdown";
import { passageCorners, type PathMenuTarget, hoistToBody, swallowEscape, watchTextMoves, watchDismiss, watchPathMenu } from "./web";

const MENU_WIDTH = 216;
/** Rough height, to open upward when the menu would not fit below the point. */
const MENU_HEIGHT = 190;

type BasePath = { status: "resolving" } | { status: "found"; path: string } | { status: "missing" };
type AiPath = { status: "idle" } | { status: "running"; requestId: string } | { status: "done"; path: string };

/** Where the menu's text comes from, for the path request and for resolving it. */
export interface PathMenuSource {
  workspaceId: string | null;
  /** The document path, or `agent:<id>` for an agent answer. */
  path: string;
  document: string;
  /** Folders a relative path is tried from, in order, then the workspace `root`. */
  bases: string[];
  root: string;
  /** The view's key for passages pending an answer: a path search in progress shows there. */
  pendingKey?: string;
}

/**
 * Path searches by target, kept outside the menu: closing the menu leaves a search running, and
 * right-clicking the same text again shows where it is.
 */
const searches = new Map<string, AiPath>();
/** Where each search's text is: its view, as shown, and the rendered characters before it. */
const searchTargets = new Map<string, { view: string; text: string; hint: number }>();
const searchListeners = new Set<() => void>();
function setSearch(key: string, value: AiPath) {
  if (value.status === "idle") {
    searches.delete(key);
    searchTargets.delete(key);
  } else searches.set(key, value);
  for (const listener of searchListeners) listener();
}
function useSearch(key: string | null): AiPath {
  return useSyncExternalStore(
    (listener) => {
      searchListeners.add(listener);
      return () => {
        searchListeners.delete(listener);
      };
    },
    () => (key ? (searches.get(key) ?? IDLE) : IDLE),
  );
}
const IDLE: AiPath = { status: "idle" };

/** Whether `text` is an absolute path: a drive, a UNC share, or a Unix root. */
function isAbsolutePath(text: string): boolean {
  return /^([A-Za-z]:[\\/]|\\\\|\/)/.test(text.trim());
}

/** `text` without a trailing line reference such as `:12`, `:12:3` or `#L4-L9`. */
function withoutLines(text: string): string {
  return text.replace(/#L\d+(-L?\d+)?$/, "").replace(/(?<=\D):\d+(:\d+)?$/, "");
}

/**
 * A right-click menu for a selection or an inline code span inside `host`: open the path it names
 * in Paseo or the system, copy it, or first ask the path-search agent for it. Drawn in its own
 * layer, so put it next to `host`, inside a parent `host` lies in.
 */
export function PathMenu({
  host,
  source,
  theme,
}: {
  host: RefObject<unknown>;
  source: PathMenuSource;
  theme: Theme;
}) {
  const layer = useRef<View>(null);
  const menuRef = useRef<View>(null);
  const toast = useToast();
  const findFolders = useRpc(findFoldersRpc);
  const resolveFiles = useRpc(resolveLinksRpc);
  const reveal = useRpc(revealInSystemRpc);
  const openDefault = useRpc(openWithDefaultAppRpc);
  const startExplain = useRpc(explainRpc);
  const waitExplain = useRpc(explainWaitRpc);
  const cancelExplain = useRpc(explainCancelRpc);
  const [target, setTarget] = useState<PathMenuTarget | null>(null);
  const [base, setBase] = useState<BasePath>({ status: "resolving" });
  const sourceRef = useRef(source);
  sourceRef.current = source;
  // The same text at the same place in the same view is the same target.
  const keyOf = (picked: PathMenuTarget) =>
    `${sourceRef.current.pendingKey ?? sourceRef.current.path}|${keptLength(picked.prefix)}|${picked.shown}`;
  const searchKey = target ? keyOf(target) : null;
  const ai = useSearch(searchKey);
  const setAi = (value: AiPath) => searchKey && setSearch(searchKey, value);

  const askRef = useRef<(picked: PathMenuTarget) => void>(() => {});
  // Alt+right-click starts the search on the spot, without the menu.
  useEffect(
    () => watchPathMenu(host.current, layer.current, (next) => (next.alt ? askRef.current(next) : setTarget(next))),
    [host],
  );

  // Closing leaves a running search going; it shows on its text until it ends.
  const close = useCallback(() => setTarget(null), []);

  useEffect(() => {
    if (!target) return;
    const stopDismiss = watchDismiss([menuRef.current], close);
    const stopEscape = swallowEscape(close);
    return () => {
      stopDismiss();
      stopEscape();
    };
  }, [target, close]);

  // The path the text names as written: a file first, else a folder.
  useEffect(() => {
    if (!target) return;
    let live = true;
    setBase({ status: "resolving" });
    const { bases, root } = sourceRef.current;
    const paths = [withoutLines(target.text)];
    Promise.all([resolveFiles({ bases, root, paths }), findFolders({ bases, root, paths })]).then(
      ([files, folders]) => {
        if (!live) return;
        const file = files.results[0];
        const folder = folders.results[0];
        if (file?.status === "found") setBase({ status: "found", path: file.path });
        else if (folder) setBase({ status: "found", path: folder });
        else setBase({ status: "missing" });
      },
      () => live && setBase({ status: "missing" }),
    );
    return () => {
      live = false;
    };
  }, [target, resolveFiles, findFolders]);

  const askAi = (picked: PathMenuTarget) => {
    const key = keyOf(picked);
    // Alt+right-click on an absolute path: nothing to search for.
    if (isAbsolutePath(withoutLines(picked.text))) return toast.show("이미 절대 경로입니다.");
    const { workspaceId, path, document, pendingKey } = sourceRef.current;
    // Already searching this target: let that search go on.
    if (searches.get(key)?.status === "running") return;
    if (!workspaceId) return toast.error("워크스페이스를 찾지 못했습니다.");
    const requestId = newRequestId();
    searchTargets.set(key, { view: pendingKey ?? path, text: picked.shown, hint: keptLength(picked.prefix) });
    setSearch(key, { status: "running", requestId });
    const current = () => {
      const now = searches.get(key);
      return now?.status === "running" && now.requestId === requestId;
    };
    void explainToEnd(startExplain, waitExplain, {
      workspaceId,
      path,
      document,
      selection: picked.text,
      mode: "path" as const,
      requestId,
    }).then(
      ({ answer }) => {
        if (!current()) return;
        const found = firstAbsolutePath(answer);
        if (found) setSearch(key, { status: "done", path: found });
        else {
          setSearch(key, IDLE);
          toast.error(`AI가 경로를 찾지 못했습니다: ${picked.shown}`);
        }
      },
      (cause: unknown) => {
        if (!current()) return;
        setSearch(key, IDLE);
        toast.error(`경로 요청 실패: ${cause instanceof Error ? cause.message : String(cause)}`);
      },
    );
  };

  askRef.current = askAi;

  const styles = useMemo(
    () => ({
      layer: { position: "absolute" as const, top: 0, left: 0, width: 0, height: 0, overflow: "visible" as const },
      menu: {
        position: "absolute" as const,
        width: MENU_WIDTH,
        zIndex: 50,
        paddingVertical: 3,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        shadowColor: "#000",
        shadowOpacity: 0.16,
        shadowRadius: 10,
        shadowOffset: { width: 0, height: 4 },
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        marginHorizontal: 3,
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 4,
      },
      label: { color: theme.colors.foreground, fontSize: 12, lineHeight: 16 },
      sub: { color: theme.colors.foregroundMuted, fontSize: 10, lineHeight: 13 },
      badge: { position: "absolute" as const, zIndex: 40, width: 12, height: 12 },
      separator: { height: 1, marginVertical: 2, backgroundColor: theme.colors.border },
    }),
    [theme],
  );

  const position = target ? placement(target) : null;
  const running = ai.status === "running";
  const path = ai.status === "done" ? ai.path : base.status === "found" ? base.path : null;
  const relative = path ? relativeTo(source.root, path) : null;
  // Text that already names an existing absolute path needs no search.
  const certain = target !== null && base.status === "found" && isAbsolutePath(withoutLines(target.text));

  const act = (work: () => Promise<unknown> | unknown) => {
    close();
    void Promise.resolve()
      .then(work)
      .catch((cause: unknown) => toast.error(cause instanceof Error ? cause.message : String(cause)));
  };
  const openInPaseo = (beside: boolean) =>
    act(() => {
      const { workspaceId } = sourceRef.current;
      const client = pluginClient();
      if (!client || !workspaceId || !path) throw new Error("파일을 열 수 없습니다.");
      client
        .workspaceLayout(workspaceId)
        .open({ panelId: "paseo/file", params: { path } }, beside ? { placement: { type: "beside" } } : undefined);
    });
  const system = (call: (input: { path: string }) => Promise<{ opened: boolean }>) =>
    act(async () => {
      if (!path) return;
      const { opened } = await call({ path });
      if (!opened) toast.error(`열 수 없습니다: ${path}`);
    });
  const copy = (text: string) =>
    act(async () => {
      await copyText(text);
      toast.show(`복사됨: ${text}`, { variant: "success" });
    });

  const row = (
    key: string,
    icon: string,
    label: string,
    onPress: () => void,
    { disabled = false, sub }: { disabled?: boolean; sub?: string } = {},
  ) => (
    <Pressable
      key={key}
      accessibilityRole="menuitem"
      disabled={disabled}
      onPress={onPress}
      style={({ hovered, pressed }: PressState) => [
        styles.row,
        { opacity: disabled ? 0.45 : 1 },
        !disabled && (hovered || pressed) ? { backgroundColor: theme.colors.surface2 } : null,
      ]}
    >
      <Icon name={icon} size={13} color={theme.colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.label} numberOfLines={1}>
          {label}
        </Text>
        {sub ? (
          <Text style={styles.sub} numberOfLines={2}>
            {sub}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );

  // Each search of this view marks its text: spinning while it runs, a check once found.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    searchListeners.add(rerender);
    return () => {
      searchListeners.delete(rerender);
    };
  }, []);
  const view = source.pendingKey ?? source.path;
  const marked = [...searchTargets].filter(([, t]) => t.view === view);
  const [corners, setCorners] = useState<({ left: number; top: number } | null)[]>([]);
  const markedKey = marked.map(([key]) => key).join("\n");
  useLayoutEffect(() => {
    if (!marked.length) {
      setCorners([]);
      return;
    }
    const measure = () => setCorners(passageCorners(host.current, layer.current, marked.map(([, t]) => t)));
    measure();
    // The text may move: a streaming answer, a resized panel.
    return watchTextMoves(host.current, measure);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markedKey]);

  return (
    <View ref={layer} style={styles.layer} pointerEvents="box-none">
      {marked.map(([key], i) => {
        const at = corners[i];
        const state = searches.get(key);
        if (!at || !state) return null;
        return (
          <View key={key} pointerEvents="none" style={[styles.badge, { left: at.left - 2, top: at.top - 8 }]}>
            {state.status === "running" ? (
              <Spinner color={theme.colors.accent} />
            ) : (
              <Icon name="CircleCheck" size={12} color={theme.colors.statusSuccess} />
            )}
          </View>
        );
      })}
      {target && position ? (
        <Hoisted menuRef={menuRef} style={[styles.menu, position]}>
          {ai.status === "running"
            ? row("ai", "LoaderCircle", "경로 찾는 중… (눌러서 중단)", () => {
                void cancelExplain({ requestId: ai.requestId }).catch(() => {});
                setAi(IDLE);
              })
            : ai.status === "done"
              ? row("ai", "Eraser", "AI 경로 지우기", () => setAi(IDLE), { sub: ai.path })
              : row(
                  "ai",
                  "Sparkles",
                  "AI에게 경로 요청",
                  () => {
                    askAi(target);
                    close();
                  },
                  certain ? { disabled: true, sub: "이미 절대 경로입니다" } : {},
                )}
          <View style={styles.separator} />
          {row("open", "File", "파일 열기", () => openInPaseo(false), { disabled: running || !path })}
          {row("beside", "Columns2", "옆에 열기", () => openInPaseo(true), { disabled: running || !path })}
          {row("reveal", "FolderOpen", "Explorer에서 보기", () => system(reveal), { disabled: running || !path })}
          {row("default", "AppWindow", "기본 앱으로 열기", () => system(openDefault), { disabled: running || !path })}
          <View style={styles.separator} />
          {row("copy", "Copy", "경로 복사", () => copy(path ?? target.text), { disabled: running })}
          {row("copy-relative", "CornerDownRight", "상대 경로 복사", () => copy(relative ?? target.text), {
            // A path outside the workspace has no relative form.
            disabled: running || (path !== null && relative === null),
          })}
        </Hoisted>
      ) : null}
    </View>
  );
}

/**
 * Where the menu goes on screen: below the pointer, above it only when the window has no room
 * below, kept inside the window. Fixed, as the menu is moved to the page's body while open.
 */
function placement(target: PathMenuTarget): { position: "fixed"; left: number; top: number } {
  const size = globalThis as unknown as { innerWidth?: number; innerHeight?: number };
  const width = size.innerWidth ?? Infinity;
  const height = size.innerHeight ?? Infinity;
  const left = Math.max(0, Math.min(target.x, width - MENU_WIDTH - 4));
  const below = height - target.y >= MENU_HEIGHT || target.y < MENU_HEIGHT;
  const top = below ? target.y + 2 : target.y - MENU_HEIGHT;
  return { position: "fixed" as const, left, top };
}

/**
 * The menu, moved to the page's body while shown, so no later row or clipping parent covers it;
 * put back before React removes it.
 */
function Hoisted({ menuRef, style, children }: { menuRef: RefObject<View | null>; style: unknown; children: ReactNode }) {
  useLayoutEffect(() => hoistToBody(menuRef.current), [menuRef]);
  return (
    <View ref={menuRef} accessibilityRole="menu" style={style as never}>
      {children}
    </View>
  );
}

/** A small icon turning in place, for a search still running. */
function Spinner({ color }: { color: string }) {
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 900, easing: Easing.linear, useNativeDriver: false }));
    loop.start();
    return () => loop.stop();
  }, [turn]);
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return (
    <Animated.View style={{ width: 12, height: 12, transform: [{ rotate }] }}>
      <Icon name="LoaderCircle" size={12} color={color} />
    </Animated.View>
  );
}
