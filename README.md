# Mica Code

Mica is a lightweight coding assistant for the terminal with no npm dependencies. Connect a ChatGPT account, an OpenAI-compatible API, or Anthropic to discuss a project, read its files, and propose changes for your approval.

## Getting started

Requires **Node.js 22+** and an ANSI-compatible terminal, such as Windows Terminal. There are no packages to install or environment variables to set.

```sh
git clone https://github.com/Zigliix/Mica.git
cd Mica
npm start
```

The full-screen interface currently uses French labels and the OLED theme. `/ls` lists files, `/read README.md` reads a file, `/help` shows commands, and `/exit` quits. These commands work offline, without an account or API key.

## Windows installation

Run `install.cmd` from the source checkout. It rebuilds Mica as a standalone
`dist/mica.exe` using the installed **Node.js 26.12+** Single Executable
Applications feature (no downloads or npm dependencies), checks that it starts
offline and installs it into `%LOCALAPPDATA%\Mica\bin\mica.exe`. The user PATH
is updated without administrator privileges. Open a new CMD or PowerShell and
run `mica` from any project directory. It uses the current directory unless
you specify `--workspace`. The installed executable does not need Node.js on PATH.

Run the same installer after updating the source. Alternatively run
`npm run build` for the portable executable without installing it. Use
`install.cmd --uninstall` to remove the installed executable and the Mica bin
PATH entry; this deliberately keeps saved accounts, preferences, sessions and usage.
The original development command (`npm start`) still supports Node.js 22+.

## Connecting a model

Type `/connect` or send your first prompt:

- **ChatGPT account (`Compte ChatGPT`)**: Mica opens the OpenAI sign-in page in your browser and receives the OAuth callback on a local page. If the callback does not complete automatically, paste the redirect URL into Mica's masked field. On Windows, Mica encrypts the session with Windows DPAPI for your user account and saves it to `%LOCALAPPDATA%\Mica\accounts.json`. After a restart, `/models` or your first prompt reuses the saved session automatically. To replace it, use `/connect` → `Nouvelle connexion ChatGPT`. On other platforms, tokens stay in memory and are discarded when Mica exits. Mica calls the OpenAI Responses API directly. Mica requests the model list from OpenAI. If the catalog is unavailable, it shows the last list from this session or a built-in fallback. Access depends on your account.
- **API key (`Clé API`)**: Pick OpenAI / API compatible or Claude / Anthropic, then enter the base URL and key. Mica loads `/models` when available and lets you enter a model ID manually otherwise. The key is masked and kept in memory only.

Use `/models` (alias `/model`) to refresh the current connection’s catalog. For ChatGPT, Mica keeps the [account’s visible models and their order](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference). Type a name or ID to filter, or start with `/models gpt 6.3 astra`. Use ↑/↓ to browse and Enter to select. A local fallback entry does not guarantee account access.

Use `/settings` (alias `/config`) to view settings and `/thinking` to choose a reasoning effort. Mica uses the fixed efforts supported by the selected ChatGPT model, including `/thinking max` for GPT-6.3 Astra. Use `/thinking default` to let the model choose. Reasoning settings are not yet configurable for Claude. Responses stream when the provider supports it.

Mica remembers your model and reasoning effort for ChatGPT and separately for each API provider and base URL. On the first prompt after restart, Mica checks the saved ChatGPT model against the catalog and asks you to choose again if it is missing. For API connections, reconnect to the same endpoint and enter the key again if needed. Local preferences live in `%LOCALAPPDATA%\Mica\preferences.json` on Windows and `~/.mica/preferences.json` elsewhere. They contain no API keys or OAuth tokens.

To work in another folder or use a local OpenAI-compatible server:

```sh
npm start -- --workspace 'D:/Code/MyProject'
npm start -- --base-url http://localhost:11434/v1 --model my-model "Summarize this project."
```

## Resuming conversations

Mica saves each completed exchange in interactive sessions. Run `/resume` in the same workspace to list conversations with the most recently updated first. Type to filter or use `/resume orion` directly. Select with ↑/↓ and Enter. Escape cancels. The first prompt supplies the title. Further replies update the selected conversation.

