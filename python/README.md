# ValkAde Python backend

FastAPI service used by the ValkAde Electron app. It runs a LangChain / LangGraph agent with workspace tools (read-only by default; edit, copy, delete, and `run_command` in Editor mode), streams replies over Server-Sent Events, and handles speech transcription and text-to-speech. Electron main starts it as a sidecar and owns conversation storage (SQLite); the renderer talks to it through Electron IPC.

Tool descriptions follow the authoring standard in [TOOLS.md](TOOLS.md).

## Features

- **Streaming chat (`POST /chat/stream`)** — LangGraph agent with bound tools; responses are SSE (`status`, `chunk`, then `[DONE]`). Supports **OpenAI**, **OpenRouter**, **LM Studio**, and the app-managed **llama.cpp** `llama-server` (all through OpenAI-compatible endpoints).
- **Semantic workspace index** — Per-workspace embedding index (LlamaIndex + SQLite docstore) used by `retrieve_workspace_semantic`. Embeds in-process with **fastembed** (`BAAI/bge-small-en-v1.5` by default); an OpenAI-compatible embeddings endpoint can be configured instead. Status at `GET /embeddings/status`.
- **MCP** — Connects configured Model Context Protocol servers (including OAuth sign-in) and exposes their tools to the agent.
- **Build plans and subagents** — Plan discovery, confirmation, execution, and verification (`plan/`), plus `spawn_subagent` workers whose events stream to the UI. The durable assistant hands its work to agents and teams of agents (`lang_agent/assistant_agents.py`).
- **Workspace tools** — Snapshot, list directory, read file (line range), read image (vision models), and regex search under the session's workspace root (path traversal blocked).
- **LSP tools** — Session-scoped language servers: **Python** ([basedpyright](https://docs.basedpyright.com/)), **TypeScript/JavaScript** ([vtsls](https://github.com/yioneko/vtsls) — wraps the VS Code TypeScript language features, installed from Dependencies), **GDScript** ([gdls](https://github.com/kurushimee/gdls), installed from Dependencies; no running Godot editor needed), **Java** (Eclipse JDT Language Server), and **Rust** ([rust-analyzer](https://github.com/rust-lang/rust-analyzer), installed from Dependencies; needs cargo and a trusted workspace) for diagnostics, hover, go-to-definition, references, document symbols, and symbol rename across files (`lsp_rename_symbol`) on `.py`, `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.gd`, `.java`, and `.rs`. A single vtsls server serves **both** TypeScript and JavaScript, so find-references / go-to-definition / rename work on `.js` files the same as `.ts`. vtsls bundles its own TypeScript, so plain JS workspaces (empty `package.json`, no `node_modules/typescript`) work without extra setup. **No Node.js install is required:** the **TypeScript/JS LSP (vtsls)** entry in the Dependencies window downloads the pinned `@vtsls/language-server` tree (with its own TypeScript) from registry.npmjs.org, checks every tarball against its pinned sha512, and unpacks it into `<runtime>/vtsls/<version>/node_modules`. Like VS Code, ValkAde runs it with the Electron binary in Node mode (`ELECTRON_RUN_AS_NODE=1`). A workspace `node_modules/.bin/vtsls` or `VALKADE_TYPESCRIPT_LSP_COMMAND` takes precedence; with neither and no download, the server reports that it is not installed (nothing is fetched at start-up). The server **auto-detects** the Node project root (walks up from the file you open, then searches under the workspace for the deepest `package.json` with TypeScript tooling), falling back to the session workspace. Override with `VALKADE_TYPESCRIPT_LSP_PROJECT_ROOT` (relative to the session workspace or absolute). **GDScript:** gdls runs standalone and supports Godot 4.6 and 4.7, and its options live in Settings → LSP → Godot. Replace the whole command with `VALKADE_GDSCRIPT_LSP_COMMAND` (stdio argv), pin another release with `VALKADE_GDLS_VERSION`, and set a formatter with `VALKADE_GDSCRIPT_FORMATTER_COMMAND` (`gdformat` on `PATH` is used otherwise). ValkAde never lets gdls run Godot by itself, because its API dump runs the engine on the project and can load the project's native GDExtension libraries; gdls uses its bundled engine classes instead. Opt in for every project on this machine with the Settings option or `VALKADE_GODOT_BINARY`, which adds exact types for GDExtension classes. **Java:** requires a host **JDK 21+** (`JAVA_HOME` or `java` on `PATH`). On first use ValkAde downloads Eclipse JDT LS into `VALKADE_JAVA_LSP_CACHE_DIR` (Electron sets this under app data `java-lsp/`). Project root is auto-detected from `pom.xml`, `build.gradle`, `build.gradle.kts`, or `settings.gradle` / `settings.gradle.kts` (walk up from the open file, then deepest match under the workspace). Overrides: `VALKADE_JAVA_LSP_COMMAND` (full stdio argv; skips download), `VALKADE_JAVA_LSP_PROJECT_ROOT`, `VALKADE_JAVA_LSP_VERSION` (pin a milestone such as `1.60.0`), `VALKADE_JAVA_LSP_CACHE_DIR`. Other overrides: `VALKADE_PYTHON_LSP_COMMAND`, `VALKADE_TYPESCRIPT_LSP_COMMAND` (replaces the whole vtsls argv; default resolution is `<workspace>/node_modules/.bin/vtsls --stdio`, then the vtsls installed from Dependencies run via the Electron binary in Node mode, else the server reports that it is not installed).
- **LSP roadmap (optional follow-ups)** — Angular Language Service for `.html` templates, vscode HTML/CSS language servers, and workspace commands such as `ng build` / `tsc --noEmit` (via a PTY or dedicated tool) are the next increment when you need template-aware or build-authoritative diagnostics beyond TS/JS files.
- **Editor mode (staging)** — When Editor is on, ValkAde uses `stage_*` tools, LSP Python staging mutators, code-review specialist tools, and `run_command` background jobs. Drafts live in a session staging area until `transfer_staged_file_to_workspace` (with diff review unless auto-apply is on).
- **Workspace mirror** — Optional per-session snapshot under app-data `workspace-staging` (`staging_snapshot_session`) seeds an ignored-aware copy of the workspace for LSP overlays and read/search against staged peers; cleaned up after each outer agent turn.
- **Sessions** — `POST /clear`, `POST /load`, and `POST /workspace-context` sync chat history and workspace metadata from the renderer.
- **Runtime config (`POST /runtime-config`)** — LLM connections, active connection, transcription provider, and optional host OS hints for the system prompt.
- **Transcription (`POST /transcribe`)** — WAV upload; local **faster-whisper** (install **Whisper STT** from the app's Dependencies window), **OpenAI**-compatible speech API, or **disabled**.
- **TTS (`POST /tts`)** — Streams **WAV** audio from local **[Kokoro-82M](https://pypi.org/project/kokoro/)** (`kokoro` package) or an OpenAI-compatible speech API. Kokoro and PyTorch are not in `requirements.txt`; `npm run setup:python` installs them in dev, and packaged builds install them from the Dependencies window (**Kokoro TTS**). For English OOD fallback, install **espeak-ng** (see Kokoro README; Windows users can use the espeak-ng MSI).
- **Health (`GET /health`)** — Process liveness and current model id. This is the only route that does not require the sidecar token (see [Run](#run)).

## Setup

From the **repository root** (not `python/`):

```bash
npm run setup:python          # NVIDIA GPU / CUDA PyTorch
# or: npm run setup:python:cpu
```

That creates the repo-root `.venv/` if missing, then installs PyTorch, `requirements.txt`, and Kokoro (PyPI when possible; GitHub fallback otherwise). Do not use a separate `python/.venv` — the Electron app looks for `<repo>/.venv`.

For backend unit tests / deptry extras:

```bash
../.venv/bin/pip install -r requirements-dev.txt   # from python/
# Windows: ..\.venv\Scripts\pip install -r requirements-dev.txt
```

When the final project reviewer runs Python tests for a workspace, it bootstraps a **workspace-local** `.venv` automatically if needed (installs that workspace’s `requirements.txt` + `requirements-dev.txt` before pytest). That is separate from ValkAde’s own repo-root `.venv`.

## Run

From the `python/` directory (so `valkade_backend` is importable), using the repo-root venv. The package is distributed as `valkade-backend`; the old `valkade_backend` import path is kept as a compatibility shim that points at `valkade_backend`.

```bash
../.venv/bin/python server.py
# or: ../.venv/bin/uvicorn valkade_backend.main:app --host 127.0.0.1 --port 5123
```

Windows PowerShell:

```powershell
..\.venv\Scripts\python server.py
```

Every route except `GET /health` requires `Authorization: Bearer <token>` matching `VALKADE_SIDECAR_TOKEN`. Electron generates that token and passes it to the sidecar it starts. When `VALKADE_SIDECAR_TOKEN` is unset the server fails closed (401 on everything), so for a standalone local run either set a token yourself or opt out with `VALKADE_SIDECAR_AUTH_OPTIONAL=1`:

```bash
VALKADE_SIDECAR_AUTH_OPTIONAL=1 ../.venv/bin/python server.py
# PowerShell: $env:VALKADE_SIDECAR_AUTH_OPTIONAL = '1'; ..\.venv\Scripts\python server.py
```

The desktop app expects **127.0.0.1:5123** by default and prefers `<repo>/.venv` in development.
In development (`npm run dev`) the app uses **127.0.0.1:5124** instead, so a dev
instance can run alongside the installed app's sidecar (5123) without colliding;
the port is passed to `server.py` via `VALKADE_PYTHON_PORT`.

## Tests

```bash
cd python
../.venv/bin/python -m pytest tests -v
```

On Windows PowerShell:

```powershell
cd python
..\.venv\Scripts\python -m pytest tests -v
```

Staged code review does not run pytest; use `run_command` on the outer agent when you need verification. Background command output can stream into the chat SSE timeline.

## Layout


| Path                                              | Role                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------- |
| `../.venv/` (repo root)                           | Project virtual environment (created by `npm run setup:python`; gitignored). |
| `server.py`                                       | Thin entrypoint for Electron (`python server.py`).                          |
| `valkade_backend/main.py`                         | FastAPI `app`, router mounting, sidecar token auth, CORS.                   |
| `valkade_backend/composer.py`                     | `stream_agent_reply` — SSE entry point above the graph runners.             |
| `valkade_backend/config.py`                       | Env-driven settings and defaults.                                           |
| **Routes**                                        |                                                                             |
| `valkade_backend/routes/`                         | FastAPI routers (package).                                                  |
| **Lang agent**                                    |                                                                             |
| `valkade_backend/lang_agent/`                     | LangChain / LangGraph agent core (package).                                 |
| **Session**                                       |                                                                             |
| `valkade_backend/session/`                        | Config, domain types, Pydantic schemas, in-memory state, checkpointing.     |
| **LLM**                                           |                                                                             |
| `valkade_backend/llm/`                            | `build_llm` factory, messages, model tuning, prompt blocks.                 |
| `valkade_backend/llm/factory.py`                  | `ChatOpenAI` / connection factory.                                          |
| **HITL**                                          |                                                                             |
| `valkade_backend/hitl/`                           | Tool registry, deferred HITL, accept-command, risk assess, tool budget.     |
| **Chat**                                          |                                                                             |
| `valkade_backend/chat/`                           | Chat input, vision attachments, stream tags, user events, title cadence.    |
| **Middleware**                                    |                                                                             |
| `valkade_backend/middleware/`                     | Diff/delete/copy/accept review, empty-response, parallel tools, vision, …   |
| **Plan**                                          |                                                                             |
| `valkade_backend/plan/`                           | Build-plan discovery, confirm, execute, verify, store.                      |
| **Staging**                                       |                                                                             |
| `valkade_backend/staging/`                        | Editor staging, workspace mirror, partial edits, diff payloads.             |
| **Workspace**                                     |                                                                             |
| `valkade_backend/workspace/`                      | Text I/O, ignore rules, search backend.                                     |
| `valkade_backend/workspace_index/`                | Embedding index build/read/incremental.                                     |
| **Agent tools**                                   |                                                                             |
| `valkade_backend/tools/`                          | All LangChain `@tool` implementations (see package docstring).              |
| `valkade_backend/lsp/`                            | LSP client, manager, diagnostics (tools in `tools/lsp_tools.py`).           |
| `valkade_backend/mcp/`                            | MCP server manager, OAuth, trust, and tool adapters.                        |
| `valkade_backend/context_packs/`                  | Activatable context packs and their registry.                               |
| `valkade_backend/theme/`                          | Theme group registry (`registry.json`, generated) for `propose_theme`.      |
| **Assistant memory**                              |                                                                             |
| `valkade_backend/memory/`                         | What the durable assistant remembers: local Mem0 (Qdrant files, fastembed), extraction, service. |
| **Logging**                                       |                                                                             |
| `valkade_backend/logging/`                        | App log, LLM interaction log, tool-call log (package, not stdlib).          |
| **Audio / TTS**                                   |                                                                             |
| `valkade_backend/audio/`                          | Speech transcription (`transcribe.py`).                                     |
| `valkade_backend/tts/`                            | Text-to-speech providers (Kokoro + OpenAI-compatible).                      |
| **Runtime**                                       |                                                                             |
| `valkade_backend/runtime/`                        | Python env/interpreter select, subprocess smoke, URL normalize, Dependencies-window installers (`runtime/deps/`). |
| **Format helpers**                                |                                                                             |
| `valkade_backend/xml/`, `json/`, `wsdl/`          | Parse/format helpers used by tools.                                         |


## Environment variables


| Variable                    | Purpose                                                                                                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALKADE_MAX_AGENT_STEPS`      | Max LLM turns per chat request (default `2000`, capped at `5000`).                                                                                    |
| `VALKADE_REASONING_EFFORT`     | Fallback for reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or UI aliases `on`/`off` (mapped to `medium`/`none` on the API). |
| `OPENAI_API_KEY`            | Default API key for OpenAI chat and OpenAI transcription when the UI leaves key empty.                                                               |
| `OPENAI_BASE_URL`           | Optional alternate OpenAI-compatible URL for the default OpenAI connection.                                                                          |
| `OPENAI_MODEL`              | Default chat model name (default `gpt-4o-mini`).                                                                                                     |
| `LM_STUDIO_BASE_URL`        | LM Studio OpenAI base URL (default `http://127.0.0.1:1234/v1`).                                                                                      |
| `LM_STUDIO_MODEL`           | Default LM Studio model id (default `local-model`).                                                                                                  |
| `LM_STUDIO_API_KEY`         | Optional key for local server (default placeholder `lm-studio` if unset).                                                                            |
| `VALKADE_TRANSCRIBE_MODEL`     | OpenAI transcription model (default `gpt-4o-mini-transcribe`).                                                                                       |
| `OPENROUTER_API_KEY`        | Default key for OpenRouter connections when the UI leaves key empty.                                                                                 |
| `OPENROUTER_BASE_URL`       | OpenRouter base URL (default `https://openrouter.ai/api/v1`).                                                                                        |
| `VALKADE_SIDECAR_TOKEN`        | Bearer token every route except `/health` requires. Set by Electron; unset means 401 unless auth is optional.                                       |
| `VALKADE_SIDECAR_AUTH_OPTIONAL` | `1` disables token auth when `VALKADE_SIDECAR_TOKEN` is unset (local/test runs only).                                                               |
| `VALKADE_PYTHON_PORT`          | Port `server.py` binds on 127.0.0.1 (default `5123`; the app passes `5124` under `npm run dev`).                                                    |
| `VALKADE_MEMORY_DIR`           | Folder of the assistant's memory. Set by Electron; without it there is no memory.                                                                   |
| `VALKADE_FASTEMBED_MODEL`      | In-process embedding model for the workspace index (default `BAAI/bge-small-en-v1.5`).                                                              |
| `VALKADE_FASTEMBED_THREADS`    | ONNX Runtime CPU threads for fastembed (`0` = auto).                                                                                                |
| `VALKADE_EMBEDDINGS_BASE_URL` / `VALKADE_EMBEDDINGS_MODEL` / `VALKADE_EMBEDDINGS_API_KEY` | Optional OpenAI-compatible embeddings endpoint instead of fastembed (model default `text-embedding-3-small`). |

`CLARA_*` and `NEMO_*` names still work until v0.7.


## Dependencies

- `requirements.txt` (runtime): FastAPI, uvicorn, OpenAI SDK, LangChain, LangGraph (+ SQLite checkpointer), langchain-openai, LlamaIndex core + OpenAI embeddings, fastembed, onnxruntime, Mem0 + qdrant-client (local files only), MCP SDK, soundfile, diff-match-patch, pypdf, pillow, Black, basedpyright.
- `requirements-kokoro-pypi.txt` / `requirements-whisper-pypi.txt`: optional Kokoro TTS and faster-whisper, installed by `setup:python` (Kokoro + PyTorch) or the Dependencies window.
- `requirements-dev.txt`: test and lint tooling (pytest, pytest-asyncio, pytest-cov, httpx, deptry).
- `requirements.lock`: pins resolved from the bundled interpreter (`npm run bundle:python -- --force --write-lock`).