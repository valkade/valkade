"""Install the llama.cpp ``llama-server`` binary into the runtime bin dir.

Asset selection is CUDA/Vulkan-aware:
  * Windows x64 + NVIDIA + CUDA 13.x driver -> prebuilt ``cuda-13.5`` asset + cudart DLLs
  * Windows x64 + NVIDIA + CUDA 12.x driver -> prebuilt ``cuda-12.4`` asset + cudart DLLs
  * Windows x64 + NVIDIA + no/unknown CUDA driver -> CPU fallback
  * Linux x64 + NVIDIA + CUDA 13.x driver -> prebuilt ``ubuntu-cuda-13.5`` asset + CUDA runtime libs
  * Linux x64 + NVIDIA + CUDA 12.x driver -> prebuilt ``ubuntu-cuda-12.8`` asset + CUDA runtime libs
  * Linux x64 + NVIDIA + no/unknown/older CUDA driver -> prebuilt ``vulkan`` asset (GPU
    accel via the Vulkan driver that ships with the NVIDIA driver; no CUDA toolkit needed)
  * Linux x64 + NVIDIA + ``CLARA_LLAMA_SERVER_CUDA=compile`` -> compile from source
    with ``-DGGML_CUDA=ON`` (requires cmake + gcc + CUDA toolkit; errors clearly if missing)
  * macOS / Linux arm64 / no NVIDIA -> CPU build (existing behavior)

Override the auto choice with ``CLARA_LLAMA_SERVER_CUDA`` (``cpu`` | ``cuda-12`` |
``cuda-13`` | ``vulkan`` | ``compile`` | ``auto``).
"""

from __future__ import annotations

import json
import logging
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen

from valkade_backend.config import env_clara
from valkade_backend.runtime.deps.cancel import raise_if_cancelled
from valkade_backend.runtime.deps.download import (
    chmod_executable,
    clear_ready_marker,
    download_file,
    extract_archive,
    marker_with_legacy_fallback,
    read_ready_marker,
    run_streaming,
    with_download_lock,
    write_ready_marker,
)
from valkade_backend.runtime.deps.paths import (
    get_runtime_bin_dir,
    get_runtime_downloads_dir,
    llama_server_binary,
)
from valkade_backend.runtime.deps.progress import PROGRESS
from valkade_backend.runtime.deps.providers import gpu_detect

logger = logging.getLogger('valkade.runtime.deps.llama_server')

DEP_ID = 'llama-server'
# Pin a known release tag; override with VALKADE_LLAMA_SERVER_VERSION (e.g. b12774).
# Need >= b10344 for Nemotron 3.5 Lightning MTP (nextn) GGUF tensors.
# b12774 (2026-11-26): ggml-org v1.1.0 stable release (the v1.1.0 release only
# attaches nightly-tag.txt pointing at b12774, which hosts the prebuilt assets).
# Asset naming is unchanged from b12182 (win cuda-12.4/cuda-13.5, ubuntu
# cuda-12.8/cuda-13.5 + cudart tarballs).
DEFAULT_TAG = 'b12774'
SIZE_HINT = '~40–780 MB (CPU ~40 MB; CUDA build + CUDA runtime libs up to ~780 MB)'

VARIANT_MARKER = '.valkade-llama-variant'
#: Pre-rename marker; read when ``runtime/bin`` has no :data:`VARIANT_MARKER` yet.
LEGACY_VARIANT_MARKER = '.clara-llama-variant'
CHANNEL_MARKER = '.valkade-llama-channel'
_VALID_CHANNELS = ('stable', 'nightly')
GITHUB_RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=15'
# CUDA build timeout for the Linux compile-from-source path.
COMPILE_TIMEOUT_S = 1800

# Prebuilt CUDA variants shipped by ggml-org, per host OS (x64 only).
# (asset template, CUDA runtime bundle template, variant label)
# The variant KEYS (``cuda-12`` / ``cuda-13``) are shared across platforms; the
# exact CUDA minor differs (Windows 12.4 vs Linux 12.8). The Windows cudart zip
# name has no tag; the Linux cudart tarball's does.
_WIN_CUDA_ASSETS = {
    'cuda-12': ('llama-{tag}-bin-win-cuda-12.4-x64.zip', 'cudart-llama-bin-win-cuda-12.4-x64.zip', 'cuda-12.4'),
    'cuda-13': ('llama-{tag}-bin-win-cuda-13.5-x64.zip', 'cudart-llama-bin-win-cuda-13.5-x64.zip', 'cuda-13.5'),
}
_LINUX_CUDA_ASSETS = {
    'cuda-12': (
        'llama-{tag}-bin-ubuntu-cuda-12.8-x64.tar.gz',
        'cudart-llama-{tag}-bin-ubuntu-cuda-12.8-x64.tar.gz',
        'cuda-12.8',
    ),
    'cuda-13': (
        'llama-{tag}-bin-ubuntu-cuda-13.5-x64.tar.gz',
        'cudart-llama-{tag}-bin-ubuntu-cuda-13.5-x64.tar.gz',
        'cuda-13.5',
    ),
}
_CUDA_VARIANTS = ('cuda-12', 'cuda-13')

