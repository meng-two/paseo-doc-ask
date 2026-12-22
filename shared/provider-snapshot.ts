interface ThinkingSet<Option> {
  options: Option[];
  defaultOptionId?: string;
}

interface CompactModel {
  thinkingSet?: number;
}

/**
 * The provider entries of a snapshot response. The Paseo app hands plugins the host's compact form
 * as is: `entries` is empty, and `compactSnapshot` holds the entries, whose models name a shared
 * set of thinking options by index.
 */
export function snapshotEntries<
  Entry extends { models?: unknown[] },
  Compact extends { models?: CompactModel[] },
  Option,
>(snapshot: {
  entries: Entry[];
  compactSnapshot?: { entries: Compact[]; thinkingSets: ThinkingSet<Option>[] };
}): Entry[] {
  const compact = snapshot.compactSnapshot;
  if (!compact || snapshot.entries.length > 0) return snapshot.entries;
  return compact.entries.map((entry) => ({
    ...entry,
    models: entry.models?.map(({ thinkingSet, ...model }) => {
      const set = thinkingSet === undefined ? undefined : compact.thinkingSets[thinkingSet];
      if (!set) return model;
      return {
        ...model,
        thinkingOptions: set.options,
        ...(set.defaultOptionId === undefined ? {} : { defaultThinkingOptionId: set.defaultOptionId }),
      };
    }),
  })) as unknown as Entry[];
}
