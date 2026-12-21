# pi-session-naming

Automatic session naming for Pi. Sessions get readable titles in `/resume` without manual work, and any name you set yourself always wins.

English | [简体中文](README.zh-CN.md)

## Features

- **Background auto naming** — after the first user prompt, a title is generated silently from the user's own words plus lightweight session context (directory, first prompt, README/AGENTS headings).
- **Two title layers** — AI titles and user titles are stored separately. A manual name (`/name`, `--name`, picker rename, `/rename <name>`, or a generated `/rename`) always shadows the AI title and is never overwritten by automatic naming. Clearing the visible name falls back to the stored AI title.
- **`/rename` command** — `/rename <name>` sets a name manually. `/rename` without an argument generates one from the last 1000 characters of the conversation without blocking the prompt.
- **Conversation language** — the generated title uses the same language as the conversation; it is not translated.
- **Images and attachments** — image attachments are passed to the naming prompt only as a count hint, never as image bytes. A prompt with images and text is named from the text plus the hint; an image-only first prompt waits for text instead of consuming an attempt, and `/rename` can still name an image-only conversation.
- **Project prefix** — when the user message or context identifies a customer, project, or product, the name is composed as `<project>-<title>` with the hyphen added by code. Internal repository, file, module, and component names are not used as the project prefix. Generic directories (`Downloads`, `Desktop`, `home`, `tmp`) are ignored.
- **Specific titles** — prompts ask for the concrete subject, bug, or action instead of vague labels such as "bug fix" or "代码修改".
- **Small/fast model selection** — the naming request uses a small sibling model of the active model's provider when one is available (matching common fast-model names like `haiku`, `flash-lite`, `flash`, `nano`, `mini`, `luna`, or `small`), with concrete model ids preferred over `auto/...` routing aliases. Otherwise the active model is used.
- **Model override** — set `PI_SESSION_NAME_MODEL=provider/model` (or an exact model id) to pin the naming model.
- **Retries and isolation** — auto naming retries on later prompts up to three attempts, records usage as `session_title`, skips print/json modes and subagent child sessions, and keeps the naming request out of the main conversation's provider-side continuation state.

## Install

From GitHub:

```bash
pi install git:github.com/cshunke/pi-session-naming
```

Run `/reload` after updating an existing checkout.

## Usage

- Start a conversation normally. The session name appears in the background after the first prompt; no notification is shown.
- Rename manually with `/rename My session name`.
- Generate a fresh name from the conversation with `/rename` (no arguments). The prompt is not blocked while the model responds.
- If you set a name while a generated title is in flight, the manual name stays visible and the generated title is kept in the hidden AI layer.

## Configuration

| Environment variable | Description |
| --- | --- |
| `PI_SESSION_NAME_MODEL` | Pin the naming model as `provider/model` or an exact model id. Falls back to automatic selection if the model is unavailable or lacks credentials. |

## How it works

- On `before_agent_start` for the first user message, the extension asks the naming model for JSON: `{"project": "", "title": ""}`. It composes `<project>-<title>` when a project is present, otherwise `<title>`.
- The visible session name and the stored AI title are tracked with a custom session entry (`auto-session-name`) that records the AI title and the `session_info` entry id that currently owns the visible name. On resume, ownership is reconciled against the latest `session_info` entry, so a user-renamed session keeps the user title and the AI title remains available as a fallback.
- Generated titles are not regenerated automatically on topic drift; use `/rename` when you want a fresh title.

## Development

```bash
bun test
```

Package layout:

```text
extensions/auto-session-name.ts   # extension implementation
test/auto-session-name.test.ts    # unit and integration tests with mock Pi APIs
```

## Limitations

- Auto naming runs only once per session until a manual rename or a cleared name; it does not track topic changes.
- Print and JSON modes and subagent child sessions are skipped.
- The generated title depends on the configured naming model following the JSON and language rules in the prompt.

## License

MIT