# All variants ``install(variant=...)`` may be forced to (internal names).
# ``compile`` (from the env var) maps to ``cuda-compiled``.
_VALID_VARIANTS = ('cpu', 'cuda-12', 'cuda-13', 'vulkan', 'cuda-compiled')


def _explicit_version_override() -> str | None:
    raw = env_clara('CLARA_LLAMA_SERVER_VERSION', '').strip()
    return raw or None


def _pinned_tag() -> str:
    return _explicit_version_override() or DEFAULT_TAG


def _resolve_channel(channel: str | None) -> str:
    """Resolve the requested release channel (``stable`` or ``nightly``)."""
    if channel is not None:
        normalized = channel.strip().lower()
        if normalized in _VALID_CHANNELS:
            return normalized
        raise RuntimeError(
            f'Unsupported llama-server channel {channel!r}; expected one of {_VALID_CHANNELS}'
        )
    raw = env_clara('CLARA_LLAMA_SERVER_CHANNEL', '').strip().lower()
    if raw in _VALID_CHANNELS:
        return raw
    if raw:
        logger.warning(
            'ignoring unsupported VALKADE_LLAMA_SERVER_CHANNEL=%r (expected stable|nightly)',
            raw,
        )
    return 'stable'


def _expected_assets_for_variant(tag: str, variant: str) -> tuple[str, ...]:
    """Return the GitHub release asset names required for ``variant`` at ``tag``."""
    if variant == 'cuda-compiled':
        return ()
    if variant in _CUDA_VARIANTS:
        table = _cuda_assets()
        if not table or variant not in table:
            return ()
        asset_tmpl, cudart_tmpl, _label = table[variant]
        return (asset_tmpl.format(tag=tag), cudart_tmpl.format(tag=tag))
    if variant == 'vulkan':
        asset = _vulkan_asset_name(tag)
        return (asset,) if asset else ()
    return (_cpu_asset_name(tag),)


def _fetch_latest_nightly_tag(variant: str) -> str:
    """Query GitHub releases for the newest ``bXXXX`` build with assets for ``variant``.

    Skipping releases that are still uploading assets prevents 404s when a new
    nightly tag was just cut on GitHub Actions.
    """
    raise_if_cancelled(DEP_ID)
    PROGRESS.emit(DEP_ID, 'queued', message='Checking latest llama.cpp nightly release…')
    req = Request(
        GITHUB_RELEASES_API,
        headers={
            'User-Agent': 'ValkAde',
            'Accept': 'application/vnd.github+json',
        },
    )
    try:
        with urlopen(req, timeout=20) as resp:
            releases = json.loads(resp.read().decode('utf-8'))
    except (URLError, OSError, ValueError) as exc:
        raise RuntimeError(
            f'Could not fetch latest llama.cpp nightly release from GitHub: {exc}'
        ) from exc
    raise_if_cancelled(DEP_ID)

    if not isinstance(releases, list):
        raise RuntimeError('Unexpected response from GitHub releases API for llama.cpp')

    candidates: list[tuple[int, str, set[str]]] = []
    for rel in releases:
        if not isinstance(rel, dict) or rel.get('draft'):
            continue
        tag = str(rel.get('tag_name') or '').strip()
        build_num = _build_number(tag)
        if build_num is None:
            continue
        raw_assets = rel.get('assets')
        if not isinstance(raw_assets, list) or not raw_assets:
            continue
        asset_names = {str(a.get('name') or '') for a in raw_assets if isinstance(a, dict)}
        candidates.append((build_num, tag, asset_names))

    # Prefer the highest bXXXX build number rather than trusting API creation order.
    candidates.sort(key=lambda item: item[0], reverse=True)

    fallback_tag: str | None = None
    for _build_num, tag, asset_names in candidates:
        expected = _expected_assets_for_variant(tag, variant)
        if not expected or all(name in asset_names for name in expected):
            logger.info('resolved latest llama.cpp nightly tag=%s variant=%s', tag, variant)
            return tag
        if fallback_tag is None:
            fallback_tag = tag

    if fallback_tag:
        logger.warning(
            'latest llama.cpp nightly releases did not list expected assets for %s; falling back to %s',
            variant,
            fallback_tag,
        )
        return fallback_tag
    raise RuntimeError('No llama.cpp nightly release with prebuilt binaries was found on GitHub')


