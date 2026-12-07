/**
 * The content script runs in every frame of a tab. A frame of the same site as the tab (such as
 * a Naver blog post, shown in an iframe) works for the tab's page: its footnotes are the page's.
 * A frame of another site cannot read the tab's address and is left alone.
 */

/** The tab's address, or null in a frame of another site. */
export function topHref(): string | null {
  if (window === window.top) return location.href;
  try {
    return window.top!.location.href;
  } catch {
    return null;
  }
}

/** The tab's title, as the tab shows it. */
export function topTitle(): string {
  try {
    return window.top!.document.title || document.title;
  } catch {
    return document.title;
  }
}
