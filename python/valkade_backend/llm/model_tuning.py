"""Heuristic tuning for optimization presets (Qwen, Gemma, Generic).

The desktop **Optimization template** (``optimization_preset`` on the active connection) selects
which profile is active. Model ids alone do **not** enable Qwen or Gemma profiles; pick **qwen** or
**gemma** in Settings when you want those behaviors.

**Gemma** (LM Studio / OpenAI-compatible): use the **gemma** template. Thinking is boolean (``thinking_mode``),
not OpenAI ``reasoning_effort`` tiers. Recommended ``temperature`` / ``top_p`` / ``top_k`` are written onto
the connection when the template is selected; inference uses those connection fields directly.
Gemma does not add extra system-prompt notes.

``max_output_tokens`` on the connection sets API ``max_tokens`` when positive. ``0`` means no limit on
the model client; local servers still get the 24576 per-step default from ``bounded_step_settings``.
Optional env ``CLARA_QWEN_DEFAULT_MAX_OUTPUT_TOKENS`` / ``CLARA_GEMMA_DEFAULT_MAX_OUTPUT_TOKENS``
only apply when explicitly set. Global env ``CLARA_CHAT_MAX_OUTPUT_TOKENS`` still wins for all models
when set and positive.
"""

from __future__ import annotations

from valkade_backend.config import env_clara

import os
from dataclasses import replace
from typing import Any

from valkade_backend.domain import RuntimeConnection
from valkade_backend.session.state import runtime_config


def is_qwen_family(model: str) -> bool:
    """True when the configured model id is likely Qwen (local or API)."""
    return 'qwen' in (model or '').lower()


def is_qwen35_vision_model(model: str) -> bool:
    """True when the model id is likely a natively multimodal Qwen3.5 variant (e.g. qwen3.5-27b)."""
    normalized = (model or '').lower().replace('_', '-')
    return 'qwen3.5' in normalized or 'qwen3-5' in normalized or 'qwen-3.5' in normalized


def is_gemma_family(model: str) -> bool:
    """True when the configured model id is likely Google Gemma (local or API)."""
    return 'gemma' in (model or '').lower()


def optimization_preset(connection: RuntimeConnection) -> str:
    return (getattr(connection, 'optimization_preset', None) or 'generic').strip().lower()


def qwen_optimize_profile_active(connection: RuntimeConnection) -> bool:
    """True when the Qwen optimization template is selected."""
    return optimization_preset(connection) == 'qwen'


def gemma_optimize_profile_active(connection: RuntimeConnection) -> bool:
    """True when the Gemma optimization template is selected."""
    return optimization_preset(connection) == 'gemma'


def outer_agent_brief_enabled(connection: RuntimeConnection) -> bool:
    """True for every preset: first-turn primary prose is shown as a ValkAde brief pill."""
    del connection
    return True


def gemma_output_parsing_active(connection: RuntimeConnection) -> bool:
    """True when Gemma 4 ``<|channel>`` output should be split into reasoning vs visible text."""
    return gemma_optimize_profile_active(connection)


def gemma_enable_thinking_for_llm(connection: RuntimeConnection) -> bool | None:
    """Map Settings ``thinking_mode`` to llama-server ``chat_template_kwargs.enable_thinking``.

    Live Jinja caps win when present. Without caps, Gemma and Qwen presets send boolean thinking.
    """
    return enable_thinking_kwarg_for_llm(connection)


def _connection_exposes_enable_thinking(connection: RuntimeConnection) -> bool:
    """True when ``enable_thinking`` should be sent for this connection."""
    caps = getattr(connection, 'chat_template_reasoning', None)
    if isinstance(caps, dict):
        if caps.get('enableThinking'):
            return True
        return optimization_preset(connection) == 'qwen' and caps.get('reasoningEffortValues') is not None
    return gemma_optimize_profile_active(connection) or qwen_optimize_profile_active(connection)


