<p align="center">
  <img src="docs/banner.png" alt="PaperAI: for people who hate paperwork" width="100%">
</p>

<p align="center">
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-7c6ff7">
  <img alt="Electron 30" src="https://img.shields.io/badge/Electron-30-7c6ff7">
  <img alt="Runs on llama.cpp" src="https://img.shields.io/badge/runs%20on-llama.cpp-7c6ff7">
  <img alt="100% local" src="https://img.shields.io/badge/data-100%25%20local-34d399">
  <img alt="Languages: English, German" src="https://img.shields.io/badge/UI-English%20%C2%B7%20Deutsch-34d399">
  <a href="LICENSE"><img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-a8a8b8"></a>
</p>

PaperAI is a desktop app for people who hate paperwork. Put a stack of mail into
your scanner and walk away: a vision language model running on your own graphics
card reads every page, splits the stack into separate letters, files each one by
category, sender and date, and puts the deadlines it finds into a calendar.
Afterwards you can search everything or simply ask.

Your documents never leave your computer. There is no cloud, no account and no
telemetry. Web search for the chat is optional and off until you switch it on.

<p align="center">
  <img src="docs/screenshots/vault.png" alt="The vault: documents sorted by category, with the details of one letter" width="100%">
</p>

<p align="center"><sub>All screenshots show made-up documents and offers.</sub></p>

## What it does

- **Inbox folder.** Point your scanner at a folder. PaperAI notices new scans,
  waits until the graphics card is free and works through them on its own, also
  while the window is closed.
- **Stack splitting.** Scan twenty pages in one go. The model decides where one
  letter ends and the next begins and cuts the PDF accordingly. Empty back sides
  are detected and skipped.
- **Reading.** PDFs with a text layer are read directly. Scans and photos are
  transcribed by the model, page by page.
- **Filing.** Every document gets a category, sender, type and date, a readable
  file name and a place in a plain folder tree you can browse without the app:
  `vault/Bank/Example_Bank/2026/2026-11-14_Example_Bank_Price_change_notice.pdf`
- **Deadlines.** Payment dates, cancellation periods and objection deadlines land
  in a calendar, linked to the letter they come from.
- **Review, not trust.** Anything the model was unsure about is still filed, but
  marked for review. One click confirms it, an edit moves the file to the right
  place.
- **Chat.** Ask questions across all documents and get answers with the source
  letters attached.
- **Web search, if you want it.** Ask whether your electricity contract is still a
  good deal: the model takes the key facts from your documents, looks up current
  offers and compares them, with numbered sources. You decide per question.
- **Phone.** A small web page in your home network (or over Tailscale) lets you
  photograph a letter, check deadlines and chat from the sofa.
- **English and German.** The interface follows your system language and can be
  switched in the header. Documents can be in any language the model reads.

## How a stack travels

```mermaid
flowchart LR
  A["Scanner · phone · drag and drop"] --> B["Inbox folder"]
  B --> C["Read pages<br>text layer or OCR"]
  C --> D["Split the stack<br>into documents"]
  D --> E["Classify<br>category · sender · type · date"]
  E --> F["Find deadlines"]
  F --> G[("Vault<br>files + SQLite")]
  G --> H["Search · Calendar · Chat"]
```

