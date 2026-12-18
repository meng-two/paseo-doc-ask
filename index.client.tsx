import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CHAT_MESSAGE_KIND, ChatMessage, chatMessageSchema } from "./client/chat-message";
import { REVIEW_MESSAGE_KIND, ReviewMessage, reviewMessageSchema } from "./client/review-message";
import { chatAnnotationsEnabled, initChatAnnotations, setChatAnnotations } from "./client/chat-toggle";
import { installCommentPills } from "./client/comment-pill";
import { BookmarksPanel } from "./client/bookmarks-panel";
import { DocAskPanel } from "./client/doc-ask-panel";
import { installExplorerAutoOpen } from "./client/explorer-auto-open";
import { BOOKMARKS_PANEL_ID, NOTES_PANEL_ID, setPluginClient } from "./client/host";
import { NotesPanel } from "./client/notes-panel";
import { QuestionCardNotes } from "./client/question-card";
import { installPermissionPrompts, withPermissionDialog } from "./client/permission-dialog";
import { SESSIONS_SCREEN_ID, SessionsScreen } from "./client/sessions-screen";
import { DirectiveAttachments, installChipRemoval } from "./client/directive-attachment";
import { keepExplorerMinWidth, preferUncommittedChanges } from "./client/web";
import { directivesSource } from "./shared/chat";

export default function contribute(client: PluginClientContext) {
  setPluginClient(client);
  const removals = [
    client.addFilePanel({
      id: "doc-ask",
      title: "문서 질문",
      icon: "MessageCircleQuestion",
      files: { extensions: ["md", "markdown"] },
      Component: withPermissionDialog(DocAskPanel),
    }),
    client.addWorkspacePanel({
      id: NOTES_PANEL_ID,
      title: "주석",
      icon: "NotebookPen",
      locations: ["explorer", "workspace"],
      Component: withPermissionDialog(NotesPanel),
    }),
    client.addWorkspacePanel({
      id: BOOKMARKS_PANEL_ID,
      title: "북마크",
      icon: "Bookmark",
      locations: ["explorer", "workspace"],
      Component: BookmarksPanel,
    }),
    client.addScreen({ id: SESSIONS_SCREEN_ID, title: "질문 세션", Component: SessionsScreen }),
    installPermissionPrompts(client),
    client.addCommandCenterItem({
      id: "open-bookmarks",
      title: "각주 북마크 열기",
      icon: "Bookmark",
      keywords: ["북마크", "각주", "bookmark", "footnote"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: BOOKMARKS_PANEL_ID });
      },
    }),
    // The renderer stays registered so rows drawn while annotations were on keep rendering; the
    // transformer that produces them follows the "대화 주석" setting.
    client.addTimelineRenderer({
      kind: CHAT_MESSAGE_KIND,
      version: 1,
      schema: chatMessageSchema,
      Component: ChatMessage,
    }),
    client.addTimelineRenderer({
      kind: REVIEW_MESSAGE_KIND,
      version: 1,
      schema: reviewMessageSchema,
      Component: ReviewMessage,
    }),
    initChatAnnotations(client),
    installCommentPills(client),
    // Every Explorer tab, built-in ones included, keeps the right sidebar at least 450px wide.
    keepExplorerMinWidth(450),
    // 변경사항 opens on 커밋되지 않음 instead of 모든 변경 사항.
    preferUncommittedChanges(),
    // Opens the right sidebar (Explorer) whenever an agent or file tab gets focus while it is closed.
    installExplorerAutoOpen(client),
    // Selections in the agent's pending question card, followed from its composer.
    client.addComposerItem({ id: "question-card-notes", Component: QuestionCardNotes }),
    // Instructions (the reader's comments) exist only on answers this plugin draws, so they go
    // out only while it draws them: as a chip in the agent's composer.
    client.addAttachmentSource(directivesSource),
    client.addComposerItem({ id: "directive-attachments", Component: DirectiveAttachments }),
    installChipRemoval(),
    client.addCommandCenterItem({
      id: "toggle-chat-notes",
      title: "대화 주석 켜기/끄기",
      icon: "NotebookPen",
      keywords: ["주석", "각주", "대화", "annotate", "footnote"],
      context: "global",
      async onSelect() {
        await setChatAnnotations(!chatAnnotationsEnabled());
      },
    }),
  ];
  return () => {
    for (const remove of removals) remove();
    setPluginClient(null);
  };
}