def _forced_variant() -> str | None:
    """Return a forced variant from ``CLARA_LLAMA_SERVER_CUDA`` or ``None`` for auto.

    ``compile`` maps to the internal ``cuda-compiled`` variant.
    """
    raw = env_clara('CLARA_LLAMA_SERVER_CUDA', '').strip().lower()
    if not raw or raw == 'auto':
        return None
    mapping = {
        'cpu': 'cpu',
        'cuda-12': 'cuda-12',
        'cuda-13': 'cuda-13',
        'vulkan': 'vulkan',
        'compile': 'cuda-compiled',
    }
    if raw in mapping:
        return mapping[raw]
    logger.warning(
        'ignoring unsupported VALKADE_LLAMA_SERVER_CUDA=%r (expected cpu|cuda-12|cuda-13|vulkan|compile|auto)',
        raw,
    )
    return None


def _cpu_asset_name(tag: str) -> str:
    system = sys.platform
    machine = platform.machine().lower()
    if system.startswith('linux'):
        if machine in ('aarch64', 'arm64'):
            return f'llama-{tag}-bin-ubuntu-arm64.tar.gz'
        return f'llama-{tag}-bin-ubuntu-x64.tar.gz'
    if system == 'darwin':
        if machine in ('aarch64', 'arm64'):
            return f'llama-{tag}-bin-macos-arm64.tar.gz'
        return f'llama-{tag}-bin-macos-x64.tar.gz'
    if system.startswith('win'):
        if machine in ('aarch64', 'arm64'):
            return f'llama-{tag}-bin-win-cpu-arm64.zip'
        return f'llama-{tag}-bin-win-cpu-x64.zip'
    raise RuntimeError(f'Unsupported platform for llama-server: {system}/{machine}')


def _vulkan_asset_name(tag: str) -> str | None:
    """Return the ggml-org Vulkan prebuilt asset name for this host, or ``None``.

    Vulkan prebuilts exist for Linux x64 and Windows x64 (not arm64, not macOS).
    """
    system = sys.platform
    machine = platform.machine().lower()
    if system.startswith('linux') and machine not in ('aarch64', 'arm64'):
        return f'llama-{tag}-bin-ubuntu-vulkan-x64.tar.gz'
    if system.startswith('win') and machine not in ('aarch64', 'arm64'):
        return f'llama-{tag}-bin-win-vulkan-x64.zip'
    return None


def _cuda_assets() -> dict[str, tuple[str, str, str]] | None:
    """Return this host's prebuilt CUDA asset table, or ``None`` if ggml-org ships none."""
    machine = platform.machine().lower()
    if machine in ('aarch64', 'arm64'):
        return None
    if sys.platform.startswith('win'):
        return _WIN_CUDA_ASSETS
    if sys.platform.startswith('linux'):
        return _LINUX_CUDA_ASSETS
    return None


def _select_cuda_variant(gpu: gpu_detect.NvidiaGpuInfo) -> str | None:
    """Pick ``cuda-12`` or ``cuda-13`` from the CUDA driver version (Windows and Linux)."""
    major = gpu.cuda_major
    if major is None:
        return None
    if major >= 13:
        return 'cuda-13'
    if major >= 12:
        return 'cuda-12'
    return None


def select_variant() -> str:
    """Resolve the variant this host should install.

    Returns ``cpu``, ``cuda-12``, ``cuda-13`` (Windows/Linux x64 prebuilts),
    ``vulkan``, or ``cuda-compiled`` (Linux source build, opt-in only).
    """
    forced = _forced_variant()
    if forced is not None:
        return forced

    system = sys.platform
    machine = platform.machine().lower()
    if system.startswith('win') and machine not in ('aarch64', 'arm64'):
        gpu = gpu_detect.detect_nvidia_gpu()
        if gpu.present:
            cuda_variant = _select_cuda_variant(gpu)
            if cuda_variant:
                return cuda_variant
            logger.info('NVIDIA GPU detected but CUDA driver version unknown; falling back to CPU')
        return 'cpu'

    if system.startswith('linux') and machine not in ('aarch64', 'arm64'):
        gpu = gpu_detect.detect_nvidia_gpu()
        if gpu.present:
            cuda_variant = _select_cuda_variant(gpu)
            if cuda_variant:
                return cuda_variant
            # Vulkan prebuilt gives GPU accel via the NVIDIA Vulkan driver without
            # the CUDA runtime. Compile-from-source is opt-in via env.
            logger.info('NVIDIA GPU detected but no CUDA 12+ driver; using the Vulkan build')
            return 'vulkan'
        return 'cpu'

    return 'cpu'


def _variant_marker_path() -> Path:
    return get_runtime_bin_dir() / VARIANT_MARKER


def _read_variant() -> str | None:
    marker = marker_with_legacy_fallback(get_runtime_bin_dir(), VARIANT_MARKER, LEGACY_VARIANT_MARKER)
    if not marker.is_file():
        return None
    text = marker.read_text(encoding='utf-8').strip()
    return text or None