def enable_thinking_kwarg_for_llm(connection: RuntimeConnection) -> bool | None:
    """Return ``enable_thinking`` for ``chat_template_kwargs``, or ``None`` to omit it."""
    if not _connection_exposes_enable_thinking(connection):
        return None
    mode = (getattr(connection, 'thinking_mode', None) or 'default').strip().lower()
    if mode == 'on':
        return True
    if mode == 'off':
        return False
    return None


def connection_exposes_reasoning_effort(connection: RuntimeConnection) -> bool:
    """True when OpenAI-style ``reasoning_effort`` should be sent for this connection."""
    caps = getattr(connection, 'chat_template_reasoning', None)
    if isinstance(caps, dict):
        return caps.get('reasoningEffortValues') is not None
    return not gemma_optimize_profile_active(connection)


#: Reasoning efforts from least to most; ``none`` / ``off`` are no thinking at all.
_EFFORTS_ASCENDING = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')


def lowest_thinking(connection: RuntimeConnection) -> RuntimeConnection:
    """``connection`` on the lowest thinking level its model offers that is not off.

    A model that only knows on and off, or whose levels nobody knows, keeps the user's setting: a level
    it does not take would fail the request.
    """
    caps = connection.chat_template_reasoning
    compat_method = (connection.open_ai_compat or {}).get('thinkingMethod') if connection.provider == 'openai-compatible' else None
    if isinstance(caps, dict):
        offered = [str(v).strip().lower() for v in caps.get('reasoningEffortValues') or []]
    elif compat_method in ('none', 'chat_template_kwargs') or gemma_optimize_profile_active(connection):
        offered = []
    elif (
        compat_method in ('reasoning_effort', 'reasoning')
        or qwen_optimize_profile_active(connection)
        or (connection.reasoning_effort or '').strip().lower() in ('on', *_EFFORTS_ASCENDING)
    ):
        # Every server that takes an effort knows ``low``; not every one knows ``minimal``.
        offered = ['minimal'] if connection.reasoning_effort == 'minimal' else ['low']
    else:
        offered = []
    level = next((effort for effort in _EFFORTS_ASCENDING if effort in offered), '')
    if not level:
        return connection
    mode = 'default' if (connection.thinking_mode or '').strip().lower() == 'off' else connection.thinking_mode
    return replace(connection, reasoning_effort=level, thinking_mode=mode)


def effective_parallel_tool_calls(connection: RuntimeConnection) -> bool:
    """Whether the API request should allow multiple tool calls in one completion."""
    return bool(connection.parallel_tool_calls)


def sends_parallel_tool_calls_field(connection: RuntimeConnection) -> bool:
    """False for an ``openai-compatible`` server that rejects ``parallel_tool_calls``."""
    if connection.provider != 'openai-compatible':
        return True
    return bool((connection.open_ai_compat or {}).get('sendParallelToolCalls', True))


def connection_user_sampling_kwargs_for_llm(connection: RuntimeConnection) -> dict[str, Any]:
    """Map explicit Settings sampling fields to ``ChatOpenAI`` kwargs / ``extra_body``.

    ``top_p`` uses the standard Chat Completions field. ``top_k``, ``min_p``, and
    ``repeat_penalty`` are sent in ``extra_body`` for OpenAI-compatible locals
    (e.g. llama.cpp ``llama-server``); ``presence_penalty`` uses the standard field.
    """
    out: dict[str, Any] = {}
    extra: dict[str, Any] = {}

    tp = getattr(connection, 'top_p', None)
    tk = getattr(connection, 'top_k', None)
    if tp is not None:
        out['top_p'] = float(tp)
    if tk is not None:
        extra['top_k'] = int(tk)

    mnp = getattr(connection, 'min_p', None)
    if mnp is not None:
        extra['min_p'] = float(mnp)

    pr = getattr(connection, 'presence_penalty', None)
    if pr is not None:
        out['presence_penalty'] = float(pr)

    rpen = getattr(connection, 'repeat_penalty', None)
    if rpen is not None:
        extra['repeat_penalty'] = float(rpen)

    if extra:
        out['extra_body'] = extra
    return out


