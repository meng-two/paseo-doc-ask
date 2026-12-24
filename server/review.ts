import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { reviewLaunchRpc } from "../shared/review";

/** A project's own copy of the review app, relative to its root. */
const APP = join("tool", "review", "app");
/** The shared review app, for projects without their own copy. */
const SHARED_APP = join(homedir(), ".claude", "stack", "flutter", "tools", "review", "app");
const ELECTRON = join("node_modules", "electron", "dist", "electron.exe");

/**
 * Opens the review app on a review list: the copy in the nearest folder above the list that has
 * tool/review/app, otherwise the shared one. Electron starts detached and without a console: the daemon
 * runs inside Electron with ELECTRON_RUN_AS_NODE, which would make electron.exe a plain Node, and
 * an attached console would show a window that closes the app with it. windowsHide must stay off:
 * it sets SW_HIDE in the startup info, and Windows applies that to the app's first window, so the
 * review window would stay hidden.
 */
export async function launchReview({ path, bases }: RpcInput<typeof reviewLaunchRpc>) {
  const list = await findList(path, bases);
  if (!list) return { ok: false, message: `점검 목록을 찾을 수 없습니다: ${path}` };
  const app = await findApp(list);
  if (!app) return { ok: false, message: `점검 앱을 찾을 수 없습니다: ${SHARED_APP}` };
  const electron = join(app, ELECTRON);
  if (!(await exists(electron))) {
    const installed = await installElectron(app);
    if (!installed) return { ok: false, message: `Electron 설치에 실패했습니다: ${app}` };
  }
  const env: Record<string, string | undefined> = { ...process.env, ELECTRON_NO_ATTACH_CONSOLE: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [app, list], { detached: true, stdio: "ignore", windowsHide: false, env });
  child.on("error", (cause) => console.error("[doc-ask] review app failed to start", cause));
  child.unref();
  return { ok: true, message: `점검 앱을 엽니다: ${list}` };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function findList(path: string, bases: string[]): Promise<string | null> {
  const candidates = isAbsolute(path) ? [path] : bases.filter(Boolean).map((base) => resolve(base, path));
  for (const candidate of candidates) if (await exists(candidate)) return candidate;
  return null;
}

async function findApp(list: string): Promise<string | null> {
  let dir = dirname(list);
  for (;;) {
    if (await exists(join(dir, APP, "main.js"))) return join(dir, APP);
    const parent = dirname(dir);
    if (parent === dir) return (await exists(join(SHARED_APP, "main.js"))) ? SHARED_APP : null;
    dir = parent;
  }
}

/** npm 11 skips install scripts, so electron's own download runs separately. */
async function installElectron(app: string): Promise<boolean> {
  const run = (command: string) =>
    new Promise<boolean>((done) => {
      const child = spawn(command, [], { cwd: app, shell: true, windowsHide: true, stdio: "ignore" });
      child.on("exit", (code) => done(code === 0));
      child.on("error", () => done(false));
    });
  return (await run("npm install")) && (await run("node node_modules/electron/install.js")) && exists(join(app, ELECTRON));
}
