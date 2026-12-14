import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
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
import { type PathMenuTarget, swallowEscape, watchDismiss, watchPathMenu } from "./web";

const MENU_WIDTH = 248;
/** Rough height, to open upward when the menu would not fit below the point. */
const MENU_HEIGHT = 250;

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
  preferAbove = false,
}: {
  host: RefObject<unknown>;
  source: PathMenuSource;
  theme: Theme;
  /** Opens upward when it fits, as in a chat row, where rows drawn later cover what is below. */
  preferAbove?: boolean;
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
  const [ai, setAi] = useState<AiPath>({ status: "idle" });
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const aiRef = useRef(ai);
  aiRef.current = ai;

  useEffect(() => watchPathMenu(host.current, layer.current, (next) => {
    setTarget(next);
    setAi({ status: "idle" });
  }), [host]);

  const close = useCallback(() => {
    const running = aiRef.current;
    if (running.status === "running") void cancelExplain({ requestId: running.requestId }).catch(() => {});
    setTarget(null);
    setAi({ status: "idle" });
  }, [cancelExplain]);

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

  const askAi = async (text: string) => {
    const { workspaceId, path, document } = sourceRef.current;
    if (!workspaceId) return toast.error("워크스페이스를 찾지 못했습니다.");
    const requestId = newRequestId();
    setAi({ status: "running", requestId });
    try {
      const { answer } = await explainToEnd(startExplain, waitExplain, {
        workspaceId,
        path,
        document,
        selection: text,
        mode: "path" as const,
        requestId,
      });
      if (aiRef.current.status !== "running" || aiRef.current.requestId !== requestId) return;
      const found = firstAbsolutePath(answer);
      if (found) setAi({ status: "done", path: found });
      else {
        setAi({ status: "idle" });
        toast.error("AI가 경로를 찾지 못했습니다.");
      }
    } catch (cause) {
      if (aiRef.current.status !== "running" || aiRef.current.requestId !== requestId) return;
      setAi({ status: "idle" });
      toast.error(`경로 요청 실패: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  const styles = useMemo(
    () => ({
      layer: { position: "absolute" as const, top: 0, left: 0, width: 0, height: 0, overflow: "visible" as const },
      menu: {
        position: "absolute" as const,
        width: MENU_WIDTH,
        zIndex: 50,
        paddingVertical: 4,
        borderRadius: 10,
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
        gap: 8,
        marginHorizontal: 4,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 6,
      },
      label: { color: theme.colors.foreground, fontSize: 13 },
      sub: { color: theme.colors.foregroundMuted, fontSize: 11 },
      separator: { height: 1, marginVertical: 4, backgroundColor: theme.colors.border },
    }),
    [theme],
  );

  const position = target ? placement(target, preferAbove) : null;
  const running = ai.status === "running";
  const path = ai.status === "done" ? ai.path : base.status === "found" ? base.path : null;
  const relative = path ? relativeTo(source.root, path) : null;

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
      <Icon name={icon} size={15} color={theme.colors.foregroundMuted} />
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

  return (
    <View ref={layer} style={styles.layer} pointerEvents="box-none">
      {target && position ? (
        <View ref={menuRef} accessibilityRole="menu" style={[styles.menu, position]}>
          {ai.status === "running"
            ? row("ai", "LoaderCircle", "경로 찾는 중… (눌러서 중단)", () => {
                void cancelExplain({ requestId: ai.requestId }).catch(() => {});
                setAi({ status: "idle" });
              })
            : ai.status === "done"
              ? row("ai", "Eraser", "AI 경로 지우기", () => setAi({ status: "idle" }), { sub: ai.path })
              : row("ai", "Sparkles", "AI에게 경로 요청", () => void askAi(target.text))}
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
        </View>
      ) : null}
    </View>
  );
}

/** Where the menu goes in its layer: at the point, kept inside the view, upward when it does not fit below. */
function placement(target: PathMenuTarget, preferAbove: boolean): { left: number; top: number } {
  const { box } = target;
  const left = Math.max(box.left, Math.min(target.left, box.right - MENU_WIDTH));
  const roomBelow = box.bottom - target.top;
  const roomAbove = target.top - box.top;
  // Where neither side fits, as in a short chat row, the roomier side wins.
  const below =
    (!(preferAbove && roomAbove >= MENU_HEIGHT) && roomBelow >= MENU_HEIGHT) ||
    (roomAbove < MENU_HEIGHT && roomBelow >= roomAbove);
  const top = below ? target.top : Math.max(box.top, target.top - MENU_HEIGHT);
  return { left, top };
}
