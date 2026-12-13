import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type RefObject, useEffect, useMemo, useRef, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { EXPLAINER_LABEL } from "../shared/explain";
import type { PressState } from "./controls";
import type { Theme } from "./doc-ask-panel";
import { watchDismiss } from "./web";

export interface WorkspaceSession {
  id: string;
  title: string;
  status: string;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  updatedAt: string;
}

const STATUS: Record<string, string> = {
  idle: "대기",
  running: "답변 중",
  initializing: "시작 중",
  error: "오류",
  closed: "닫힘",
};

/** All open (non-archived) explainer sessions created for `workspaceId`. */
export function useWorkspaceSessions(workspaceId: string, open: boolean) {
  const paseo = usePaseo();
  return useQuery({
    queryKey: ["doc-ask", "workspace-sessions", workspaceId],
    refetchInterval: open ? 2000 : 10000,
    queryFn: async (): Promise<WorkspaceSession[]> => {
      const { entries } = await paseo.agents.list({
        includeBackground: true,
        filter: { labels: { [EXPLAINER_LABEL]: workspaceId }, includeBackground: true },
      });
      const sessions: WorkspaceSession[] = [];
      for (const { agent } of entries) {
        if (agent.archivedAt || agent.labels?.[EXPLAINER_LABEL] !== workspaceId) continue;
        sessions.push({
          id: agent.id,
          title: agent.title ?? "문서 해설",
          status: agent.status,
          provider: agent.provider,
          model: agent.model ?? null,
          thinkingOptionId: agent.thinkingOptionId ?? null,
          updatedAt: agent.updatedAt,
        });
      }
      sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return sessions;
    },
  });
}

/** Inline header popover listing all explainer sessions for the workspace. */
export function SessionsPopover({
  open,
  sessions,
  isLoading,
  error,
  activeSessionId,
  activeIsPending,
  canOpenAgent,
  theme,
  rightOffset,
  triggerRef,
  onOpenAgent,
  onClose,
  extra,
}: {
  /** Actions shown under the list, such as clearing the explainer's context. */
  extra?: ReactNode;
  open: boolean;
  workspaceId: string;
  sessions: WorkspaceSession[];
  isLoading: boolean;
  error: unknown;
  activeSessionId: string | null;
  activeIsPending: boolean;
  canOpenAgent: boolean;
  theme: Theme;
  rightOffset: number;
  triggerRef: RefObject<View | null>;
  onOpenAgent: (agentId: string) => void;
  onClose: () => void;
}) {
  const popoverRef = useRef<View>(null);

  useEffect(() => {
    if (!open) return;
    return watchDismiss([popoverRef.current, triggerRef.current], onClose);
  }, [open, onClose, triggerRef]);

  const styles = useMemo(
    () => ({
      backdrop: {
        position: "absolute" as const,
        top: 36,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 19,
      },
      popover: {
        position: "absolute" as const,
        top: 38,
        right: rightOffset,
        width: 300,
        maxWidth: "92%" as const,
        maxHeight: 340,
        zIndex: 20,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        shadowColor: "#000",
        shadowOpacity: 0.22,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      headerTitle: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      list: { maxHeight: 280 },
      listContent: { padding: 6, gap: 4 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 6,
        borderWidth: 1,
      },
      badge: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: theme.colors.accent,
      },
      badgeText: {
        color: theme.colors.accentForeground,
        fontSize: 10,
        fontWeight: "600" as const,
      },
      footer: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
    }),
    [theme, rightOffset],
  );

  if (!open) return null;

  const activeMissing = Boolean(activeSessionId && !sessions.some((session) => session.id === activeSessionId));

  return (
    <>
      <Pressable accessibilityLabel="세션 목록 닫기" onPress={onClose} style={styles.backdrop} />
      <View ref={popoverRef} style={styles.popover}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>답변용 세션</Text>
          <Text style={styles.muted}>{sessions.length}개</Text>
        </View>
        {isLoading ? (
          <Text style={[styles.muted, { padding: 12 }]}>불러오는 중…</Text>
        ) : error ? (
          <Text style={[styles.muted, { padding: 12 }]}>세션을 불러오지 못했습니다: {String(error)}</Text>
        ) : sessions.length === 0 ? (
          <Text style={[styles.muted, { padding: 12 }]}>열린 답변용 세션이 없습니다. 질문하면 자동으로 생성됩니다.</Text>
        ) : (
          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            {sessions.map((session, index) => {
              const isActive = activeSessionId !== null && session.id === activeSessionId;
              const modelSummary = `${session.model ?? session.provider}${session.thinkingOptionId ? ` · ${session.thinkingOptionId}` : ""}`;
              return (
                <Pressable
                  key={session.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${session.title} ${index + 1} 열기`}
                  disabled={!canOpenAgent}
                  onPress={() => {
                    onOpenAgent(session.id);
                    onClose();
                  }}
                  style={({ pressed, hovered }: PressState) => [
                    styles.row,
                    {
                      borderColor: isActive ? theme.colors.accent : "transparent",
                      backgroundColor: isActive
                        ? pressed || hovered
                          ? theme.colors.surface0
                          : theme.colors.surface1
                        : pressed
                          ? theme.colors.surface0
                          : hovered
                            ? theme.colors.surface1
                            : "transparent",
                    },
                  ]}
                >
                  <Icon
                    name="MessageCircleQuestion"
                    size={15}
                    color={isActive ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          flexShrink: 1,
                          color: theme.colors.foreground,
                          fontSize: 13,
                          fontWeight: isActive ? "600" : "400",
                        }}
                      >
                        {session.title} {index + 1}
                      </Text>
                      {isActive ? (
                        <View style={styles.badge}>
                          <Text style={styles.badgeText}>{activeIsPending ? "답변 중" : "현재 답변"}</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
                      {modelSummary}
                    </Text>
                  </View>
                  <Text
                    style={{
                      fontSize: 11,
                      color: session.status === "running" ? theme.colors.accent : theme.colors.foregroundMuted,
                    }}
                  >
                    {STATUS[session.status] ?? session.status}
                  </Text>
                  {canOpenAgent ? <Icon name="ExternalLink" size={13} color={theme.colors.foregroundMuted} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        )}
        {activeMissing ? (
          <View style={styles.footer}>
            <Text style={styles.muted}>선택한 답변의 세션은 이미 종료되었습니다.</Text>
          </View>
        ) : null}
        {!canOpenAgent ? (
          <View style={styles.footer}>
            <Text style={styles.muted}>이 Paseo 버전은 플러그인에서 에이전트를 열 수 없습니다.</Text>
          </View>
        ) : null}
        {extra ? <View style={styles.footer}>{extra}</View> : null}
      </View>
    </>
  );
}
