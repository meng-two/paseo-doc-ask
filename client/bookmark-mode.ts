/**
 * The side panel's "북마크만" switch, per document or conversation (`path`, as `agent:<id>` or a
 * file path): the list shows only bookmarked items, and questions and instructions added while it
 * is on start bookmarked. Kept in the browser (web).
 */
const KEY = "paseo-doc-ask:bookmark-only";
const storage = (globalThis as unknown as {
  localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}).localStorage;

let paths: Set<string> = (() => {
  try {
    return new Set(JSON.parse(storage?.getItem(KEY) ?? "[]") as string[]);
  } catch {
    return new Set<string>();
  }
})();
const listeners = new Set<() => void>();

export function bookmarkOnly(path: string): boolean {
  return paths.has(path);
}

export function setBookmarkOnly(path: string, on: boolean): void {
  paths = new Set(paths);
  if (on) paths.add(path);
  else paths.delete(path);
  storage?.setItem(KEY, JSON.stringify([...paths]));
  for (const listener of listeners) listener();
}

export function onBookmarkOnlyChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Meta to start a new footnote with: bookmarked now, when `path`'s switch is on. */
export function startBookmark(path: string): { bookmark?: true; bookmarkedAt?: string } {
  return paths.has(path) ? { bookmark: true, bookmarkedAt: new Date().toISOString() } : {};
}
