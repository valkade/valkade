"""HTML5 video playback, captions, and ad-overlay tools (``browser_video_*``)."""

from __future__ import annotations

from textwrap import dedent

from valkade_backend.context_packs.registry import ContextPack, register_pack

_VIDEO_TOOL_NAMES = ('browser_video_state', 'browser_video_overlays', 'browser_video_control')

register_pack(
    ContextPack(
        id='browser_video',
        summary='HTML5 `<video>` playback, captions, and skip/ad overlays (`browser_video_*`)',
        body=dedent(
            """
            HTML5 video & overlay workflow:
            - Use `browser_video_state` to inspect playback state, timestamps, captions, custom controls, and `<video>` refs.
            - Use `browser_video_overlays` to locate clickable Skip Ad / Skip Intro / Ad Close refs and track multi-ad pods; click actionable refs with `browser_click`.
            - Use `browser_video_control` (Editor mode) to play, pause, seek, step frames, adjust rate/volume/mute, or toggle captions.
            - Call `browser_hover(ref=<video_ref>)` before clicking hover-hidden custom player controls, or `browser_screenshot(ref=<video_ref>)` to inspect a frame visually.
            """
        ).strip(),
        tool_names=_VIDEO_TOOL_NAMES,
        deferred_tool_names=_VIDEO_TOOL_NAMES,
    )
)
