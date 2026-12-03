import { usePaseo, useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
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

/** Lets the user choose the provider, model, and effort for explainer sessions from Paseo's live catalog. */
export function ModelModal({
  open,
  workspaceId,
  theme,
  onClose,
}: {
  open: boolean;
  workspaceId: string;
  theme: Theme;
  onClose: () => void;
}) {
  const paseo = usePaseo();
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useSettings(modelSettings);
  const resetAll = useRpc(resetAllRpc);
  const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);

  const [draftProvider, setDraftProvider] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftThinking, setDraftThinking] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const revision = useRef<string | null>(null);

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
  const canSave = ready && Boolean(revision.current) && !settings.saving && draftProvider.trim() !== "" && draftModel.trim() !== "";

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
      section: { gap: 8 },
      sectionTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
      danger: { color: theme.colors.statusDanger, fontSize: 12 },
      chips: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      chip: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
      },
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        fontSize: 13,
      },
      modelList: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        overflow: "hidden" as const,
      },
      modelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 9,
      },
      modelDivider: {
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      modelLabel: { color: theme.colors.foreground, fontSize: 13, fontWeight: "500" as const },
      modelMeta: { color: theme.colors.foregroundMuted, fontSize: 11 },
      buttons: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        alignItems: "center" as const,
        gap: 16,
      },
      secondary: { color: theme.colors.foregroundMuted },
      primary: {
        paddingHorizontal: 14,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
        opacity: canSave ? 1 : 0.5,
      },
      primaryLabel: { color: theme.colors.accentForeground },
    }),
    [theme, canSave],
  );

  const missingFromCatalog = !catalog.isLoading && (!selectedEntry || !selectedModel);

  return (
    <Modal title="해설 모델 설정" open={open} onOpenChange={(next) => !next && onClose()}>
      <Modal.Content>
        {!ready ? (
          <Text style={styles.muted}>
            {settings.status === "loading" ? "설정을 불러오는 중…" : `설정을 읽지 못했습니다: ${settings.error}`}
          </Text>
        ) : null}

        {catalog.isLoading ? <Text style={styles.muted}>사용 가능한 모델 목록을 불러오는 중…</Text> : null}
        {catalog.error ? (
          <Text style={styles.danger}>
            모델 목록을 불러오지 못했습니다: {catalog.error instanceof Error ? catalog.error.message : String(catalog.error)}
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
                              ? theme.colors.surface2
                              : hovered
                                ? theme.colors.surface1
                                : theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 13,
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
                  {filteredModels.length === 0 ? (
                    <Text style={[styles.muted, { padding: 12 }]}>일치하는 모델이 없습니다.</Text>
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
                          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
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
                          {selected ? <Icon name="Check" size={15} color={theme.colors.accent} /> : null}
                        </Pressable>
                      );
                    })
                  )}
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
                                  ? theme.colors.surface2
                                  : hovered
                                    ? theme.colors.surface1
                                    : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 13,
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

        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" onPress={onClose}>
            <Text style={styles.secondary}>취소</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={!canSave} onPress={() => void save()} style={styles.primary}>
            <Text style={styles.primaryLabel}>{settings.saving ? "저장 중…" : "저장"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