def gemma_sampling_kwargs_for_llm(connection: RuntimeConnection) -> dict[str, Any]:
    """Deprecated no-op: Gemma sampling is applied via connection ``top_p`` / ``top_k``.

    Kept for call-site compatibility; Settings writes recommended values onto the
    connection when the Gemma template is selected.
    """
    _ = connection
    return {}


def llm_optional_kwargs(connection: RuntimeConnection) -> dict[str, Any]:
    """Extra ``ChatOpenAI`` kwargs (e.g. ``max_tokens``) derived from env, connection, then preset profiles."""
    out: dict[str, Any] = {}
    global_max = env_clara('CLARA_CHAT_MAX_OUTPUT_TOKENS', '').strip()
    if global_max.isdigit():
        v = int(global_max)
        if v > 0:
            out['max_tokens'] = v
        return out
    conn_max = int(getattr(connection, 'max_output_tokens', 0) or 0)
    if conn_max > 0:
        out['max_tokens'] = conn_max
        return out
    # Settings 0 = no max_tokens. Preset env caps apply only when explicitly set.
    if qwen_optimize_profile_active(connection):
        raw = env_clara('CLARA_QWEN_DEFAULT_MAX_OUTPUT_TOKENS', '').strip()
        if raw.isdigit():
            default_max = int(raw)
            if default_max > 0:
                out['max_tokens'] = default_max
        return out
    if gemma_optimize_profile_active(connection):
        raw = env_clara('CLARA_GEMMA_DEFAULT_MAX_OUTPUT_TOKENS', '').strip()
        if raw.isdigit():
            default_max = int(raw)
            if default_max > 0:
                out['max_tokens'] = default_max
        return out
    return out


def tool_calling_and_edit_semantics_suffix(
    _connection: RuntimeConnection | None = None,
    *,
    direct_workspace_edits: bool = False,
) -> str:
    """API tool-channel reminder only.

    Edit semantics and discovery policy live once in ``edit_semantics_block`` /
    ``messages._outer_agent_operational_block``. ``direct_workspace_edits`` is kept for
    call-site compatibility and intentionally unused.
    """
    _ = direct_workspace_edits
    return (
        '\n\nInvoke tools only through the API tool-calling channel; never write raw tool calls in plain assistant text.\n'
    )


def parallel_batching_prompt_suffix() -> str:
    """When parallel tool calls are enabled, encourage batching independent reads in one completion."""
    return (
        '\nBatch independent read, search, or LSP calls together in one turn when possible.\n'
    )


def qwen_vision_prompt_suffix(connection: RuntimeConnection) -> str:
    """Hint to use ``read_workspace_image`` when Qwen preset is active on a Qwen3.5 vision model."""
    from valkade_backend.tools.workspace_image import _server_reports_no_vision

    if not qwen_optimize_profile_active(connection):
        return ''
    if not is_qwen35_vision_model(connection.model):
        return ''
    if _server_reports_no_vision(connection):
        return ''
    return (
        '\nFor workspace images (PNG/JPEG/GIF/WebP/BMP), call `read_workspace_image` (optional `focus`). '
        'Chat-attached images load automatically; re-open via `read_workspace_image` using the `Attached image:` path.\n'
    )


def qwen_system_prompt_suffix(connection: RuntimeConnection | None = None) -> str:
    """Backward-compatible name: the universal tool-channel reminder (no Qwen-only edit lines remain)."""
    return tool_calling_and_edit_semantics_suffix(connection)


def combined_model_prompt_suffix(
    connection: RuntimeConnection,
    *,
    session: object | None = None,
    apply_mode: bool = False,
) -> str:
    """Tool-channel reminder plus optional parallel / Qwen notes.

    Gemma uses inference settings and chat-template parsing only—no extra prompt notes.
    ``session`` / ``apply_mode`` are kept for call-site compatibility; edit semantics are
    assembled once in ``build_system_prompt`` operational guidance.
    """
    _ = session, apply_mode
    parts = [tool_calling_and_edit_semantics_suffix(connection)]
    if effective_parallel_tool_calls(connection):
        parts.append(parallel_batching_prompt_suffix())
    if qwen_optimize_profile_active(connection):
        parts.append(qwen_vision_prompt_suffix(connection))
    return ''.join(parts)
