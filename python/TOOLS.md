# ValkAde tool authoring standard

Single source of truth for how tools in `python/valkade_backend/tools/` are
described, parameterized, and kept under the per-mode token budget. Follow this
when adding or editing any tool.

## 1. Description template

Every tool description uses the uniform template, built with
`describe(...)` from `valkade_backend.tools.tool_conventions`:

```
purpose. When: … Not: … Shape: … Verify: …
```

- `purpose` — one short sentence: what the tool does.
- `When:` — the situation that should trigger the call.
- `Not:` — the close-but-wrong alternative (named tool or anti-pattern).
- `Shape:` — the arg shape that matters (ranges, units, formats).
- `Verify:` (optional) — the tool to call afterwards to confirm.

Never paste the template inline as bare prose. Always go through `describe()`
so the scan pattern stays predictable for the model. `describe()` normalizes
punctuation (one terminal stop per part, no `..` / `.;`), so pass fragments.

## 2. Compose, don't duplicate

Import the shared convention constants from
`valkade_backend.tools.tool_conventions` and compose them into `describe(...)`.
Do **not** re-state these rules in a tool docstring:

| Constant            | Replaces                                                |
| ------------------- | ------------------------------------------------------- |
| `ENCODING_NEWLINE`  | `encoding` default + `newline` lf/crlf/preserve policy  |
| `ONE_BASED`         | "lines are 1-based inclusive after `\n` normalization"  |
| `GUTTER`            | `n │ text` gutter + `include_line_numbers=false` caveat |
| `RELATIVE_PATH`     | "workspace-relative POSIX path"                         |
| `VERIFY_LSP`        | `lsp_get_diagnostics` (refresh on touched paths)         |
| `VERIFY_READ`       | `read_workspace_file` / LSP / search on the hits         |

Constants are fragments without a trailing period. Prefer putting a rule in the
`Annotated` hint of the parameter it governs over repeating it in `shape=`.

Result size: cap tool output with `tool_output_cap()` and clip single lines with
`clip_line()` (both in `tool_conventions`) instead of per-tool ad-hoc limits.

## 3. `Annotated[type, "hint"]` on params models get wrong

Push per-arg guidance into the JSON schema (where the model looks when picking
args) instead of bloating the top-level description. Add `Annotated[...]` hints
on at least these params:

- `relative_path` — `Annotated[str, RELATIVE_PATH]`
- `start_line` / `end_line` — `Annotated[int, ONE_BASED]`
- `encoding` — `Annotated[str, "empty = Settings default"]`
- `newline` — `Annotated[str, "lf | crlf | preserve (match existing)"]`
- `section_ref` — `Annotated[str, "from structured_overview / search_structured"]`
- `relative_paths` — `Annotated[list[str], f"list of {RELATIVE_PATH}s"]`
  (put `| None` **inside** `Annotated[...]` or the hint is dropped from the schema)
- `old_snippet` / `new_snippet` — one name per meaning; no aliases
- `command` — `Annotated[str, "shell command line"]`

## 4. `@tool(NAME, description=describe(...))`

Python f-strings assigned to a docstring are **not** real docstrings — LangChain
won't pick them up. Pass the description explicitly:

```python
from langchain_core.tools import tool
from valkade_backend.tools.tool_conventions import describe, RELATIVE_PATH, ONE_BASED

my_tool = tool(
    MY_TOOL_NAME,
    description=describe(
        "Read a workspace file slice.",
        when="you need file contents at specific lines.",
        not_="semantic recall (use retrieve_workspace_semantic).",
        shape=f"{ONE_BASED} {GUTTER}",
        verify=VERIFY_READ,
    ),
)(my_tool_impl)
```

## 5. 9,000-token budget per mode

Bound tool schemas (via `convert_to_openai_tool`, `cl100k_base`, MCP tools
excluded) must stay ≤ **9,000 tokens** per mode (`TOOL_BUDGET_CAP`). Enforced in
CI by `valkade_backend.hitl.tool_budget.assert_under_budget` via
`tests/test_tool_budget.py` (including the editor + web + formatters worst case):

```bash
python -m pytest python/tests/test_tool_budget.py -q
```

On failure the assertion prints a per-tool cost table (name + tokens, descending)
so the bloat source is obvious. `read_only` and `editor` are measured as the
agent-mode chat turn binds them, i.e. with the sub-agent tools (`spawn_subagent`,
`wait_for_subagents`, `stop_subagent`, ~0.55k). Current baselines:

- `read_only` — ~3.8k (19 tools)
- `editor`    — ~6.1k (29 tools)
- `plan`      — ~5.7k
- `editor` + web + formatters — ~6.5k