def _write_variant(variant: str) -> None:
    _variant_marker_path().write_text(variant + '\n', encoding='utf-8')


def _channel_marker_path() -> Path:
    return get_runtime_bin_dir() / CHANNEL_MARKER


def _read_channel() -> str | None:
    marker = _channel_marker_path()
    if not marker.is_file():
        return None
    text = marker.read_text(encoding='utf-8').strip().lower()
    return text if text in _VALID_CHANNELS else None


def _write_channel(channel: str) -> None:
    bin_dir = get_runtime_bin_dir()
    bin_dir.mkdir(parents=True, exist_ok=True)
    _channel_marker_path().write_text(channel + '\n', encoding='utf-8')


def _clear_markers(bin_dir: Path) -> None:
    """Drop the ready, variant, and channel markers, current and pre-rename names alike."""

    clear_ready_marker(bin_dir)
    _variant_marker_path().unlink(missing_ok=True)
    _variant_marker_path().with_name(LEGACY_VARIANT_MARKER).unlink(missing_ok=True)
    _channel_marker_path().unlink(missing_ok=True)


def components() -> list[str]:
    """What the install drops into ``runtime/bin`` (reflects the installed variant when known)."""

    variant = _read_variant()
    channel = _read_channel()
    out = ['llama-server', 'ggml / llama shared libs']
    if variant in _CUDA_VARIANTS:
        out.append('CUDA runtime libs')
    if variant:
        out.append(f'variant: {variant}')
    if channel == 'nightly':
        out.append('channel: nightly')
    return out


def _find_binary_in_tree(root: Path) -> Path | None:
    names = ('llama-server.exe', 'llama-server')
    for name in names:
        direct = root / name
        if direct.is_file():
            return direct
    for name in names:
        matches = list(root.rglob(name))
        if matches:
            return matches[0]
    return None


def _version_label(tag: str, variant: str, channel: str | None = None) -> str:
    parts: list[str] = []
    if variant != 'cpu':
        # Marker stores the variant KEY; map CUDA keys to the precise label for display.
        table = _cuda_assets() or {}
        parts.append(table[variant][2] if variant in table else variant)
    if channel == 'nightly':
        parts.append('nightly')
    if not parts:
        return tag
    return f'{tag} ({", ".join(parts)})'


def _build_number(tag: str | None) -> int | None:
    """``b12774`` -> ``12774``; ``None`` for anything that is not a ggml-org build tag."""
    text = (tag or '').strip()
    if len(text) > 1 and text[0] == 'b' and text[1:].isdigit():
        return int(text[1:])
    return None


def _newer_pinned_tag(installed_tag: str | None) -> str | None:
    """The pinned tag when the installed build is older than it, else ``None``.

    An install made before a pin bump keeps running, but models that need the newer
    llama.cpp fail to load with an error that does not name the build as the cause.
    A build newer than the pin (``CLARA_LLAMA_SERVER_VERSION`` set lower) is not flagged.
    """
    pinned = _pinned_tag()
    installed_n, pinned_n = _build_number(installed_tag), _build_number(pinned)
    if installed_n is None or pinned_n is None or installed_n >= pinned_n:
        return None
    return pinned


def _runtime_libs_present(bin_path: Path) -> bool:
    """Return True when the installed binary can resolve its co-located shared libs.

    Recent llama.cpp builds ship a thin ``llama-server`` that ``dlopen``s
    ``libllama-server-impl`` from the same directory (``$ORIGIN``). A binary
    without those libs is not runnable — treat it as not installed so
    ``install()`` will repair instead of no-op.
    """
    if not bin_path.is_file():
        return False
    if sys.platform.startswith('win'):
        # Windows resolves same-dir DLLs via the standard DLL search order.
        return True
    bin_dir = bin_path.parent
    for name in ('libllama-server-impl.so', 'libllama-server-impl.dylib'):
        if (bin_dir / name).is_file():
            return True
    # Older fat binaries may embed the server without a separate impl lib.
    try:
        return bin_path.stat().st_size > 1_000_000
    except OSError:
        return False


def status() -> dict:
    bin_path = llama_server_binary()
    marker_dir = get_runtime_bin_dir()
    version = read_ready_marker(marker_dir)
    variant = _read_variant()
    channel = _read_channel()
    # Binary + co-located libs (when required) are enough for Electron spawn;
    # marker supplies version when present.
    if _runtime_libs_present(bin_path):
        label = _version_label(version or 'installed', variant or 'cpu', channel)
        return {
            'id': DEP_ID,
            'label': 'llama-server',
            'description': 'llama.cpp server binary for managed local models.',
            'version': label,
            'state': 'installed',
            'path': str(bin_path),
            'sizeHint': SIZE_HINT,
            'canDelete': True,
            'error': None,
            'updateAvailable': _newer_pinned_tag(version),
            'channel': channel or 'stable',
        }
    return {
        'id': DEP_ID,
        'label': 'llama-server',
        'description': 'llama.cpp server binary for managed local models.',
        'version': None,
        'state': 'missing',
        'path': None,
        'sizeHint': SIZE_HINT,
        'canDelete': True,
        'error': None,
        'channel': None,
    }


