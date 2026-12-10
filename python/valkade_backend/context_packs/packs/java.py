"""Java Maven/Gradle project bootstrap guidance and deferred ``java_bootstrap_project`` tool."""

from __future__ import annotations

from textwrap import dedent

from valkade_backend.context_packs.registry import ContextPack, register_pack

_JAVA_TOOL_NAMES = ('java_bootstrap_project',)

register_pack(
    ContextPack(
        id='java',
        summary='Java Maven/Gradle bootstrap for loose `.java` folders (`java_bootstrap_project`)',
        body=dedent(
            """
            Java project bootstrap workflow:
            - Call `java_bootstrap_project` before creating `.java` files when no parent up to the workspace root has `pom.xml`, `build.gradle(.kts)`, or `settings.gradle(.kts)`.
            - Never hard-code jar paths — declare dependencies as `group:artifact:version` (`org.openjfx:javafx-*` adds the JavaFX plugin automatically).
            - If a Maven or Gradle build file already exists, edit it directly instead of bootstrapping.
            - Verify with `lsp_get_diagnostics` on a `.java` file after bootstrapping.
            """
        ).strip(),
        tool_names=_JAVA_TOOL_NAMES,
        deferred_tool_names=_JAVA_TOOL_NAMES,
    )
)
