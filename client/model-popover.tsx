import { usePaseo, useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  defaultModelConfig,
  type ExplainerModelConfig,
  modelSettings,
  resetAllRpc,
  sameModelConfig,
} from "../shared/explain";
import type { PressState } from "./controls";
import type { Theme } from "./doc-ask-panel";
import { watchDismiss } from "./web";

const MODEL_LIST_HEIGHT = 180;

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

interface CatalogProvider {
  provider: string;
  label: string;
  models: CatalogModel[];
}

function defaultThinkingOf(model: CatalogModel | undefined): string | null {
  const options = model?.thinkingOptions ?? [];
  if (options.length === 0) return null;
  return model?.defaultThinkingOptionId ?? options.find((opt) => opt.isDefault)?.id ?? options[0]?.id ?? null;
}

/** Inline header popover for choosing the explainer provider, model, and effort from Paseo's catalog. */
export function ModelPopover({
  open,
  workspaceId,
  theme,
  rightOffset,
  triggerRef,
  onClose,
}: {
  open: boolean;
  workspaceId: string;
  theme: Theme;
  rightOffset: number;
  triggerRef: RefObject<View | null>;
  onClose: () => void;
}) {
  const paseo = usePaseo();
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useSettings(modelSettings);
  const resetAll = useRpc(resetAllRpc);
  const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);

  const popoverRef = useRef<View>(null);
  const [draftProvider, setDraftProvider] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftThinking, setDraftThinking] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const revision = useRef<string | null>(null);

  useEffect(() => {
    if (!open) return;
    return watchDismiss([popoverRef.current, triggerRef.current], onClose);
  }, [open, onClose, triggerRef]);

  const ready = settings.status === "ready";
  useEffect(() => {
    if (open && settings.status === "ready") {
      setDraftProvider(settings.values.provider);
      setDraftModel(settings.values.model);
      setDraftThinking(settings.values.thinkingOptionId ?? null);
      revision.current = settings.revision;
      setSearch("");
    }
    // Seed once per opening; later background updates must not overwrite the user's draft choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready]);

  const catalog = useQuery({
    queryKey: ["doc-ask", "provider-catalog", cwd ?? ""],
    enabled: open,
    staleTime: 30_000,
    queryFn: async (): Promise<CatalogProvider[]> => {
      let snapshot = await paseo.providers.snapshot(cwd ? { cwd } : undefined);
      if (snapshot.entries.some((entry) => entry.enabled && (entry.status === "loading" || !entry.models?.length))) {
        snapshot = await paseo.providers
          .waitForReady({ ...(cwd ? { cwd } : {}), timeoutMs: 8000 })
          .catch(() => snapshot);
      }
      return snapshot.entries
        .filter((entry) => entry.enabled && entry.status === "ready" && (entry.models?.length ?? 0) > 0)
        .map((entry) => ({
          provider: entry.provider,
          label: entry.label ?? entry.provider,
          models: (entry.models ?? []).filter((model) => model.isSelectable !== false),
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
    setDraftProvider(entry.provider);
    setDraftModel(nextModel?.id ?? "");
    setDraftThinking(defaultThinkingOf(nextModel));
    setSearch("");
  };

  const selectModel = (model: CatalogModel) => {
    setDraftModel(model.id);
    const keepThinking = Boolean(draftThinking && model.thinkingOptions?.some((opt) => opt.id === draftThinking));
    if (!keepThinking) setDraftThinking(defaultThinkingOf(model));
  };

  const savedBefore = ready ? settings.values : defaultModelConfig();
  const nextConfig: ExplainerModelConfig = {
    provider: draftProvider,
    model: draftModel,
    thinkingOptionId: draftThinking,
  };
  const changed = !sameModelConfig(savedBefore, nextConfig);
  const canSave =
    ready && Boolean(revision.current) && !settings.saving && draftProvider.trim() !== "" && draftModel.trim() !== "";

  const save = async () => {
    if (!canSave || !revision.current) return;
    const ok = await settings.save(nextConfig, revision.current);
    if (!ok) return;
    if (changed) {
      try {
        await resetAll({});
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["doc-ask", "workspace-sessions"] }),
          queryClient.invalidateQueries({ queryKey: ["doc-ask", "sessions"] }),
        ]);
        toast.show("해설 모델을 변경했습니다. 다음 질문부터 새 세션으로 시작합니다.", { variant: "success" });
      } catch (cause) {
        toast.error(
          `설정은 저장했으나 기존 세션을 정리하지 못했습니다: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
    onClose();
  };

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
        justifyContent: "space-between" as const,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      headerTitle: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      body: { padding: 10, gap: 10 },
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
    [theme, rightOffset, canSave],
  );

  if (!open) return null;

  const missingFromCatalog = !catalog.isLoading && (!selectedEntry || !selectedModel);

  return (
    <>
      <Pressable accessibilityLabel="모델 설정 닫기" onPress={onClose} style={styles.backdrop} />
      <View ref={popoverRef} style={styles.popover}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>해설 모델 설정</Text>
        </View>
        <View style={styles.body}>
          {!ready ? (
            <Text style={styles.muted}>
              {settings.status === "loading" ? "설정을 불러오는 중…" : `설정을 읽지 못했습니다: ${settings.error}`}
            </Text>
          ) : null}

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
                            onPress={() => setDraftThinking(option.id)}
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
            </>
          ) : !catalog.isLoading && !catalog.error ? (
            <Text style={styles.muted}>사용 가능한 프로바이더가 없습니다.</Text>
          ) : null}

          {changed ? (
            <Text style={styles.muted}>저장하면 기존 유휴 해설 세션을 정리하고 다음 질문부터 새 모델·Effort로 시작합니다.</Text>
          ) : null}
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
      </View>
    </>
  );
}