def _install_prebuilt_cpu(tag: str, *, force: bool) -> None:
    asset = _cpu_asset_name(tag)
    url = f'https://github.com/ggml-org/llama.cpp/releases/download/{tag}/{asset}'
    _install_prebuilt(tag, 'cpu', asset=asset, url=url, force=force, extra_assets=())


def _install_prebuilt_vulkan(tag: str, *, force: bool) -> None:
    asset = _vulkan_asset_name(tag)
    if not asset:
        raise RuntimeError('No Vulkan prebuilt asset is available for this platform')
    url = f'https://github.com/ggml-org/llama.cpp/releases/download/{tag}/{asset}'
    _install_prebuilt(tag, 'vulkan', asset=asset, url=url, force=force, extra_assets=())


def _install_prebuilt_cuda(tag: str, variant_key: str, *, force: bool) -> None:
    table = _cuda_assets()
    if not table or variant_key not in table:
        raise RuntimeError(
            f'No prebuilt {variant_key} llama-server is available for this platform '
            '(Windows x64 and Linux x64 only)'
        )
    asset_tmpl, cudart_tmpl, _label = table[variant_key]
    asset = asset_tmpl.format(tag=tag)
    cudart_asset = cudart_tmpl.format(tag=tag)
    base = f'https://github.com/ggml-org/llama.cpp/releases/download/{tag}'
    # Store the variant KEY in the marker so install() idempotency matches ``chosen``.
    _install_prebuilt(
        tag,
        variant_key,
        asset=asset,
        url=f'{base}/{asset}',
        force=force,
        extra_assets=((cudart_asset, f'{base}/{cudart_asset}'),),
    )


def _install_prebuilt(
    tag: str,
    variant: str,
    *,
    asset: str,
    url: str,
    force: bool,
    extra_assets: tuple[tuple[str, str], ...],
) -> None:
    bin_dir = get_runtime_bin_dir()
    bin_path = llama_server_binary()
    downloads = get_runtime_downloads_dir()
    archive = downloads / asset
    extract_dir = downloads / f'llama-extract-{tag}-{variant}'
    lock = downloads / f'.llama-{tag}-{variant}.lock'

    def _ready() -> bool:
        return (
            _runtime_libs_present(bin_path)
            and read_ready_marker(bin_dir) == tag
            and _read_variant() == variant
        )

    with with_download_lock(lock, ready_check=_ready) as lock_ctx:
        if not lock_ctx.held and _ready():
            return

        PROGRESS.emit(DEP_ID, 'downloading', message=f'Downloading {asset}…')

        def _prog(done: int, total: int | None) -> None:
            PROGRESS.emit(
                DEP_ID,
                'downloading',
                bytes_done=done,
                bytes_total=total,
                message=f'Downloading {asset}…',
            )

        download_file(url, archive, on_progress=_prog, timeout=300)

        # Download and extract runtime bundles (cudart/cuBLAS) into staging dirs before
        # touching bin_dir so a failed/cancelled download preserves the existing install.
        staged_extra_dirs: list[Path] = []
        try:
            for extra_name, extra_url in extra_assets:
                extra_archive = downloads / extra_name
                PROGRESS.emit(DEP_ID, 'downloading', message=f'Downloading {extra_name}…')

                def _extra_prog(done: int, total: int | None, _name=extra_name) -> None:
                    PROGRESS.emit(
                        DEP_ID,
                        'downloading',
                        bytes_done=done,
                        bytes_total=total,
                        message=f'Downloading {_name}…',
                    )

                download_file(extra_url, extra_archive, on_progress=_extra_prog, timeout=600)
                PROGRESS.emit(DEP_ID, 'extracting', message=f'Extracting {extra_name}…')
                extra_extract = downloads / f'llama-extract-{tag}-{variant}-cudart'
                extract_archive(extra_archive, extra_extract)
                staged_extra_dirs.append(extra_extract)

            PROGRESS.emit(DEP_ID, 'extracting', message='Extracting archive…')
            extract_archive(archive, extract_dir)
            found = _find_binary_in_tree(extract_dir)
            if not found:
                logger.error('llama-server binary missing from archive %s', asset)
                raise RuntimeError(f'llama-server binary not found in {asset}')
            bin_dir.mkdir(parents=True, exist_ok=True)
            _clear_markers(bin_dir)
            for extra_extract in staged_extra_dirs:
                # The Windows zip holds the DLLs at its root; the Linux tarball nests
                # them under ``cudart-llama-<tag>-bin-ubuntu-cuda-…/``.
                _copy_libs_in_tree(extra_extract, bin_dir)
            if bin_path.exists():
                bin_path.unlink()
            shutil.copy2(found, bin_path)
            chmod_executable(bin_path)
            # Co-locate any shared libraries shipped alongside the binary (DLLs on
            # Windows, libllama-server-impl.so / libggml*.so on Linux, dylibs on macOS).
            _copy_cocolocated_libs(found.parent, bin_dir)
            write_ready_marker(bin_dir, tag)
            _write_variant(variant)
        finally:
            for extra_extract in staged_extra_dirs:
                shutil.rmtree(extra_extract, ignore_errors=True)
            shutil.rmtree(extract_dir, ignore_errors=True)