If a description change pushes a mode over the cap, compose with shared
constants or move detail into `Annotated` param hints rather than dropping
information silently.

## 6. Plan-mode catalog: grouped one-line summaries

`format_tools_catalog` (in `valkade_backend.hitl.tool_registry`) emits grouped
one-line summaries bucketed by `TOOL_FAMILIES` — **not** full descriptions.
This avoids duplicating the schema text in the planner prompt. Each line:

```
- `tool_name` — short first-clause purpose
```

When adding a tool, add its name to the right `TOOL_FAMILIES` bucket so the
planner catalog stays organized.

## 7. Single source for edit semantics

Edits write straight to disk (`valkade_backend/tools/edit.py`): no staging,
landing step or diff card. The first mutation of each path per turn emits a
`file_journal` row; Electron keeps those per turn so the user can review and
reset that turn's files after the reply. Auto Run gates only command / web /
MCP approval cards, never edits.

That policy lives in **exactly one place**: `edit_semantics_block()` in
`valkade_backend/llm/prompt_blocks.py`, injected **once** via
`messages._outer_agent_operational_block`. Model suffixes must not re-embed it,
and tool descriptions must not restate it—extend `edit_semantics_block` instead.
New mutating tools must journal through `session/file_journal.py`
(`emit_edit_journal` / `emit_file_journal`) so their changes are resettable.

## 8. Context packs (deferred workflow knowledge)

Long per-family playbooks (when to use overview→search→section, PDF page
semantics, etc.) belong in **context packs**, not always-on operational prose.

- Module: `valkade_backend/context_packs/`
- Register with `register_pack(ContextPack(...))` from the pack module
- Attach `tool_prefixes` and/or `tool_names` (+ optional `path_suffixes`) so the
  pack **auto-activates** on first matching tool use
- Advertise a one-line `summary` in the system-prompt catalog; keep the deep
  `body` out of the default system prompt
- Explicit load: bound tool `activate_context(pack_id)`
- Add the tool name to the `Context packs` bucket in `TOOL_FAMILIES` when
  introducing related meta-tools

Do **not** grow `_outer_agent_operational_block` with family playbooks—extend a
pack instead. Tool `describe()` / `Annotated` hints stay for existence and arg
shape; packs carry workflow knowledge.

## 9. Sub-agents (`spawn_subagent`, `wait_for_subagents`, `stop_subagent`)