Use `/clear` or `/new` to start a new conversation and keep the previous one available. Opening a conversation displays all saved exchanges locally. The next prompt includes up to 20 previous exchanges for the active model. Resuming leaves the current model and permission settings unchanged.

The local JSON files contain prompts and final answers in plain text, including any sensitive information in those messages. They are stored per workspace under `%LOCALAPPDATA%\Mica\conversations` on Windows or `~/.mica/conversations` elsewhere. Tool logs, partial replies and connection credentials are not stored separately in the transcript.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| Enter | Send |
| Shift+Enter (if supported by the terminal), Alt+Enter, or Ctrl+O | New line |
| `/`, then Tab | Open the command menu and autocomplete |
| Up / Down | Scroll the conversation or select a menu item. Ctrl+Up / Ctrl+Down recalls previous prompts. |
| Drag with the left mouse button | Select text normally; use the terminal’s copy shortcut (Ctrl+Shift+C in Windows Terminal). |
| Mouse wheel | Scroll in the normal selection mode in terminals supporting alternate-scroll (including current Windows Terminal). |
| F2 | Compatibility mouse reporting if the wheel does not work. Hold Shift while dragging to select text, or press F2 again. |
| Page Up / Page Down | Scroll one screen with a line of overlap |
| Ctrl+Home / Ctrl+End | Jump to the first message or return to live output |
| Escape | Close a menu, reject a write or command, or interrupt generation |
| Ctrl+C | Interrupt generation or quit |

Delegated agents count their own instructions, tool schemas and results against an estimated input-token budget. Mica uses the selected model’s advertised window with space for output (local input ceiling: 131,072 tokens; fallback when unknown: 49,152). Reported input usage refines subsequent estimates. Encrypted ChatGPT continuation data is replayed intact and bounded separately as transport (8 MiB), not counted as text.

## Permissions and limits

Use `/permissions` or the permissions row in `/settings` to change modes. Mica remembers this choice, including Full Access, for the current workspace directory across interactive launches. New directories start in Ask mode. The header shows the current mode. To override it for one launch, use `npm start -- --permissions auto`. Non-interactive runs ignore saved permissions.

| Command | File writes | Shell commands |
| --- | --- | --- |
| `/permissions ask` (default) | Confirm each write | Confirm each command |
| `/permissions auto` | Automatic | The model evaluates each command. Mica asks when the model flags a risk or omits its assessment. |
| `/permissions full` | Automatic | Full Access runs every valid command without confirmation. |

In Auto, the same model proposes the command and estimates the risk in the tool call. It can make mistakes. Review the command and risk explanation before approving with `o`. Reject with `n` or Escape. Without an interactive terminal, actions that need confirmation are refused. Automatic approvals still apply if you explicitly select Auto or Full Access on the command line.

- `read_directory` returns the absolute path and up to 100 entries per page. Use `/pwd` to see the workspace and `/ls` to list files.
- `read_file` reads UTF-8 text. Optional `start_line` and `end_line` select an inclusive range starting at line 1 or later. Each result is limited to 64 KiB and range reads can scan up to 8 MiB.
- `write_file` creates or replaces a UTF-8 file up to 64 KiB. Its parent directory must exist. File tools stay inside `--workspace` and reject hidden paths, certain key files, and links.
- `run_command` runs one non-interactive command from the workspace using Bash, Git Bash on Windows, or Windows PowerShell when Git Bash is unavailable. It reports the exit code and up to 32 KiB each of stdout and stderr. The timeout is 60 seconds.
- **Commands run with your OS permissions and can access files outside the workspace or use the network.** Use Full Access only with trusted projects and providers.
- **File and directory reads are automatic. Tool results, including command output, are sent to the model provider.** Use a dedicated workspace without secrets.
- The default limit is 64 model requests per prompt (`--max-steps` accepts 1–128). Ordinary short requests still finish immediately. The last request is reserved for a tool-free point-in-time summary. Repeated identical tool batches without new results trigger an earlier safe stop. If stopped, the conversation retains a checkpoint; explicitly ask to continue from it, verifying existing changes first. Changing providers or connection settings may clear the active context. Saved conversations remain available through `/resume`.

