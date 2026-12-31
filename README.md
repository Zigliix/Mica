# Mica

Mica is a lightweight coding assistant for the terminal with no npm dependencies. Connect a ChatGPT account, an OpenAI-compatible API, or Anthropic to discuss a project, read its files, and propose changes for your approval.

## Getting started

Requires **Node.js 22+** and an ANSI-compatible terminal, such as Windows Terminal. There are no packages to install or environment variables to set.

```sh
git clone https://github.com/Zigliix/Mica.git
cd Mica
npm start
```

The full-screen interface currently uses French labels and the OLED theme. `/ls` lists files, `/read README.md` reads a file, `/help` shows commands, and `/exit` quits. These commands work offline, without an account or API key.

## Connecting a model

Type `/connect` or send your first prompt:

- **ChatGPT account (`Compte ChatGPT`)**: Mica opens the OpenAI sign-in page in your browser and receives the OAuth callback on a local page. If the callback does not complete automatically, paste the redirect URL into Mica's masked field. On Windows, Mica encrypts the session with Windows DPAPI for your user account and saves it to `%LOCALAPPDATA%\Mica\accounts.json`. Select `Compte ChatGPT` to reuse it or `Nouvelle connexion ChatGPT` to replace it. On other platforms, tokens stay in memory and are discarded when Mica exits. Mica calls the OpenAI Responses API directly. The model list is built in; access depends on your account.
- **API key (`Clé API`)**: Pick OpenAI / API compatible or Claude / Anthropic, then enter the base URL and key. Mica loads `/models` when available and lets you enter a model ID manually otherwise. The key is masked and kept in memory only.

Use `/model` to select a model, `/settings` (alias `/config`) to view settings, and `/thinking` to choose a reasoning effort. You can also enter `/thinking medium` or `/thinking default`. Reasoning settings are not yet configurable for Claude. Responses stream when the provider supports it. `/clear` clears the current conversation.

To work in another folder or use a local OpenAI-compatible server:

```sh
npm start -- --workspace 'D:/Code/MyProject'
npm start -- --base-url http://localhost:11434/v1 --model my-model "Summarize this project."
```

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| Enter | Send |
| Shift+Enter (if supported by the terminal), Alt+Enter, or Ctrl+O | New line |
| `/`, then Tab | Open the command menu and autocomplete |
| Up / Down | Select a command or browse previous prompts |
| Page Up / Page Down | Scroll through the conversation |
| Escape | Close a menu, reject a write, or interrupt generation |
| Ctrl+C | Interrupt generation or quit |

## Permissions and limits

- Mica can list folders, read text files, and propose creating or replacing files. It cannot run shell commands. New files require an existing parent directory.
- Each proposed write is previewed and requires confirmation (`o`). Writes are rejected when no interactive terminal is available.
- Files must be inside `--workspace` (the current directory by default). Mica blocks hidden paths, certain key files, and links recognized by the OS. Text files are limited to 64 KiB.
- **File reads are automatic and their contents are sent to the model provider.** Use a dedicated workspace without secrets. Path checks are not a substitute for OS-level isolation.
- The default limit is eight model requests per prompt (`--max-steps` accepts 1–50). Mica keeps up to 20 conversation exchanges in memory for context. Changing providers or connection settings may clear that context.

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
- `src/chatgpt-oauth.js` and `src/account-store.js`: ChatGPT OAuth and encrypted Windows session storage.
- `src/workspace.js`: workspace tools and path checks.
- `test/`: tests that require no API keys or external network access.
