import assert from "node:assert/strict";
import { test } from "node:test";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { snapshotEntries } from "../shared/provider-snapshot.ts";

const thinkingOptions = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
const entries = [
  {
    provider: "claude",
    enabled: true,
    status: "ready",
    models: [
      { id: "a", label: "A", thinkingOptions, defaultThinkingOptionId: "high" },
      { id: "b", label: "B", thinkingOptions, defaultThinkingOptionId: "high" },
      { id: "c", label: "C" },
    ],
  },
  { provider: "pi", enabled: true, status: "loading", models: undefined },
];

test("snapshotEntries expands the compact form the app passes through", () => {
  assert.deepEqual(snapshotEntries({ entries: [], compactSnapshot: compactProviderSnapshot(entries) }), entries);
});

test("snapshotEntries keeps entries that are already expanded", () => {
  assert.equal(snapshotEntries({ entries }), entries);
});
