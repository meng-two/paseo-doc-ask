import { usePaseo, useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  defaultModelConfig,
  type ExplainerModelConfig,
  type ExplainerRole,
  modelSettings,
  resetAllRpc,
  roleModelSettings,
  sameModelConfig,
  type SessionModelConfig,
  sessionModelSettings,
} from "../shared/explain";
import { snapshotEntries } from "../shared/provider-snapshot";
import type { PressState } from "./controls";
import type { Theme } from "./doc-ask-panel";
import { watchDismiss } from "./web";

const MODEL_LIST_HEIGHT = 180;
/** How long the catalog waits for providers still loading, and how often it looks again. */
const CATALOG_WAIT_MS = 8000;
const CATALOG_POLL_MS = 500;

interface ThinkingOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

interface CatalogModel {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  thinkingOptions?: ThinkingOption[];
  defaultThinkingOptionId?: string;
}

interface CatalogMode {
  id: string;
  label: string;
  description?: string;
}

interface CatalogProvider {
  provider: string;
  label: string;
  models: CatalogModel[];
  modes: CatalogMode[];
  defaultModeId: string | null;
}

function defaultThinkingOf(model: CatalogModel | undefined): string | null {
  const options = model?.thinkingOptions ?? [];
  if (options.length === 0) return null;
  return model?.defaultThinkingOptionId ?? options.find((opt) => opt.isDefault)?.id ?? options[0]?.id ?? null;
}

/**
 * Paseo's provider catalog for `workspaceId` while `enabled`, and the provider, model and effort
 * chosen from it. `value` is the choice; picking calls `onChange` with the next one.
 */
