import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import {
  type findFoldersRpc,
  type openInSystemRpc,
  type openWithDefaultAppRpc,
  type revealInSystemRpc,
  SYSTEM_OPENED_FILE,
} from "../shared/links";

/** For each path, the first folder it names: as written, from each base, then under the root. */
export async function findFolders({ bases, root, paths }: RpcInput<typeof findFoldersRpc>) {
  const results: Array<string | null> = [];
  for (const written of paths) {
    const path = expandHome(written);
    const candidates = isAbsolute(path) ? [path] : [...bases, root].map((base) => join(base, path));
    let found: string | null = null;
    for (const candidate of candidates) {
      if (await isDirectory(candidate)) {
        found = resolve(candidate).replace(/\\/g, "/");
        break;
      }
    }
    results.push(found);
  }
  return { results };
}

/**
 * Opens an existing folder in Explorer, Finder, or the desktop's file manager, or an HTML file
 * with the default app for it.
 */
export async function openInSystem({ path }: RpcInput<typeof openInSystemRpc>) {
  if (!isAbsolute(path)) return { opened: false };
  const openable = SYSTEM_OPENED_FILE.test(path) ? await isFile(path) : await isDirectory(path);
  if (!openable) return { opened: false };
  const [command, args] =
    process.platform === "win32"
      ? ["explorer.exe", [resolve(path)]]
      : process.platform === "darwin"
        ? ["open", [path]]
        : ["xdg-open", [path]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  return { opened: true };
}

/** Shows an existing file or folder selected in the file manager; Linux opens its folder. */
export async function revealInSystem({ path: written }: RpcInput<typeof revealInSystemRpc>) {
  const path = expandHome(written);
  if (!isAbsolute(path) || /"/.test(path) || !(await exists(path))) return { opened: false };
  const full = resolve(path);
  if (process.platform === "win32") {
    // Verbatim, so the quotes reach Explorer as written: it needs `/select,"C:\a b"` for spaces.
    launch("explorer.exe", [`/select,"${full}"`], true);
  } else if (process.platform === "darwin") {
    launch("open", ["-R", full]);
  } else {
    launch("xdg-open", [dirname(full)]);
  }
  return { opened: true };
}

/** Opens an existing file or folder with the system's default app for it. */
export async function openWithDefaultApp({ path: written }: RpcInput<typeof openWithDefaultAppRpc>) {
  const path = expandHome(written);
  // `%` would expand inside cmd's quotes.
  if (!isAbsolute(path) || /["%]/.test(path) || !(await exists(path))) return { opened: false };
  const full = resolve(path);
  if (process.platform === "win32") launch("cmd.exe", ["/d", "/c", "start", '""', `"${full}"`], true);
  else launch(process.platform === "darwin" ? "open" : "xdg-open", [full]);
  return { opened: true };
}

function launch(command: string, args: string[], verbatim = false): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsVerbatimArguments: verbatim });
  child.on("error", () => {});
  child.unref();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** `path` with a leading `~` turned into the home folder. */
export function expandHome(path: string): string {
  return path === "~" || /^~[\\/]/.test(path) ? join(homedir(), path.slice(1)) : path;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
