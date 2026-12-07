# paseo-doc-ask

[한국어](README.ko.md)

A [Paseo](https://paseo.sh) plugin for reading Markdown with an AI at your side. Select text in a document or an agent reply, ask for an explanation or a visual, and keep the answer as a footnote.

![Selecting text in a document opens the input box](docs/images/document-popup.png)

![An explanation saved as a highlighted footnote, shown in the side panel](docs/images/document-footnote-panel.png)

![In an agent reply: an instruction (pink), a temporary note (blue), and the input box](docs/images/chat-instruction-temp-note.png)

## Install

```bash
paseo plugin add git:nasus1263/paseo-doc-ask
```

Plugins must be enabled on the daemon (**Settings → Plugins → Enable plugins**). Requires Paseo `>=0.20.0` and npm on the daemon's `PATH`.

## Usage

- Open a `.md` file and pick the **문서 질문** panel.
- Select text in Preview. An input box opens.
  - **Enter**: ask (empty input = explain)
  - **Ctrl+Enter**: save an instruction (지시), no AI now. It goes with your next question on the document (toggle per instruction); click its pink passage to edit it.
  - Buttons: explain, visualize, ask, instruction, new session
  - **Session**: sends the passage and your text to the session agent last created on that document or conversation. With none, a gone one, or **Shift+click**, it creates a new Paseo agent: on an agent reply it copies that agent's model settings; on a document a dialog asks for the model and approval mode. The new tab opens at the right end of the workspace. The passage keeps a **세션** item; clicking the passage or the item in the 주석 panel opens that session.
  - Closing the box with text in it, without sending, keeps it as a **draft note** (blue passage; click to continue, delete with the trash button or by clearing the text). It never reaches the AI or the document.
- Answers are saved as a highlight (`==text==[^n]`) in the document, and the footnote body goes to `<name>.comment.md` next to it.
- The side **주석** panel lists footnotes. You can ask follow-ups, bookmark, add memos, or delete.
- With [paseo-textarea](https://github.com/nasus1263/paseo-textarea) installed, its editing keys (Shift+Enter list continuation, Tab indent, Ctrl+D, Alt+Up/Down, bracket wrapping, `->` arrows, …) also work in the input box, follow-up, memo, and prompt fields.
- Agent replies: turn on **대화 주석 켜기** in the Command Center (Ctrl/⌘K). Notes on replies can be attached to your next message automatically.

See [OVERVIEW.md](OVERVIEW.md) for full details.

## Notes

- **Edits your files**: it adds highlights and footnote refs to the document and creates `*.comment.md` files.
- **Sends data to Claude**: the document path and content, the selection, your question, and your custom prompt go to Paseo's Claude provider. It runs hidden helper agents, up to 4 per workspace.
- Read tools are auto-approved. Other tool requests need your approval in the app and are denied after 5 minutes.
- Selection and tooltips work on desktop and web only.
- Reply annotations and note injection depend on Paseo's internal UI markup, so a Paseo update can break them. They are off by default.
