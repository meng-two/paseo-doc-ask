import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readdir, readFile, stat } from "node:fs/promises";
import { notesDirectory } from "./chat-notes";
import { chatNotesAgentId, ownerAgentId } from "../shared/chat";
import type { bookmarksRpc } from "../shared/explain";
import { listBookmarks } from "../shared/markdown";

/** Directories never searched for comment files: dependencies, build output, VCS data. */
const SKIP = new Set(["node_modules", "dist", "build", "out", "obj", "bin", "Library", "Temp", "venv", "__pycache__"]);
const MAX_DEPTH = 12;
const MAX_FILES = 1000;

/**
 * One page of the bookmarked footnotes of every `*.comment.md` under the directories of the
 * workspace's project (all its workspaces, worktrees included), ordered by when they were
 * bookmarked. Bookmarks made before that time was recorded take their comment file's last change.
 */
export async function listWorkspaceBookmarks(
  { workspaceId, order, offset, limit }: RpcInput<typeof bookmarksRpc>,
  { paseo }: PluginHandlerContext,
) {
  const workspace = paseo.workspaces.ref(workspaceId);
  await workspace.refresh();
  if (!workspace.projectId) throw new Error("워크스페이스의 프로젝트를 찾지 못했습니다.");
  const workspaces = await projectWorkspaces(paseo, workspace.projectId);
  const workspaceIds = new Set(workspaces.map((w) => w.id));
  workspaceIds.add(workspaceId);
  const directories = outermost(
    [workspace.current()?.projectRootPath, ...workspaces.map((w) => w.workspaceDirectory)].filter(
      (d): d is string => typeof d === "string" && d.length > 0,
    ),
  );
  const files = new Set<string>();
  for (const directory of directories) for (const file of await findCommentFiles(directory)) files.add(file);
  const items = [];
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const bookmarks = listBookmarks(text);
    if (bookmarks.length === 0) continue;
    const documentPath = await documentOf(file);
    const changed = new Date((await stat(file)).mtimeMs).toISOString();
    for (const bookmark of bookmarks) items.push({ documentPath, ...bookmark, bookmarkedAt: bookmark.bookmarkedAt ?? changed });
  }
  // Footnotes and instructions on the agent conversations of the project's workspaces.
  let agentFiles: string[] = [];
  try {
    agentFiles = (await readdir(notesDirectory(), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && chatNotesAgentId(entry.name) !== null)
      .map((entry) => entry.name);
  } catch {
    // No agent notes yet.
  }
  for (const name of agentFiles) {
    const path = `${notesDirectory()}/${name}`;
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      continue;
    }
    const bookmarks = listBookmarks(text);
    if (bookmarks.length === 0) continue;
    const agentId = chatNotesAgentId(name)!;
    const agent = paseo.agents.ref(ownerAgentId(agentId));
    try {
      await agent.refresh();
    } catch {
      continue;
    }
    if (!agent.workspaceId || !workspaceIds.has(agent.workspaceId)) continue;
    const agentTitle = agent.current()?.title ?? null;
    const changed = new Date((await stat(path)).mtimeMs).toISOString();
    for (const bookmark of bookmarks) {
      items.push({ documentPath: `agent:${agentId}`, agentId, agentTitle, ...bookmark, bookmarkedAt: bookmark.bookmarkedAt ?? changed });
    }
  }
  // ISO times in UTC compare as strings; ties keep document and label order.
  const sign = order === "asc" ? 1 : -1;
  items.sort((a, b) => sign * (a.bookmarkedAt < b.bookmarkedAt ? -1 : a.bookmarkedAt > b.bookmarkedAt ? 1 : 0));
  return { items: items.slice(offset, offset + limit), total: items.length };
}

/** Every workspace of the project, archived ones excluded, background ones included. */
async function projectWorkspaces(paseo: PluginHandlerContext["paseo"], projectId: string) {
  const all = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({
      filter: { projectId, includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    all.push(...page.entries);
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return all;
}

/** `dirs` without trailing slashes, duplicates, or any directory inside another one of them. */
function outermost(dirs: string[]): string[] {
  const normal = [...new Set(dirs.map((d) => d.replace(/\\/g, "/").replace(/\/+$/, "")))].sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const dir of normal) {
    const lower = dir.toLowerCase();
    if (!kept.some((k) => lower === k.toLowerCase() || lower.startsWith(`${k.toLowerCase()}/`))) kept.push(dir);
  }
  return kept;
}

async function findCommentFiles(dir: string, depth = 0, found: string[] = []): Promise<string[]> {
  if (depth > MAX_DEPTH || found.length >= MAX_FILES) return found;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!entry.name.startsWith(".") && !SKIP.has(entry.name)) await findCommentFiles(path, depth + 1, found);
    } else if (entry.isFile() && /\.comment\.md$/i.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

/** The document a comment file belongs to: `a.comment.md` → `a.md`, or `a.markdown` if that exists. */
async function documentOf(commentFile: string): Promise<string> {
  const base = commentFile.replace(/\.comment\.md$/i, "");
  try {
    await stat(`${base}.md`);
    return `${base}.md`;
  } catch {
    try {
      await stat(`${base}.markdown`);
      return `${base}.markdown`;
    } catch {
      return `${base}.md`;
    }
  }
}