One model does all of it: [Qwen3.8-27B](https://huggingface.co/Qwen/Qwen3.8-27B)
with its vision projector, served by a
[llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server` that PaperAI
starts when it has work and stops again after ten idle minutes, so the graphics
card is free for other things in between.

## Screenshots

| Deadlines | Chat |
| --- | --- |
| <img src="docs/screenshots/deadlines.png" alt="Calendar with open deadlines"> | <img src="docs/screenshots/chat.png" alt="Chat answer with the source documents"> |

| Review | Inbox at work |
| --- | --- |
| <img src="docs/screenshots/review.png" alt="A document marked for review"> | <img src="docs/screenshots/inbox.png" alt="Import tab with the inbox working through a scan"> |

<p align="center">
  <img src="docs/screenshots/web.png" alt="Chat answer that compares a contract with offers from the web, with sources" width="100%">
</p>

<p align="center">
  <img src="docs/screenshots/mobile-chat.png" alt="Mobile page: chat" width="24%">
  &nbsp;
  <img src="docs/screenshots/mobile-deadlines.png" alt="Mobile page: deadlines" width="24%">
  &nbsp;
  <img src="docs/screenshots/mobile-import.png" alt="Mobile page: import" width="24%">
  &nbsp;
  <img src="docs/screenshots/settings.png" alt="Settings" width="22%">
</p>

## Getting started

### 1. Requirements

- Windows 10 or 11
- [Node.js](https://nodejs.org) 18 or newer
- [Visual C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)
  (needed once to compile `better-sqlite3` for Electron)
- A graphics card with a Vulkan driver. The recommended model needs roughly 20 GB
  of graphics memory to run completely on the card. With less, llama.cpp moves
  part of it to the CPU: same results, much slower.

### 2. Get the code

```bat
git clone https://github.com/IvenPohle/Paper-AI.git
cd Paper-AI
```

### 3. Set up the AI

The model and the server are not part of this repository. Put them into the
`llm` folder:

```
llm/
  bin/      llama-server.exe and the DLLs next to it
  models/   the model (.gguf) and its vision projector (mmproj .gguf)
```

1. **llama.cpp**: download `llama-b9585-bin-win-vulkan-x64.zip` from the
   [llama.cpp release b9585](https://github.com/ggml-org/llama.cpp/releases/tag/b9585)
   and unpack its contents into `llm/bin`. That is the version PaperAI was
   developed with.
2. **Model**: download these two files from
   [unsloth/Qwen3.8-27B-GGUF](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF)
   into `llm/models`:
   - `Qwen3.8-27B-UD-Q4_K_XL.gguf` (about 17.7 GB)
   - `mmproj-F16.gguf` (about 0.9 GB)

Any other GGUF model that llama.cpp can run works too: drop it into
`llm/models` and pick it in the settings. To read scans and photos it needs its
matching `mmproj` file; PaperAI pairs the two by the metadata inside the files.

### 4. Start

```bat
start.bat
```

The first start installs the dependencies and compiles the native modules, later
starts go straight to the app. Without `llm/bin` and a model the app still opens,
but everything that needs the AI stays switched off.

## Daily use

**Scanner.** Set your scanner's "scan to folder" target to `data/inbox` (or pick
another folder in the settings). Any scanner with a document feeder that writes
PDFs works; duplex scanning is fine because empty back sides are skipped.

Each scan runs through these steps:

1. wait until the file is completely written
2. wait until the graphics card is free ("Process now" skips the wait)
3. read every page
4. split the stack and cut the PDF
5. classify each document, file it and enter its deadlines
6. move the original scan to `Done`, or to `Failed` with a note saying why

**What makes the inbox robust**

- If the AI cannot be reached, the scan stays in the inbox and is retried after
  1, 2, 5 and then every 10 minutes. Only problems with the document itself
  (broken file, no text) send it to `Failed`.
- Pages that were already read are cached. If a stack is interrupted, the next
  attempt only reads the rest.
- Documents, search chunks and deadlines of one scan are written in a single
  database transaction. Half a stack never stays behind.
- A scan that was already filed is recognised by its hash and skipped.
- Deadlines that expired more than 30 days ago are not put into the calendar,
  so scanning old folders does not flood it.

**Background mode.** Closing the window only hides it. PaperAI stays in the
notification area next to the clock and keeps working through the inbox. The
tray menu shows what it is doing and has "Quit". Both this and "Start with
Windows" are switches in the settings.

**Web search.** Switch it on under Settings › Internet and choose a search service:

| Service | What you need |
| --- | --- |
| [Tavily](https://app.tavily.com) | A free key is recommended. Without one only a few requests are answered, sometimes none. |
| [Brave Search](https://api-dashboard.search.brave.com) | A key |
| [SearXNG](https://github.com/searxng/searxng) | The address of your own instance with the JSON format enabled |

A globe then appears next to the chat field. While it is on, questions are researched
on the web. Links you put into a question are read directly.

**Phone.** The settings show the address of the mobile page. It only answers
inside private networks (home network, Tailscale) and has no password, so do
not forward its port to the internet.

## Privacy

- Documents, database and settings live in the `data` folder next to the app.
- The model runs locally through `llama-server` on `127.0.0.1`.
- With web search off, which is the default, the app makes no requests to the
  internet. Fonts are bundled.
- With web search on, a question asked with the globe sends up to three search queries
  to the search service and opens the pages it finds. The local model writes the queries
  from your question and documents, so they can contain facts such as provider, tariff,
  consumption or town. It is told to leave out personal details; e-mail addresses,
  account numbers and long numbers are also removed by the app. Names cannot be
  filtered reliably. Document text is never sent, and every query is listed under
  the answer.
- Web pages are only read from public addresses, never from your own network.
- The mobile page is served only to private network addresses.

## Under the hood

| Part | Built with |
| --- | --- |
| Desktop app | Electron 30, plain HTML, CSS and JavaScript (no framework, no build step) |
| Model server | llama.cpp `llama-server`, started and stopped by the app, OpenAI-compatible API |
| Structured output | JSON schema grammars: classification, deadlines and split points cannot come back malformed |
| Storage | SQLite (`better-sqlite3`) with FTS5 full-text search; files in a plain folder tree |
| PDF | `pdfjs-dist` and `@napi-rs/canvas` for rendering, `pdf-lib` for cutting, `sharp` for images |
| Mobile page | Express, one self-contained HTML file |

<details>
<summary>Project layout</summary>

```
main.js                  Electron main process, IPC handlers, mobile web server
preload.js               Context bridge between window and main process
renderer/                Desktop interface (index.html, styles.css, app.js, fonts)
mobile/index.html        Mobile page
locales/                 Interface texts: en.json, de.json
services/
  llamaService.js        Start and stop llama-server, requests, GGUF metadata
  prompts.js             Everything the model is told, once per language
  inboxService.js        Watch the inbox folder and work through it
  ocrService.js          Text extraction (PDF text layer, scans and photos via the model)
  splitService.js        Stack splitting and PDF cutting
  classifyService.js     Category, sender, type, date
  deadlineService.js     Deadline extraction
  chatService.js         Chat across all documents (retrieval + answer)
  webService.js          Optional web search: queries, pages, sources
  dbService.js           SQLite database and full-text search
  fileService.js         Vault folders and file names
  configService.js       data/config.json
  i18n.js                Interface language
llm/                     llama-server and models (not in Git)
data/                    Your documents, database and settings (not in Git)
start.bat                Windows starter with first-time setup
```

</details>

<details>
<summary>Settings file</summary>

Everything the settings dialog offers is stored in `data/config.json`:

| Key | Meaning | Default |
| --- | --- | --- |
| `language` | `auto`, `en` or `de` | `auto` |
| `llmModel` | Model file in `llm/models` | first suitable file |
| `llmMmproj` | `auto`, `off` or a projector file | `auto` |
| `llmCtxSize` | Context size in tokens | `32768` |
| `llmIdleMinutes` | Unload the model after this many idle minutes | `10` |
| `llmPort` | Local port of `llama-server` | `8091` |
| `inboxDir` | Inbox folder | `data/inbox` |
| `inboxWaitForGpu` | Wait for a free graphics card before processing | `true` |
| `runInBackground` | Keep running in the notification area | `true` |
| `webServerPort` | Port of the mobile page | `3000` |
| `webSearch` | Web search in the chat | `false` |
| `webProvider` | `tavily`, `brave` or `searxng` | `tavily` |
| `webTavilyKey`, `webBraveKey` | Key of the search service (stored as plain text) | empty |
| `webSearxngUrl` | Address of your SearXNG instance | empty |

`electron . --quit` in the project folder cleanly ends a running PaperAI, for
example from a script.

</details>

## Status

PaperAI is a personal project that I use for my own mail, published in the hope
that it is useful to others. It has been developed and run on a single machine
(Windows 11, RTX 4090 with 24 GB).

What has been verified so far: reading, classification, deadline extraction and
chat were run against the real model with an earlier version of the German
prompts. The current pipeline (inbox folder, stack splitting, both languages, web
search) is covered by tests with a mocked model and has not yet been run end to end
against the real model. Expect rough edges and please report them.

Not there yet: installers, Linux and macOS support, encryption of the vault.

## Contributing

Issues and pull requests are welcome. The code has no build step: `start.bat`
(or `npm start` after `npm install` and
`npx electron-rebuild -f -w better-sqlite3,@napi-rs/canvas`) runs it straight
from the sources. Interface texts live in `locales/*.json`, prompts in
`services/prompts.js`. A new language needs a locale file, a prompt set and an entry in
`services/i18n.js`; `npm run check` verifies that locale files and code agree.

## Licence

[MIT](LICENSE)

Third-party components keep their own licences: llama.cpp (MIT), the Qwen3.8
model weights (Apache-2.0, downloaded separately), IBM Plex fonts (SIL Open Font
License 1.1, see `renderer/fonts`), and the npm packages listed in
`package.json`.
