import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { extractLinkTokens } from "./links";

/**
 * Developer review launcher links. An agent writes a plain Markdown link to a review list,
 * `[점검: 제목](verify_runs/<폴더>/review.json)`; the answer shows it as a button that opens the
 * project's review app (tool/review/app, Electron) on that list. Without this plugin the link
 * stays an ordinary file link.
 */
export interface ReviewLink {
  /** The link text as written. */
  label: string;
  /** The link target as written (decoded), relative to the agent's folder or the workspace. */
  path: string;
}

const REVIEW_FILE = /(^|[\\/])review\.json$/i;

/** Links to review lists in `text`, in order. */
export function extractReviewLinks(text: string): ReviewLink[] {
  return extractLinkTokens(text)
    .filter((token) => token.kind === "link" && REVIEW_FILE.test(token.target.path))
    .map((token) => ({ label: token.label, path: token.target.path }));
}

export function hasReviewLink(text: string): boolean {
  return extractReviewLinks(text).length > 0;
}

/** Opens the review app on a review list. `bases` are tried in order for a relative path. */
export const reviewLaunchRpc = defineRpc({
  name: "doc-ask.review-launch",
  input: z.object({ path: z.string(), bases: z.array(z.string()) }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