function ModelChooser({
  enabled,
  workspaceId,
  theme,
  value,
  onChange,
  mode,
}: {
  enabled: boolean;
  workspaceId: string;
  theme: Theme;
  value: ExplainerModelConfig;
  onChange: (next: ExplainerModelConfig) => void;
  /** With it, the provider's approval modes are offered too; null means the provider's default. */
  mode?: { value: string | null; onChange: (next: string | null) => void };
}) {
  const paseo = usePaseo();
  const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const [search, setSearch] = useState("");
  useEffect(() => {
    if (enabled) setSearch("");
  }, [enabled]);
  const { provider: draftProvider, model: draftModel, thinkingOptionId: draftThinking } = value;

  const catalog = useQuery({
    queryKey: ["doc-ask", "provider-catalog", cwd ?? ""],
    enabled,
    staleTime: 30_000,
    queryFn: async (): Promise<CatalogProvider[]> => {
      const read = async () => snapshotEntries(await paseo.providers.snapshot(cwd ? { cwd } : undefined));
      let entries = await read();
      // Not `waitForReady`: the app's updates arrive without entries, so it can end too early.
      const deadline = Date.now() + CATALOG_WAIT_MS;
      while (entries.some((entry) => entry.enabled && entry.status === "loading") && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(() => resolve(), CATALOG_POLL_MS));
        entries = await read();
      }
      return entries
        .filter((entry) => entry.enabled && entry.status === "ready" && (entry.models?.length ?? 0) > 0)
        .map((entry) => ({
          provider: entry.provider,
          label: entry.label ?? entry.provider,
          models: (entry.models ?? []).filter((model) => model.isSelectable !== false),
          modes: entry.modes ?? [],
          defaultModeId: entry.defaultModeId ?? null,
        }))
        .filter((entry) => entry.models.length > 0);
    },
  });

  const providers = catalog.data ?? [];
  const selectedEntry = providers.find((entry) => entry.provider === draftProvider);
  const models = selectedEntry?.models ?? [];
  const query = search.trim().toLowerCase();
  const filteredModels = query
    ? models.filter(
        (model) =>
          model.label.toLowerCase().includes(query) ||
          model.id.toLowerCase().includes(query) ||
          (model.description?.toLowerCase().includes(query) ?? false),
      )
    : models;
  const selectedModel = models.find((model) => model.id === draftModel);
  const thinkingOptions = selectedModel?.thinkingOptions ?? [];
  const selectedThinkingOption = thinkingOptions.find((opt) => opt.id === draftThinking);

  const selectProvider = (entry: CatalogProvider) => {
    const nextModel = entry.models.find((model) => model.isDefault) ?? entry.models[0];
    onChange({ provider: entry.provider, model: nextModel?.id ?? "", thinkingOptionId: defaultThinkingOf(nextModel) });
    // Modes belong to a provider: another provider starts on its own default.
    mode?.onChange(entry.defaultModeId);
    setSearch("");
  };

  const selectModel = (model: CatalogModel) => {
    const keepThinking = Boolean(draftThinking && model.thinkingOptions?.some((opt) => opt.id === draftThinking));
    onChange({ ...value, model: model.id, thinkingOptionId: keepThinking ? draftThinking : defaultThinkingOf(model) });
  };

  const styles = useMemo(
    () => ({
      section: { gap: 6 },
      sectionTitle: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16 },
      danger: { color: theme.colors.statusDanger, fontSize: 12 },
      chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
      chip: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
      },
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingHorizontal: 9,
        paddingVertical: 5,
        fontSize: 12,
      },
      modelList: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden" as const,
      },
      modelScroll: {
        height: MODEL_LIST_HEIGHT,
        flexGrow: 0,
        flexShrink: 0,
      },
      modelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: 9,
        paddingVertical: 7,
      },
      modelDivider: {
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      modelLabel: { color: theme.colors.foreground, fontSize: 12, fontWeight: "500" as const },
      modelMeta: { color: theme.colors.foregroundMuted, fontSize: 11 },
    }),
    [theme],
  );

  const missingFromCatalog = !catalog.isLoading && (!selectedEntry || !selectedModel);

  return (
    <>
      {catalog.isLoading ? <Text style={styles.muted}>사용 가능한 모델 목록을 불러오는 중…</Text> : null}
      {catalog.error ? (
        <Text style={styles.danger}>
          모델 목록을 불러오지 못했습니다:{" "}
          {catalog.error instanceof Error ? catalog.error.message : String(catalog.error)}
        </Text>
      ) : null}

      {missingFromCatalog && draftProvider ? (
        <Text style={styles.muted}>
          현재 저장된 설정: {draftProvider} / {draftModel}
          {draftThinking ? ` (${draftThinking})` : ""}
        </Text>
      ) : null}

      {providers.length > 0 ? (
        <>
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>프로바이더</Text>
            <View style={styles.chips}>
              {providers.map((entry) => {
                const selected = entry.provider === draftProvider;
                return (
                  <Pressable
                    key={entry.provider}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => selectProvider(entry)}
                    style={({ pressed, hovered }: PressState) => [
                      styles.chip,
                      {
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                        backgroundColor: selected
                          ? theme.colors.accent
                          : pressed
                            ? theme.colors.surface0
                            : hovered
                              ? theme.colors.surface1
                              : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: selected ? "600" : "400",
                        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                      }}
                    >
                      {entry.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {selectedEntry ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>모델</Text>
              {models.length > 6 ? (
                <TextInput
                  value={search}
                  onChangeText={setSearch}
                  placeholder="모델 검색"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  accessibilityLabel="모델 검색"
                  style={styles.input}
                />
              ) : null}
              <View style={styles.modelList}>
                <ScrollView style={styles.modelScroll} nestedScrollEnabled>
                  {filteredModels.length === 0 ? (
                    <Text style={[styles.muted, { padding: 10 }]}>일치하는 모델이 없습니다.</Text>
                  ) : (
                    filteredModels.map((model, index) => {
                      const selected = model.id === draftModel;
                      return (
                        <Pressable
                          key={model.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => selectModel(model)}
                          style={({ pressed, hovered }: PressState) => [
                            styles.modelRow,
                            index > 0 && styles.modelDivider,
                            {
                              backgroundColor: selected
                                ? theme.colors.surface2
                                : pressed || hovered
                                  ? theme.colors.surface1
                                  : theme.colors.surface0,
                            },
                          ]}
                        >
                          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                            <Text style={styles.modelLabel} numberOfLines={1}>
                              {model.label}
                              {model.label !== model.id ? ` (${model.id})` : ""}
                            </Text>
                            {model.description ? (
                              <Text style={styles.modelMeta} numberOfLines={1}>
                                {model.description}
                              </Text>
                            ) : null}
                          </View>
                          {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
                        </Pressable>
                      );
                    })
                  )}
                </ScrollView>
              </View>
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Effort</Text>
            {thinkingOptions.length > 0 ? (
              <>
                <View style={styles.chips}>
                  {thinkingOptions.map((option) => {
                    const selected = option.id === draftThinking;
                    return (
                      <Pressable
                        key={option.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => onChange({ ...value, thinkingOptionId: option.id })}
                        style={({ pressed, hovered }: PressState) => [
                          styles.chip,
                          {
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                            backgroundColor: selected
                              ? theme.colors.accent
                              : pressed
                                ? theme.colors.surface0
                                : hovered
                                  ? theme.colors.surface1
                                  : theme.colors.surface0,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: selected ? "600" : "400",
                            color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                          }}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                {selectedThinkingOption?.description ? (
                  <Text style={styles.muted}>{selectedThinkingOption.description}</Text>
                ) : null}
              </>
            ) : (
              <Text style={styles.muted}>이 모델은 Effort 설정을 지원하지 않습니다.</Text>
            )}
          </View>

          {mode && selectedEntry ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>승인 모드</Text>
              {selectedEntry.modes.length > 0 ? (
                <>
                  <View style={styles.chips}>
                    {selectedEntry.modes.map((option) => {
                      const selected = option.id === (mode.value ?? selectedEntry.defaultModeId);
                      return (
                        <Pressable
                          key={option.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => mode.onChange(option.id)}
                          style={({ pressed, hovered }: PressState) => [
                            styles.chip,
                            {
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                              backgroundColor: selected
                                ? theme.colors.accent
                                : pressed
                                  ? theme.colors.surface0
                                  : hovered
                                    ? theme.colors.surface1
                                    : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: selected ? "600" : "400",
                              color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                            }}
                          >
                            {option.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  {selectedEntry.modes.find((option) => option.id === (mode.value ?? selectedEntry.defaultModeId))
                    ?.description ? (
                    <Text style={styles.muted}>
                      {
                        selectedEntry.modes.find((option) => option.id === (mode.value ?? selectedEntry.defaultModeId))
                          ?.description
                      }
                    </Text>
                  ) : null}
                </>
              ) : (
                <Text style={styles.muted}>이 프로바이더는 승인 모드를 지원하지 않습니다.</Text>
              )}
            </View>
          ) : null}
        </>
      ) : !catalog.isLoading && !catalog.error ? (
        <Text style={styles.muted}>사용 가능한 프로바이더가 없습니다.</Text>
      ) : null}
    </>
  );
}

/** The roles whose model the popover sets, in tab order; each keeps its own settings entry. */
const MODEL_ROLES: Array<{
  role: ExplainerRole;
  label: string;
  savedMessage: string;
  /** Saving a change retires the role's idle sessions; this says so before saving. */
  changeNote: string;
}> = [
  {
    role: "explain",
    label: "해설 모델",
    savedMessage: "해설 모델을 변경했습니다. 다음 질문부터 새 세션으로 시작합니다.",
    changeNote: "저장하면 기존 유휴 해설 세션을 정리하고 다음 질문부터 새 모델·Effort로 시작합니다.",
  },
  {
    role: "path",
    label: "파일 경로 탐색 모델",
    savedMessage: "파일 경로 탐색 모델을 변경했습니다. 다음 경로 요청부터 적용됩니다.",
    changeNote: "저장하면 다음 경로 요청부터 새 모델·Effort로 찾습니다.",
  },
];

/** Inline header popover for choosing each role's provider, model, and effort from Paseo's catalog. */
export function ModelPopover({
  open,
  workspaceId,
  theme,
  rightOffset,
  triggerRef,
  onClose,
  extra,
}: {
  open: boolean;
  workspaceId: string;
  theme: Theme;
  rightOffset: number;
  triggerRef: RefObject<View | null>;
  onClose: () => void;
  /** More settings shown under the explainer model, such as the prompt sent with every question. */
  extra?: ReactNode;
}) {
  const popoverRef = useRef<View>(null);
  const [role, setRole] = useState<ExplainerRole>("explain");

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
        width: 320,
        maxWidth: "94%" as const,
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
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      tab: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
    }),
    [theme, rightOffset],
  );

  if (!open) return null;
  const current = MODEL_ROLES.find((entry) => entry.role === role) ?? MODEL_ROLES[0]!;

  return (
    <>
      <Pressable accessibilityLabel="모델 설정 닫기" onPress={onClose} style={styles.backdrop} />
      <View ref={popoverRef} style={styles.popover}>
        <View style={styles.header} accessibilityRole="tablist">
          {MODEL_ROLES.map((entry) => {
            const selected = entry.role === role;
            return (
              <Pressable
                key={entry.role}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setRole(entry.role)}
                style={({ hovered }: PressState) => [
                  styles.tab,
                  { backgroundColor: selected ? theme.colors.surface0 : hovered ? theme.colors.surface1 : "transparent" },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: selected ? "600" : "400",
                    color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {entry.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <RoleModelForm
          key={current.role}
          {...current}
          workspaceId={workspaceId}
          theme={theme}
          onClose={onClose}
          extra={current.role === "explain" ? extra : undefined}
        />
      </View>
    </>
  );
}

/** One role's model choice with its own draft and save button. */
function RoleModelForm({
  role,
  savedMessage,
  changeNote,
  workspaceId,
  theme,
  onClose,
  extra,
}: (typeof MODEL_ROLES)[number] & {
  workspaceId: string;
  theme: Theme;
  onClose: () => void;
  extra?: ReactNode;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useSettings(roleModelSettings[role]);
  const resetAll = useRpc(resetAllRpc);
  const [draft, setDraft] = useState<ExplainerModelConfig>({ provider: "", model: "", thinkingOptionId: null });
  const revision = useRef<string | null>(null);

  const ready = settings.status === "ready";
  useEffect(() => {
    if (settings.status === "ready") {
      setDraft({
        provider: settings.values.provider,
        model: settings.values.model,
        thinkingOptionId: settings.values.thinkingOptionId ?? null,
      });
      revision.current = settings.revision;
    }
    // Seed once per mount (opening or tab switch); later background updates must not overwrite the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  const savedBefore = ready ? settings.values : defaultModelConfig(role);
  const changed = !sameModelConfig(savedBefore, draft);
  const canSave =
    ready && Boolean(revision.current) && !settings.saving && draft.provider.trim() !== "" && draft.model.trim() !== "";

  const save = async () => {
    if (!canSave || !revision.current) return;
    const ok = await settings.save(draft, revision.current);
    if (!ok) return;
    if (changed) {
      if (role !== "explain") {
        // The server retires this role's pool when its setting changes.
        toast.show(savedMessage, { variant: "success" });
      } else {
        try {
          await resetAll({});
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ["doc-ask", "workspace-sessions"] }),
            queryClient.invalidateQueries({ queryKey: ["doc-ask", "sessions"] }),
          ]);
          toast.show(savedMessage, { variant: "success" });
        } catch (cause) {
          toast.error(
            `설정은 저장했으나 기존 세션을 정리하지 못했습니다: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      }
    }
    onClose();
  };

  const styles = useMemo(
    () => ({
      body: { padding: 10, gap: 10 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 16 },
      danger: { color: theme.colors.statusDanger, fontSize: 12 },
      footer: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        alignItems: "center" as const,
        gap: 14,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      secondary: { color: theme.colors.foregroundMuted, fontSize: 12 },
      primary: {
        paddingHorizontal: 12,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
        opacity: canSave ? 1 : 0.5,
      },
      primaryLabel: { color: theme.colors.accentForeground, fontSize: 12, fontWeight: "500" as const },
    }),
    [theme, canSave],
  );

  return (
    <>
      <View style={styles.body}>
        {!ready ? (
          <Text style={styles.muted}>
            {settings.status === "loading" ? "설정을 불러오는 중…" : `설정을 읽지 못했습니다: ${settings.error}`}
          </Text>
        ) : null}

        <ModelChooser enabled workspaceId={workspaceId} theme={theme} value={draft} onChange={setDraft} />
        {extra}

        {changed ? <Text style={styles.muted}>{changeNote}</Text> : null}
        {settings.saveError ? <Text style={styles.danger}>저장 실패: {settings.saveError}</Text> : null}
      </View>
      <View style={styles.footer}>
        <Pressable accessibilityRole="button" onPress={onClose}>
          <Text style={styles.secondary}>취소</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={!canSave} onPress={() => void save()} style={styles.primary}>
          <Text style={styles.primaryLabel}>{settings.saving ? "저장 중…" : "저장"}</Text>
        </Pressable>
      </View>
    </>
  );
}

/** What the session dialog decided: where the passage goes, the new agent's model, extra instructions. */
export interface SessionChoice {
  /** A new agent; otherwise the view's open session agent (a new one when it has none). */
  fresh: boolean;
  model: SessionModelConfig;
  instructions: string;
}

/**
 * Asks where a passage goes (a new session agent, or the view's open one), which provider, model,
 * effort and mode a new one starts with, and extra instructions. The model opens on `initial`,
 * else the last choice, saved on the host, else the explainer's model.
 */
export function SessionModelModal({
  passage,
  defaultFresh,
  initial,
  workspaceId,
  theme,
  onCancel,
  onStart,
}: {
  /** The selected passage; null while closed. */
  passage: string | null;
  /** Which radio starts selected: a new session, unless Shift+clicked. */
  defaultFresh: boolean;
  initial?: SessionModelConfig | null;
  workspaceId: string;
  theme: Theme;
  onCancel: () => void;
  onStart: (choice: SessionChoice) => void;
}) {
  const settings = useSettings(modelSettings);
  const saved = useSettings(sessionModelSettings);
  const open = passage !== null;
  const [choice, setChoice] = useState<SessionModelConfig>({ ...defaultModelConfig(), modeId: null });
  const [fresh, setFresh] = useState(defaultFresh);
  const [instructions, setInstructions] = useState("");
  const ready = settings.status === "ready" && saved.status !== "loading";
  useEffect(() => {
    if (!open) return;
    const last = saved.status === "ready" && saved.values.provider ? saved.values : null;
    setChoice(initial ?? last ?? { ...(settings.status === "ready" ? settings.values : defaultModelConfig()), modeId: null });
    // Seed once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready]);
  useEffect(() => {
    if (!open) return;
    setFresh(defaultFresh);
    setInstructions("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const canStart = choice.provider.trim() !== "" && choice.model.trim() !== "";
  const styles = useMemo(
    () => ({
      muted: { color: theme.colors.foregroundMuted },
      text: { color: theme.colors.foreground },
      radios: { flexDirection: "row" as const, gap: 16 },
      radio: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
      dot: { width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: theme.colors.accent, alignItems: "center" as const, justifyContent: "center" as const },
      dotInner: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.accent },
      input: {
        color: theme.colors.foreground,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 6,
        minHeight: 60,
        textAlignVertical: "top" as const,
      },
      buttons: { flexDirection: "row" as const, justifyContent: "flex-end" as const, alignItems: "center" as const, gap: 16 },
      secondary: { color: theme.colors.foregroundMuted },
      primary: {
        paddingHorizontal: 14,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
        opacity: canStart ? 1 : 0.5,
      },
      primaryLabel: { color: theme.colors.accentForeground },
    }),
    [theme, canStart],
  );
  const start = () => {
    if (!canStart) return;
    // Kept on the host for the next session; a failed save only loses the default.
    if (saved.status === "ready" && saved.revision && (!sameModelConfig(saved.values, choice) || saved.values.modeId !== choice.modeId)) {
      void saved.save(choice, saved.revision).catch((cause: unknown) => console.error("[doc-ask] Could not save the session model", cause));
    }
    onStart({ fresh, model: choice, instructions: instructions.trim() });
  };
  const radio = (value: boolean, label: string) => (
    <Pressable accessibilityRole="radio" accessibilityState={{ checked: fresh === value }} onPress={() => setFresh(value)} style={styles.radio}>
      <View style={styles.dot}>{fresh === value ? <View style={styles.dotInner} /> : null}</View>
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
  return (
    <Modal title="세션에 보내기" open={open} onOpenChange={(next) => !next && onCancel()}>
      <Modal.Content>
        <Text style={styles.muted} numberOfLines={3}>
          선택: {passage}
        </Text>
        <View style={styles.radios}>
          {radio(true, "새 에이전트")}
          {radio(false, "열린 세션 에이전트 (없으면 새로)")}
        </View>
        <ModelChooser
          enabled={open}
          workspaceId={workspaceId}
          theme={theme}
          value={choice}
          onChange={(next) => setChoice((current) => ({ ...current, ...next }))}
          mode={{ value: choice.modeId, onChange: (modeId) => setChoice((current) => ({ ...current, modeId })) }}
        />
        <TextInput
          multiline
          value={instructions}
          onChangeText={setInstructions}
          placeholder="부가 지침 (선택)"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.input}
        />
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={onCancel}>
            <Text style={styles.secondary}>취소</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={!canStart} onPress={start} style={styles.primary}>
            <Text style={styles.primaryLabel}>보내기</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
