import { useSyncExternalStore } from "react";

/**
 * What the side panel's footnote list shows beside the footnotes themselves: the questions still
 * being answered (a row with a spinner) and the answers not yet read (a green dot). Kept outside
 * any component, keyed by the source the list follows: a document path or `agent:<id>`.
 */

/** The dot on a footnote whose answer has not been read yet. */
export const UNREAD_COLOR = "rgb(34, 197, 94)";

export interface PendingRequest {
  id: number;
  title: string;
  /** The footnote a follow-up joins: its row shows the spinner instead of a row of its own. */
  note?: string;
  /** Shows the request in the side panel. */
  open?: () => void;
}

const NO_REQUESTS: PendingRequest[] = [];
const requests = new Map<string, PendingRequest[]>();
let requestCount = 0;

/** Unread footnote labels by source, kept across reloads (web). */
const UNREAD_KEY = "paseo-doc-ask:unread";
const storage = (globalThis as unknown as {
  localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}).localStorage;
const NO_UNREAD: ReadonlySet<string> = new Set();
const unread = new Map<string, ReadonlySet<string>>(loadUnread());

function loadUnread(): [string, ReadonlySet<string>][] {
  try {
    const stored = JSON.parse(storage?.getItem(UNREAD_KEY) ?? "{}") as Record<string, string[]>;
    return Object.entries(stored).map(([source, labels]) => [source, new Set(labels)]);
  } catch {
    return [];
  }
}

function saveUnread(): void {
  const out: Record<string, string[]> = {};
  for (const [source, labels] of unread) out[source] = [...labels];
  try {
    storage?.setItem(UNREAD_KEY, JSON.stringify(out));
  } catch {
    // Storage full or unavailable: unread marks last until the app reloads.
  }
}

/** The row the list should scroll to next, by source; `seq` changes on every request. */
export interface RevealTarget {
  seq: number;
  /** A footnote label, or `pending:<id>` for a request still being answered. */
  row: string;
}
const reveals = new Map<string, RevealTarget>();
let revealCount = 0;

const listeners = new Set<() => void>();
function emit() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function reveal(source: string, row: string) {
  reveals.set(source, { seq: ++revealCount, row });
}

/** Row key of a pending request, as `RevealTarget.row` names it. */
export function pendingRow(request: PendingRequest): string {
  return request.note ?? `pending:${request.id}`;
}

/**
 * Lists a question in `source` until it is answered. Call the returned function with the label of
 * the footnote the answer went into (none when it failed): that footnote becomes unread, and the
 * list scrolls to it.
 */
export function startRequest(source: string, request: Omit<PendingRequest, "id">): (note?: string) => void {
  const entry: PendingRequest = { ...request, id: ++requestCount };
  requests.set(source, [...(requests.get(source) ?? []), entry]);
  reveal(source, pendingRow(entry));
  emit();
  let done = false;
  return (note) => {
    if (done) return;
    done = true;
    const next = (requests.get(source) ?? []).filter((r) => r.id !== entry.id);
    if (next.length) requests.set(source, next);
    else requests.delete(source);
    if (note !== undefined) {
      unread.set(source, new Set([...(unread.get(source) ?? []), note]));
      saveUnread();
      reveal(source, note);
    }
    emit();
  };
}

/** Marks footnote `label` of `source` as read. */
export function markRead(source: string, label: string): void {
  const labels = unread.get(source);
  if (!labels?.has(label)) return;
  const next = new Set(labels);
  next.delete(label);
  if (next.size) unread.set(source, next);
  else unread.delete(source);
  saveUnread();
  emit();
}

export function usePendingRequests(source: string | undefined): readonly PendingRequest[] {
  return useSyncExternalStore(subscribe, () => (source ? (requests.get(source) ?? NO_REQUESTS) : NO_REQUESTS));
}

export function useUnread(source: string | undefined): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => (source ? (unread.get(source) ?? NO_UNREAD) : NO_UNREAD));
}

export function useRevealTarget(source: string | undefined): RevealTarget | undefined {
  return useSyncExternalStore(subscribe, () => (source ? reveals.get(source) : undefined));
}