def _copy_cocolocated_libs(src_dir: Path, dest_dir: Path) -> None:
    """Copy shared libraries shipped alongside the binary into ``dest_dir``.

    ggml-org archives nest the binary under a subdirectory and place its shared
    libraries next to it: ``*.dll`` on Windows, ``*.so*`` on Linux
    (``libllama-server-impl.so``, ``libggml*.so``, versioned ``*.so.1.2.3``),
    and ``*.dylib*`` on macOS. The binary's RUNPATH is ``$ORIGIN``, so these
    must sit in the same directory as ``llama-server`` to load at runtime.
    """
    dest_dir.mkdir(parents=True, exist_ok=True)
    seen: set[str] = set()
    for candidate in (src_dir, src_dir.parent):
        if not candidate.is_dir():
            continue
        for pattern in ('*.dll', '*.so*', '*.dylib*'):
            for lib in candidate.glob(pattern):
                if lib.name in seen:
                    continue
                seen.add(lib.name)
                shutil.copy2(lib, dest_dir / lib.name)
                logger.info('co-located lib %s', lib.name)


def _copy_libs_in_tree(root: Path, dest_dir: Path) -> None:
    """Copy every shared library anywhere under ``root`` into ``dest_dir`` (flattened).

    For runtime-only bundles (the cudart archives), which hold nothing but libs.
    """
    dest_dir.mkdir(parents=True, exist_ok=True)
    copied = 0
    for pattern in ('*.dll', '*.so*', '*.dylib*'):
        for lib in root.rglob(pattern):
            if lib.is_file():
                shutil.copy2(lib, dest_dir / lib.name)
                logger.info('co-located lib %s', lib.name)
                copied += 1
    if not copied:
        raise RuntimeError(f'No shared libraries found in {root.name}')


def _ensure_origin_runpath(bin_dir: Path) -> None:
    """Rewrite ELF RUNPATH to ``$ORIGIN`` when ``patchelf`` is available.

    CMake source builds often bake an absolute build-dir RUNPATH. After we
    co-locate libs next to ``llama-server`` and delete the build tree, that
    absolute path is dead. Prebuilt ggml-org assets already use ``$ORIGIN``.
    """
    if not sys.platform.startswith('linux'):
        return
    patchelf = shutil.which('patchelf')
    if not patchelf:
        logger.info('patchelf not found; relying on CMAKE_BUILD_RPATH_USE_ORIGIN / LD_LIBRARY_PATH')
        return
    targets = [p for p in bin_dir.iterdir() if p.is_file() and (p.name == 'llama-server' or '.so' in p.name)]
    for target in targets:
        try:
            subprocess.run(
                [patchelf, '--set-rpath', '$ORIGIN', str(target)],
                check=True,
                capture_output=True,
                text=True,
            )
            logger.info('set RUNPATH=$ORIGIN on %s', target.name)
        except (OSError, subprocess.CalledProcessError) as exc:
            logger.warning('patchelf failed for %s: %s', target.name, exc)


