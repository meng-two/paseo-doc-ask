import type { PluginServerContext } from "@getpaseo/plugin/server";
import { launchReview } from "./server/review";
import { reviewLaunchRpc } from "./shared/review";
import { commentTools } from "./server/agent-tools";
import { listWorkspaceBookmarks } from "./server/bookmarks";
import { readChatNotes, writeChatNotes } from "./server/chat-notes";
import { readComments, writeComments } from "./server/comments";
import { commitFootnotes } from "./server/commit";
import {
  cancelExplain,
  createExplain,
  explainSession,
  resetAllContexts,
  resetContext,
  retireInMemoryPools,
  setModelConfigReader,
  waitExplain,
} from "./server/explainer";
import { loadImage, saveImage } from "./server/image-store";
import { readImage } from "./server/images";
import { findFolders, openInSystem, openWithDefaultApp, revealInSystem } from "./server/folders";
import { resolveLinks } from "./server/links";
import { permissionPrompts } from "./server/prompts";
import { followAnswer } from "./server/stream";
import { listenTempNotes, readTempNotes, writeTempNotes } from "./server/temp-notes";
import { readWebNotes, writeWebNotes } from "./server/web-notes";
import { openWebWorkspace } from "./server/web-workspace";
import {
  bookmarksRpc,
  commentsReadRpc,
  commentsWriteRpc,
  commitRpc,
  defaultModelConfig,
  explainCancelRpc,
  explainWaitRpc,
  explainRpc,
  explainSessionRpc,
  explainStream,
  type ExplainerRole,
  promptSettings,
  roleModelSettings,
  sessionModelSettings,
  resetAllRpc,
  resetRpc,
  sameModelConfig,
} from "./shared/explain";
import { findFoldersRpc, openInSystemRpc, openWithDefaultAppRpc, resolveLinksRpc, revealInSystemRpc } from "./shared/links";
import { chatNotesReadRpc, chatNotesWriteRpc, chatSettings, directivesSearchRpc } from "./shared/chat";
import { permissionPromptsStream, permissionRespondRpc } from "./shared/permission";
import { tempNotesChangedStream, tempNotesReadRpc, tempNotesWriteRpc } from "./shared/temp-notes";
import { notesListSettings } from "./shared/notes-list";
import { imageLoadRpc, imageSaveRpc } from "./shared/images";
import { imageReadRpc } from "./shared/visuals";
import { webNotesReadRpc, webNotesWriteRpc, webWorkspaceRpc } from "./shared/web";

/** Shortest time between two drafts of an answer sent to the app. */
const STREAM_INTERVAL_MS = 100;

export default function contribute(server: PluginServerContext) {
  server.registerSettings(chatSettings);
  server.registerSettings(notesListSettings);
  const settings = server.registerSettings(promptSettings);
  server.registerSettings(sessionModelSettings);
  const stopModelWatches = (["explain", "path"] as ExplainerRole[]).map((role) => {
    const modelConfig = server.registerSettings(roleModelSettings[role]);
    setModelConfigReader(async () => {
      const state = await modelConfig.read();
      return state.status === "ready" ? state.values : defaultModelConfig(role);
    }, role);
    let lastModel = defaultModelConfig(role);
    let seeded = false;
    void modelConfig.read().then((state) => {
      if (!seeded && state.status === "ready") {
        lastModel = state.values;
        seeded = true;
      }
    });
    return modelConfig.subscribe((next) => {
      if (next.status === "ready") {
        if (!sameModelConfig(lastModel, next.values)) {
          lastModel = next.values;
          void retireInMemoryPools(role);
        }
        seeded = true;
      }
    });
  });
  const readExtraPrompt = async () => {
    const state = await settings.read();
    return state.status === "ready" ? state.values.extraPrompt : "";
  };
  server.handle(explainRpc, createExplain(readExtraPrompt));
  server.handle(explainStream, ({ requestId }, { push, signal }) => {
    // Sends at most one draft per interval; the finished answer arrives through explainRpc.
    let latest = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = followAnswer(requestId, (text) => {
      latest = text;
      timer ??= setTimeout(() => {
        timer = undefined;
        void push({ text: latest });
      }, STREAM_INTERVAL_MS);
    });
    signal.addEventListener(
      "abort",
      () => {
        stop();
        if (timer) clearTimeout(timer);
      },
      { once: true },
    );
  });
  server.handle(explainWaitRpc, waitExplain);
  server.handle(explainCancelRpc, cancelExplain);
  server.handle(explainSessionRpc, explainSession);
  server.handle(resetRpc, resetContext);
  server.handle(resetAllRpc, resetAllContexts);
  server.handle(commitRpc, commitFootnotes);
  server.handle(commentsReadRpc, readComments);
  server.handle(commentsWriteRpc, writeComments);
  server.handle(bookmarksRpc, listWorkspaceBookmarks);
  server.handle(resolveLinksRpc, resolveLinks);
  server.handle(findFoldersRpc, findFolders);
  server.handle(openInSystemRpc, openInSystem);
server.handle(reviewLaunchRpc, launchReview);
  server.handle(revealInSystemRpc, revealInSystem);
  server.handle(openWithDefaultAppRpc, openWithDefaultApp);
  server.handle(chatNotesReadRpc, readChatNotes);
  server.handle(chatNotesWriteRpc, writeChatNotes);
  server.handle(directivesSearchRpc, () => ({ items: [] }));
  server.handle(imageReadRpc, readImage);
  server.handle(imageSaveRpc, saveImage);
  server.handle(imageLoadRpc, loadImage);
  server.handle(tempNotesReadRpc, readTempNotes);
  server.handle(tempNotesWriteRpc, writeTempNotes);
  server.handle(tempNotesChangedStream, ({ file }, { push, signal }) => {
    const stop = listenTempNotes(file, (notes) => void push({ notes }));
    signal.addEventListener("abort", stop, { once: true });
  });
  server.handle(webNotesReadRpc, readWebNotes);
  server.handle(webNotesWriteRpc, writeWebNotes);
  server.handle(webWorkspaceRpc, openWebWorkspace);
  server.handle(permissionPromptsStream, (_input, { push, signal }) => {
    const stop = permissionPrompts.listen((prompts) => void push({ prompts }));
    signal.addEventListener("abort", stop, { once: true });
  });
  // Agents read and handle the reader's footnotes through tools instead of editing the files.
  server.addHook("agent.open.before", async ({ request }) => ({ ...request, tools: [...request.tools, ...commentTools] }));
  server.handle(permissionRespondRpc, ({ id, allow }) => ({ answered: permissionPrompts.respond(id, allow) }));
  return () => {
    for (const stop of stopModelWatches) stop();
  };
}
