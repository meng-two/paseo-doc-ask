# paseo-doc-ask

[한국어](README.ko.md)

A [Paseo](https://paseo.sh) plugin for reading Markdown with an AI at your side. Select text in a document or an agent reply, ask for an explanation or a visual, and keep the answer as a footnote.

![Selecting text in a document opens the input box](docs/images/document-popup.png)

![An explanation saved as a highlighted footnote, shown in the side panel](docs/images/document-footnote-panel.png)

![In an agent reply: an instruction (pink), a temporary note (blue), and the input box](docs/images/chat-instruction-temp-note.png)

## Install

```bash
paseo plugin add git:meng-two/paseo-doc-ask
```

Plugins must be enabled on the daemon (**Settings → Plugins → Enable plugins**). Requires Paseo `>=0.20.0` and npm on the daemon's `PATH`.

## Usage

- Open a `.md` file and pick the **문서 질문** panel.
- Select text in Preview. An input box opens.
  - **Ctrl+Enter**: ask (empty input = explain)
  - **Enter**: save an instruction (지시), no AI now. It goes with your next question on the document (toggle per instruction); click its pink passage to edit it.
  - Buttons: explain/ask (asks if there is input, explains if empty), visualize, absolute path, instruction, session
  - **Absolute path**: finds the absolute path of the file or folder the passage refers to.
  - **Session**: always opens a dialog for the model, the target (new session by default; **Shift+click** preselects the open one), and extra guidance, then sends the passage and your text to the chosen session agent (the open one is the agent last created on that document or conversation). A new agent on an agent reply copies that agent's model settings; on a document you pick the model and approval mode. The new tab opens at the right end of the workspace. The passage keeps a **세션** item; clicking the passage or the item in the 주석 panel opens that session.
  - Closing the box with text in it, without sending, keeps it as a **draft note** (blue passage; click to continue, delete with the trash button or by clearing the text). It never reaches the AI or the document.
- Answers are saved as a highlight (`==text==[^n]`) in the document, and the footnote body goes to `<name>.comment.md` next to it.
- The side **주석** panel lists footnotes. You can ask follow-ups, bookmark, add memos, or delete.
  - Follow-ups can carry the footnote's unused instructions (separate switch). Add, edit, or delete instructions inside a footnote.
  - **북마크만** switch: show only bookmarked items. Drag the list/detail border to resize.
  - Buttons above the list: show footnotes and instructions **separately or mixed**, in **ascending or descending** order. The choice applies to every document and conversation.
  - Opening a footnote focuses the follow-up box.
- The **북마크** panel lists bookmarks from documents and agent conversations across the workspace's project (all its workspaces and worktrees).
- **Right-click** a selection, inline code, or file link: a path menu (open, open beside, open with default app, copy path / relative path, AI path search).
  - **Alt+right-click**: start the AI path search directly.
- Model settings per role: explainer model and file path search model.
- Agent tools: `comments_list`, `comments_get`, `comments_pending`, `comments_mark_used`, `comments_set_excluded`, `comments_reply`, `comments_add` let agents read and answer footnotes.
- With [paseo-textarea](https://github.com/meng-two/paseo-textarea) installed, its editing keys (Shift+Enter list continuation, Tab indent, Ctrl+D, Alt+Up/Down, bracket wrapping, `->` arrows, …) also work in the input box, follow-up, memo, and prompt fields.
- Agent replies: turn on **대화 주석 켜기** in the Command Center (Ctrl/⌘K). Notes on replies can be attached to your next message automatically.
  - Instructions link to their answers through the `[지시 N]` markers the agent writes: hover either side to see the other, and jump between them.

## Chrome extension

`chrome/` holds a Chrome extension that brings the same flow to web pages (branch `chrome-extension`).

- Build: `npm install && npm run build` in `chrome/`, then load `chrome/dist` as an unpacked extension.
- Drag on a page to explain, visualize, or ask; answers appear in the side panel (Ctrl+Shift+Y).
- Right-click menu **문서 질문**: ask, explain, visualize, translate.
- Translate uses a local OpenAI-compatible LLM (default `http://127.0.0.1:8000/v1`).
- First connection: register the extension's origin on the daemon as the setup guide shows.

See [OVERVIEW.md](OVERVIEW.md) for full details.

## Notes

- **Edits your files**: it adds highlights and footnote refs to the document and creates `*.comment.md` files.
- **Sends data to Claude**: the document path and content, the selection, your question, and your custom prompt go to Paseo's Claude provider. It runs hidden helper agents, up to 4 per workspace, plus a one-off agent per AI path search.
- Read tools are auto-approved. Other tool requests need your approval in the app and are denied after 5 minutes.
- Selection and tooltips work on desktop and web only.
- Reply annotations and note injection depend on Paseo's internal UI markup, so a Paseo update can break them. They are off by default.