def _install_compiled_cuda(tag: str, *, force: bool) -> None:
    """Download the llama.cpp source for ``tag`` and build ``llama-server`` with CUDA."""
    bin_dir = get_runtime_bin_dir()
    bin_path = llama_server_binary()
    downloads = get_runtime_downloads_dir()
    src_archive = downloads / f'llama-src-{tag}.tar.gz'
    src_url = f'https://github.com/ggml-org/llama.cpp/archive/refs/tags/{tag}.tar.gz'
    src_root = downloads / f'llama-src-{tag}'
    build_dir = src_root / 'build'
    lock = downloads / f'.llama-{tag}-cuda-compiled.lock'

    def _ready() -> bool:
        return (
            _runtime_libs_present(bin_path)
            and read_ready_marker(bin_dir) == tag
            and _read_variant() == 'cuda-compiled'
        )

    # Compile can take up to COMPILE_TIMEOUT_S; wait at least that long for a live holder.
    with with_download_lock(lock, ready_check=_ready, wait_s=float(COMPILE_TIMEOUT_S + 120)) as lock_ctx:
        if not lock_ctx.held and _ready():
            return

        PROGRESS.emit(DEP_ID, 'downloading', message=f'Downloading llama.cpp source {tag}…')

        def _prog(done: int, total: int | None) -> None:
            PROGRESS.emit(
                DEP_ID,
                'downloading',
                bytes_done=done,
                bytes_total=total,
                message=f'Downloading llama.cpp source {tag}…',
            )

        download_file(src_url, src_archive, on_progress=_prog, timeout=300)
        PROGRESS.emit(DEP_ID, 'extracting', message='Extracting source…')
        extract_archive(src_archive, src_root)

        # The tarball extracts to a single top-level dir like ``llama.cpp-b10867``.
        nested = list(src_root.iterdir())
        actual_root = nested[0] if len(nested) == 1 and nested[0].is_dir() else src_root

        toolchain = gpu_detect.detect_build_toolchain()
        cmake = toolchain.cmake_path or 'cmake'
        env = os.environ.copy()
        if toolchain.cuda_home:
            env.setdefault('CUDA_HOME', toolchain.cuda_home)
            env.setdefault('CUDA_PATH', toolchain.cuda_home)
        # cmake's enable_language(CUDA) locates the compiler via CUDACXX, not CUDA_HOME.
        # Point it at nvcc explicitly (it is often not on PATH on Linux).
        if toolchain.nvcc_path:
            env.setdefault('CUDACXX', toolchain.nvcc_path)

        PROGRESS.emit(DEP_ID, 'installing', message='Configuring CMake (GGML_CUDA=ON)…')
        # Bake $ORIGIN into RUNPATH so the thin llama-server wrapper finds
        # libllama-server-impl.so next to itself after we delete the build tree.
        # CMAKE_BUILD_RPATH_USE_ORIGIN rewrites absolute build paths to $ORIGIN;
        # BUILD_WITH_INSTALL_RPATH keeps that on the linked binary (no install step).
        configure_cmd = [
            cmake, '-S', str(actual_root), '-B', str(build_dir),
            '-DGGML_CUDA=ON', '-DCMAKE_BUILD_TYPE=Release',
            '-DLLAMA_CURL=OFF', '-DLLAMA_BUILD_TESTS=OFF',
            '-DLLAMA_BUILD_EXAMPLES=OFF', '-DLLAMA_BUILD_SERVER=ON',
            '-DCMAKE_BUILD_RPATH_USE_ORIGIN=ON',
            '-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON',
            '-DCMAKE_INSTALL_RPATH=$ORIGIN',
        ]
        _run_compile_step(configure_cmd, phase='CMake configure', timeout=600, env=env)

        PROGRESS.emit(DEP_ID, 'installing', message='Compiling llama-server with CUDA (this can take 10–30 min)…')
        build_cmd = [cmake, '--build', str(build_dir), '--config', 'Release', '--target', 'llama-server', '-j']
        _run_compile_step(build_cmd, phase='CMake build', timeout=COMPILE_TIMEOUT_S, env=env)

        found = _find_binary_in_tree(build_dir)
        if not found:
            logger.error('compiled llama-server binary not found under %s', build_dir)
            raise RuntimeError('Compiled llama-server binary not found in build output')
        bin_dir.mkdir(parents=True, exist_ok=True)
        _clear_markers(bin_dir)
        if bin_path.exists():
            bin_path.unlink()
        shutil.copy2(found, bin_path)
        chmod_executable(bin_path)
        # Must co-locate shared libs before deleting the build tree — the binary's
        # RUNPATH otherwise points at a removed directory (exit 127 at launch).
        _copy_cocolocated_libs(found.parent, bin_dir)
        _ensure_origin_runpath(bin_dir)
        if not _runtime_libs_present(bin_path):
            raise RuntimeError(
                'Compiled llama-server is missing co-located shared libraries '
                '(e.g. libllama-server-impl.so) in the runtime bin directory'
            )
        write_ready_marker(bin_dir, tag)
        _write_variant('cuda-compiled')
        shutil.rmtree(src_root, ignore_errors=True)


def _run_compile_step(cmd: list[str], *, phase: str, timeout: int, env: dict[str, str] | None = None) -> None:
    """Run a build step, streaming stdout/stderr lines to the progress bus.

    Each output line is emitted as an ``installing`` progress event with the line
    as the message, so the Dependencies window terminal shows live cmake output.
    """
    # run_streaming also stops the compiler tree when the install is cancelled.
    run_streaming(
        cmd,
        dep_id=DEP_ID,
        label=phase,
        phase='installing',
        timeout=timeout,
        env=env,
        echo_command=False,
    )