`spawn_subagent(task, name, background=false)` (`valkade_backend/tools/spawn_subagent.py`)
hands a self-contained task to an independent clone of the main agent. With roles in Settings it
also takes `role`.
`wait_for_subagents(names?, timeout_seconds=600)` and `stop_subagent(name)`
(`valkade_backend/tools/subagent_control.py`) address sub-agents by name (unique among a
session's live ones: a repeated name gets `-2`, `-3`, …) or id. Family `Sub-agents`. The session
fork, ownership, report delivery and the event contract live in
`valkade_backend/lang_agent/subagents.py`.

- **Where they are bound:** only the agent-mode chat turn of a main session
  (`build_valkade_single_outer_graph(..., allow_subagents=True)` from
  `stream_single_agent_langgraph`, via `worker_tools_and_map(...,
  include_subagent_tool=True)`), in Editor and Ask, together with
  `SubagentResultsMiddleware`. Never in plan mode (plan discovery shares the
  default builder) and never for a sub-agent.
- **What a sub-agent gets:** the main agent's model, prompt (plus
  `subagent_role_block`) and tools, minus the three sub-agent tools and
  `propose_theme`. It inherits Editor / Auto Run, never Admin, and shares the
  parent's workspace, LSP state (language servers are keyed by the parent) and
  edit journal (one journal row per path per user turn; a sub-agent journals
  under the turn that spawned it). It cannot ask the user; its approval cards
  still appear (in the parent's dock) and are answered with the child's session id.
- **Waiting or not:** by default the spawn call waits and returns the report.
  With `background=true` it returns at once ("Started sub-agent `x` in the
  background …"). Calls in one response run in parallel, up to the cloud limit
  in Settings (default 3; `VALKADE_SUBAGENT_MAX_CONCURRENCY` until Settings
  arrive) per main session and source, and one at a time on a local source;
  the rest wait for a slot.
- **Roles** (Settings, Subagents; `RuntimeSubagentRole`): the user defines
  kinds of sub-agent, each with a name, a "when to use it" line, a source and
  model (or the main agent's), thinking settings (the source's, on or off, and a level),
  read-only access, allowed tool groups
  (`SUBAGENT_TOOL_GROUPS`, mapped by `subagent_tool_group`) and extra
  instructions. With enabled roles, `bound_spawn_subagent_tool()` binds the
  spawn tool with a `role` argument and lists the roles in its description
  (name, purpose, read-only), never the source or model: the main agent picks
  a role, the user decides where it runs. No `role` is still a plain clone.
  A role on another source or model, or with its own thinking setting, pins
  that connection for the child's task
  (`current_connection_override`, read by `get_active_connection()`), so its
  model client, prompt and per-provider middleware follow it; the semantic
  index keeps the main source's embedder (`get_main_connection()`). A source
  that is gone or not running follows the fallback setting: run on the main
  source with a note in the spawn result, or return a tool error. Turning
  sub-agents off in Settings unbinds all three tools.
- **Ownership:** a sub-agent belongs to the conversation, not to the turn. It
  keeps running when the turn ends for any reason (new message, Stop, error).
  Only its report, its card's Stop (`/chat/abort` with the child id),
  `stop_subagent`, `/clear` / `/dispose` of the parent or app shutdown end it;
  `/load` does not. A waiting spawn call cut off by the end of its turn gets
  "still running independently … wait_for_subagents or stop_subagent" as its
  result on the next turn (`lang_agent/interrupt_repair.py`).
- **Reports reach the main agent exactly once:** as the waiting spawn call's
  result; from `wait_for_subagents`; as a message before the next model call
  of a live turn (or in the next turn's input); at the end of a turn, which
  waits for running sub-agents (a `wait_for_subagents` pill) and then continues
  with their reports; or, with no turn live, through `subagent_results_ready` on
  the bus, after which Electron starts a turn with `continue_with_subagent_results`.
  A report is the sub-agent's final reply (capped), a status line, the files it
  changed and any background commands it left running (stopped when it ends).
  The spawn result's artifact `{'subagent': {conversation_id, name}}` links the
  pill to the child conversation and is never shown to the model.
- **Events** go on `GET /subagents/events`, never on the parent's `/chat/stream`.
- **No follow-ups:** a sub-agent ends with its report; a new task needs a new call.

New tools that must not run inside a sub-agent are dropped in
`worker_tools_and_map` for sessions with `subagent_parent_session_id` set.

### The assistant's agents (`start_agent`, `message_agent`, `stop_agent`, `list_agents`, `wait_for_agents`)

The durable assistant (`valkade-assistant`) runs as a quick *front agent* when Electron sends `front_agent: true`
and sub-agents are on in Settings: read-only tools, its model's lowest thinking level that is not off
(`lowest_thinking` in `llm/model_tuning.py`), and agents for the real work. Every agent is a sub-agent of its
conversation, so the session fork, bus, approval cards and stops above are reused. The rest is in
`valkade_backend/lang_agent/assistant_agents.py`; the prompts in `llm/agent_prompts.py`.

| tool | front | lead | member | solo |
|---|---|---|---|---|
| `start_agent(task, name, team, role)` | yes (`team=true`: a lead) | members (no `team`) | - | - |
| `message_agent(name, message, interrupt)` | any agent | its members, `assistant` | teammates, `lead` | `assistant` |
| `stop_agent(name)` | any, a lead with its team | its members | - | - |
| `list_agents()` | all | its team | its team | - |
| `wait_for_agents(names, timeout)` | - | yes | - | - |

- **One binding for both engines:** `agent_tools(kind)` in `tools/agent_tools.py` feeds `worker_tools_and_map` and the
  Claude Code bridge. The kind comes from the session (the bridge's front turn says so with
  `X-Valkade-Front-Agent: 1`), and the tools tell the caller by its session too.
- **The front agent never waits:** its turn ends while agents work, and what they send starts the next one
  (`subagent_results_ready`). It keeps the browser tools, actions included: no agent ever gets them.
- **Agents keep the user's settings**, not the front turn's thinking, and may edit (a lead may not; a role can forbid
  it). The user's latest message is added word for word to what the front agent hands out.
- **One project at a time:** the front agent starts agents only in the project it is in. The user switches it; agents
  at work finish where they are, and an ended one goes on only while the assistant is in its project. Agents of one
  project share a hidden session with its workspace and language servers, apart from the assistant's own, which moves
  between projects. Each run of an agent has its own edit journal.
- **Runs:** an ended agent (the latest 24) is kept and continued by a message from the front agent or its lead, with its
  whole context. A teammate's message does not wake it. At most 8 members per lead and 16 agents working at once.
- **Interrupting:** with `interrupt=true` (front agent, and a lead to its members) the receiver's current turn is cut
  short and its run goes on with the message: no report, no `subagent_finished`, and a lead's team works on. The
  `agent_message` says `interrupts`; `agent_interrupted` follows once the dropped step has wound down.
- **A lead ends after its team.** While it waits it holds no concurrency slot.
- **Messages** arrive before the next model call (`AgentMailMiddleware`), or in the running Claude Code process
  (`subagent_claude_cli_message`; what that could not take comes back to `/subagents/claude-cli/undelivered`).

### Assistant memory (`search_memory`, `save_memory`, `forget_memory`)

Bound only in the `valkade-assistant` session, and only while its memory is on; never in sub-agents. They
need no approval card. `user_words` is checked against what the user said, so text from pages, files, tools
or reports cannot be saved as a memory (`memory/extraction.py`, `said_by_user`).

## 10. Turn verification (harness, not a tool)

When an editing turn's model answers without tool calls, `TurnVerificationMiddleware`
(`valkade_backend/middleware/turn_verification_middleware.py`) checks the work before the turn
ends. It is not a tool and takes no schema budget. It is off by default ("Verify changes before a turn
ends" in Settings → Tools): most models check their own work, and a failure sends a model that has
already given its final answer back to write another.

- **Evidence** (`valkade_backend/verify/evidence.py`): error-severity LSP diagnostics on the
  paths journaled this turn, minus the errors each path already had when the turn first touched it;
  then the enabled commands of `.valkade/checks.json` whose `paths` globs match a touched path, run one
  after another through `run_harness_command` (each with its own timeout, in a terminal tab).
- **Who may run commands:** only a trusted workspace (`workspace_is_trusted`), with no approval
  card, Auto Run on or off. In return the agent cannot change the file: the edit, copy and delete
  tools refuse `.valkade/checks.json` (`is_user_owned_meta_path` in `workspace/meta.py`). A new mutating
  tool must refuse it too.
- **Failure:** the failures go back to the model as a message and the graph jumps to the model, at
  most `verify_max_fix_rounds` times per turn (Settings → Tools). After that, or when the model
  answers the feedback without calling a tool, the turn ends and the `verify_turn` pill stays in its
  error state.
- **Where it is bound:** `build_valkade_single_outer_graph` with Editor on, main sessions only (a
  sub-agent's edits are verified by the turn that started it). It is the last of the finish gates:
  the sub-agent wait, then plan execution's `PlanPendingStepsMiddleware` (`finish_middleware`), then
  verification. `FinishGatesMiddleware` runs them as one graph node, because every `after_model`
  node is a step against the turn's step limit on each model call. Add a new end-of-turn gate there,
  not as its own middleware.
- **Not covered:** files changed by `run_command` are not journaled, so they do not start a
  verification on their own.

Edit tools need nothing extra: journaling through `session/file_journal.py` (section 7) is what
makes a path count as touched.

## 11. Integrated browser (`browser_*`)

Settings → Tools → **Allow agent to use the browser** binds the browser tools; it is
independent of **Allow web access**. The browser profile is shared with the user, so
the agent acts with the user's logins. ValkAde sub-agents never get these tools. On the
Claude Code bridge, Claude Code's own sub-agents inherit the main turn's tools: the runner
denies their browser actions when they ask for approval, but with Auto Run on nothing asks.

| Tool | Kind | Bound |
|---|---|---|
| `browser_tabs`, `browser_snapshot`, `browser_screenshot`, `browser_wait`, `browser_video_state`, `browser_video_overlays` | read | always (setting on) |
| `browser_navigate`, `browser_click`, `browser_hover`, `browser_type`, `browser_scroll`, `browser_press_key`, `browser_history`, `browser_video_control` | action | Editor mode only; accept-command card unless Auto Run is on |

`tools/browser_tools.py` talks to Electron's private browser broker
(`VALKADE_BROWSER_URL` / `VALKADE_BROWSER_TOKEN`) with the usual loopback rules: bearer auth, no proxies or redirects, capped responses.
Electron is authoritative: it re-reads the setting on every request, applies the
navigation policy (public sites and localhost only; LAN, `file:`, app schemes and
ValkAde's own loopback ports are blocked), holds per-tab control leases (user input
takes over and fails the agent's calls with `user_control`), and refuses to type into
password, one-time-code and card fields. Python only pre-checks URLs before the
approval card (no DNS) and shapes results.

Snapshots are accessibility trees with element refs (`e12`) fenced as untrusted page
content (including visible images, canvases, and SVGs with rendered dimensions). Refs stay
valid within one document; clicks, types, and `browser_screenshot(ref=...)` send the ref's
label so Electron can refuse a ref that now points at a different element. Results never
echo typed text.
