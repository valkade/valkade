"""Settings → Tools → Limits: the configured caps apply only while the toggle is on."""

from __future__ import annotations

import pytest

from valkade_backend.domain import RuntimeToolsConfig
from valkade_backend.session.schemas import RuntimeToolsRequest
from valkade_backend.session.state import runtime_config
from valkade_backend.tools import json_tools, workspace, wsdl_tools, xml_tools


@pytest.fixture(autouse=True)
def _restore_runtime_tools():
    saved = runtime_config.tools
    yield
    runtime_config.tools = saved


def test_limits_off_by_default_use_ceilings() -> None:
    runtime_config.tools = RuntimeToolsConfig(max_file_read_lines=50, max_search_results=5)
    assert workspace._effective_max_file_read_lines() == 2000
    assert workspace._effective_max_search_results() == 200
    for mod in (json_tools, xml_tools, wsdl_tools):
        assert mod._effective_max_search_matches(500) == 200


def test_limits_on_use_configured_values() -> None:
    runtime_config.tools = RuntimeToolsConfig(
        max_file_read_lines=50, max_search_results=5, enforce_tool_limits=True
    )
    assert workspace._effective_max_file_read_lines() == 50
    assert workspace._effective_max_search_results() == 5
    for mod in (json_tools, xml_tools, wsdl_tools):
        assert mod._effective_max_search_matches(500) == 5


@pytest.mark.parametrize(('raw', 'expected'), [(None, False), (True, True), ('on', True), ('false', False)])
def test_request_parses_enforce_tool_limits(raw: object, expected: bool) -> None:
    payload = {} if raw is None else {'enforceToolLimits': raw}
    assert RuntimeToolsRequest.model_validate(payload).enforceToolLimits is expected