def install(*, force: bool = False, variant: str | None = None, channel: str | None = None) -> dict:
    resolved_channel = _resolve_channel(channel)
    # UI default is the string ``auto``; treat it like ``None`` (auto-detect).
    if variant is None or variant == 'auto':
        chosen = select_variant()
    elif variant not in _VALID_VARIANTS:
        raise RuntimeError(
            f'Unsupported llama-server variant {variant!r}; expected one of {_VALID_VARIANTS}'
        )
    else:
        chosen = variant

    # Validate host/variant support before hitting GitHub for nightly tag resolution.
    if chosen in _CUDA_VARIANTS:
        table = _cuda_assets()
        if not table or chosen not in table:
            raise RuntimeError(
                f'No prebuilt {chosen} llama-server is available for this platform '
                '(Windows x64 and Linux x64 only)'
            )
    elif chosen == 'vulkan' and not _vulkan_asset_name(DEFAULT_TAG):
        raise RuntimeError('No Vulkan prebuilt asset is available for this platform')

    bin_dir = get_runtime_bin_dir()
    bin_path = llama_server_binary()
    if chosen == 'cuda-compiled' and (
        force
        or not (
            _runtime_libs_present(bin_path)
            and _read_variant() == 'cuda-compiled'
            and (_read_channel() or 'stable') == resolved_channel
        )
    ):
        toolchain = gpu_detect.detect_build_toolchain()
        if not toolchain.available:
            missing = ', '.join(toolchain.missing) or 'unknown toolchain components'
            raise RuntimeError(
                'compile variant requires the CUDA build toolchain. '
                f'Missing: {missing}. Install cmake, gcc, and the NVIDIA CUDA toolkit, '
                'or choose a different variant (auto/vulkan/cpu).'
            )

    if resolved_channel == 'nightly' and _explicit_version_override() is None:
        tag = _fetch_latest_nightly_tag(chosen)
    else:
        tag = _pinned_tag()
    logger.info(
        'install llama-server tag=%s variant=%s channel=%s force=%s',
        tag,
        chosen,
        resolved_channel,
        force,
    )

    if (
        not force
        and _runtime_libs_present(bin_path)
        and read_ready_marker(bin_dir) == tag
        and _read_variant() == chosen
        and (_read_channel() or 'stable') == resolved_channel
    ):
        logger.info(
            'llama-server already installed path=%s variant=%s channel=%s',
            bin_path,
            chosen,
            resolved_channel,
        )
        PROGRESS.emit(DEP_ID, 'done', message='Already installed')
        return status()

    if chosen == 'cuda-compiled':
        toolchain = gpu_detect.detect_build_toolchain()
        if not toolchain.available:
            missing = ', '.join(toolchain.missing) or 'unknown toolchain components'
            raise RuntimeError(
                'compile variant requires the CUDA build toolchain. '
                f'Missing: {missing}. Install cmake, gcc, and the NVIDIA CUDA toolkit, '
                'or choose a different variant (auto/vulkan/cpu).'
            )
        _install_compiled_cuda(tag, force=force)
    elif chosen in _CUDA_VARIANTS:
        _install_prebuilt_cuda(tag, chosen, force=force)
    elif chosen == 'vulkan':
        _install_prebuilt_vulkan(tag, force=force)
    else:
        _install_prebuilt_cpu(tag, force=force)

    _write_channel(resolved_channel)
    logger.info('llama-server ready path=%s variant=%s channel=%s', bin_path, chosen, resolved_channel)
    suffix = f'{chosen}, nightly' if resolved_channel == 'nightly' else chosen
    PROGRESS.emit(DEP_ID, 'done', message=f'llama-server ready ({suffix})')
    return status()


def delete() -> dict:
    bin_dir = get_runtime_bin_dir()
    bin_path = llama_server_binary()
    logger.info('delete llama-server path=%s', bin_path)
    if bin_path.exists():
        bin_path.unlink(missing_ok=True)
    _clear_markers(bin_dir)
    # Remove co-located shared libraries (DLLs on Windows, .so on Linux, dylibs on macOS).
    for pattern in ('*.dll', '*.so*', '*.dylib*'):
        for lib in bin_dir.glob(pattern):
            try:
                lib.unlink()
            except OSError:
                pass
    PROGRESS.emit(DEP_ID, 'done', message='llama-server removed')
    return status()


def cleanup_partial() -> None:
    """Remove what a cancelled install leaves in ``runtime/downloads``.

    Covers release archives (``llama-<tag>-bin-…``, ``cudart-llama-[<tag>-]bin-…``), their
    ``.partial`` downloads, extraction scratch dirs, and the compile-from-source tree.
    The installed binary itself is handled by :func:`delete` when it is no longer valid.
    """
    downloads = get_runtime_downloads_dir()
    if not downloads.is_dir():
        return
    for entry in downloads.iterdir():
        name = entry.name
        if not (name.startswith('llama-') or name.startswith('cudart-llama-')):
            continue
        logger.info('removing cancelled llama-server download artifact %s', entry)
        if entry.is_dir():
            shutil.rmtree(entry, ignore_errors=True)
        else:
            entry.unlink(missing_ok=True)
