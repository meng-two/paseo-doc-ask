import { useSyncExternalStore } from "react";

/**
 * Passages whose explanation or answer is still being written, painted as highlights from the
 * moment the request starts. Kept outside any component, so a view that remounts (an agent tab
 * opened again) still shows them. `key` names the view: a document, a message, a footnote.
 */
export interface PendingPassage {
  id: number;
  text: string;
  /** Kept characters before the passage in the rendered view, to pick the right repeat. */
  hint: number;
  /** Shows the request in the side panel, as a click on the passage does. */
  open?: () => void;
}

/**
 * The opener of the request that started last. A request announces itself as it starts, in the
 * same call that asked, so the box that asked can take it right after and attach it to its passage.
 */
let lastOpener: (() => void) | null = null;

export function announceRequest(open: () => void): void {
  lastOpener = open;
}

/** The opener announced since the last take, if any. */
export function takeAnnouncedRequest(): (() => void) | undefined {
  const open = lastOpener ?? undefined;
  lastOpener = null;
  return open;
}

const NONE: PendingPassage[] = [];
const passages = new Map<string, PendingPassage[]>();
const listeners = new Set<() => void>();
let count = 0;

function emit() {
  for (const listener of listeners) listener();
}

/** Paints `passage` in view `key` until `done` settles. */
export function trackPending(key: string, passage: Omit<PendingPassage, "id">, done: Promise<unknown>): void {
  const id = ++count;
  passages.set(key, [...(passages.get(key) ?? []), { ...passage, id }]);
  emit();
  const remove = () => {
    const next = (passages.get(key) ?? []).filter((p) => p.id !== id);
    if (next.length) passages.set(key, next);
    else passages.delete(key);
    emit();
  };
  done.then(remove, remove);
}

/** The passages pending in view `key`; none without a key. */
export function usePendingPassages(key: string | undefined): readonly PendingPassage[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => (key ? (passages.get(key) ?? NONE) : NONE),
  );
}