The bottom-right **Contexte** meter estimates the input for the next request (instructions, enabled tool definitions, retained history and your draft). During a request it estimates the input actually being processed, including tool results for that step. `~` means a local UTF-8 size estimate, not the model's tokenizer. The denominator and percentage appear only when the model catalog declares its context window; `?` means unknown. **Dernier envoi** shows the last input-token count reported by the provider for the current model/session, including cached input. This measures a single request, not the cumulative totals in `/usage`.

## Delegating to subagents

For example: “Run two reviews in parallel: use Claude for the CLI and ChatGPT for tests. Synthesize the results.” The leader may keep working, wait for the reports, or stop an individual task. A normal prompt does not incur child calls unless the leader delegates.

- **`/agents` or Ctrl+G**, even during generation: Tab switches between tasks and providers; Enter shows task, state, model, effort, measured usage and result. **x**, then **o**, stops the selected task. **q** returns to chat.
- Set the leader with `/connect`. In `/agents`, **a** authorizes a secondary provider; **d** removes it from the providers tab. One session slot per type: ChatGPT account, OpenAI/compatible API, Anthropic API. API keys stay in memory and never appear in tool payloads. An authorized provider receives its assigned task and the project files its child reads, not the leader's conversation history.
- The leader may choose any model in the authorized catalog and a supported reasoning effort; Mica does not set Claude effort. Missing routes are refused rather than silently substituted.
- Children are read-only unless assigned exact files. Writes retain the active permission policy, run one at a time, and share the leader's undo group in the interactive session. No child shell, nested delegation, or edits in Plan mode. Cancellation does not roll back completed writes.
- Per request: **3 running**, **6 total**, up to **32 model calls per child** (fewer with a lower `--max-steps`), a **10-minute timeout** after leaving the queue, reports up to **4,000 characters**. The latest delegated batch stays in memory. Measured calls are stored in the conversation’s `/usage` totals under their actual provider and model.
- **e** toggles delegation for subsequent requests. `--no-agents` starts without delegation tools. Non-interactive CLI runs use only the endpoint/model explicitly supplied; use the TUI to enable additional providers.

## Local usage dashboard

Type `/usage` in Mica. This opens a full terminal page, without connecting to a provider. Use **Tab** or **←/→** to switch days, models, sessions and lifetime totals. **7** or **3** selects a 7- or 30-day window; **[ / ]** visits earlier/later windows. Select a row with **↑/↓**, press **Enter** for its breakdown, and **Esc** to go back or **q** to return directly to the chat. `npm start -- /usage` also works; redirected output is a plain-text report.

Daily counters use the local date of each provider call. Entries show measured input/output, cache counters when supplied, and calls with missing measurements. The dashboard covers local Mica activity across projects, not account-wide quota or billing. Older undated counters are preserved in **Bilan**, never assigned to the date a conversation was last saved.

## Gallery and tests

```sh
npm run gallery        # Browse all 11 interface designs without calling a model
npm run gallery -- 11  # Open the OLED design directly
npm test
```

In the gallery, use the left and right arrow keys to switch designs, Space to toggle demo content, and Q to quit. The actual interface always uses OLED, regardless of which design is selected in the gallery.

## Project layout

- `src/cli.js`: entry point and command-line mode.
- `src/tui.js` and `src/tui-layout.js`: terminal input, state, and layout.
- `src/agent.js`, `src/providers.js`, and `src/chatgpt-account.js`: model clients and tool loop.
- `src/model-catalog.js` handles model names, IDs, reasoning efforts, and the offline list.
- `src/preferences.js` and `src/conversations.js` store local settings and conversation history.
- `src/chatgpt-oauth.js` and `src/account-store.js`: ChatGPT OAuth and encrypted Windows session storage.
- `src/workspace.js` defines tool schemas and path checks. Each tool lives in `src/tools/`.
- `test/`: tests that require no API keys or external network access.
