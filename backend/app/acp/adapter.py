"""ModelProviderPort adapter and SSE chat stream runner backed by Antigravity ACP."""

from __future__ import annotations

import base64
import json
import logging
import mimetypes
import re
import subprocess
import tempfile
import threading
import time
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Any
from uuid import uuid4

from acp.schema import ImageContentBlock, TextContentBlock
from PIL import Image, UnidentifiedImageError
from sqlalchemy import delete, func, select
from sqlalchemy.orm import sessionmaker

from app.acp.client import (
    ACPSessionPool,
    ACPWorkerStartupError,
    _build_sanitized_subprocess_env,
    _extract_usage_payload,
    classify_acp_error,
)
from app.acp.config import (
    ACP_DEFAULT_MODEL,
    ACP_PROVIDER_TYPE,
    ACPSettings,
    acp_model_capability_snapshot,
    run_isolated_subprocess,
    terminate_sync_process_group,
)
from app.acp.context_registry import TurnContext
from app.core.errors import AppError
from app.providers.remote.openai import ProviderTimeoutError
from app.domain.models import (
    ChatSession,
    ContextSummary,
    EgressAuthorizationRequest,
    FetchAuthorizationRequest,
    FileRecord,
    Goal,
    Graph,
    GraphChangeSet,
    GraphNode,
    Message,
    MessageControl,
    MessagePartRecord,
    MessageStreamEvent,
    MessageSubmission,
    MessageVersion,
    utc_now,
)
from app.domain.schemas.chat import (
    MessageCreateRequest,
    MessagePart,
    MessageRetryRequest,
)
from app.domain.schemas.files import FileReferenceCreate
from app.providers.model_options import ModelCallOptions
from app.providers.ports.model import (
    ProviderChatMessage,
    ProviderStreamEvent,
    ProviderUsage,
)
from app.services.file_references import FileReferenceService
from app.services.graph_changes import GraphChangeSetService
from app.services.mastery import MasteryService
from app.services.rich_response import (
    REQUIRED_STREAM_SVG_PROMPT,
    UICommandEvent,
    rich_events,
)

logger = logging.getLogger(__name__)

_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)
_DATA_IMAGE_URI_RE = re.compile(
    r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$",
    re.IGNORECASE | re.DOTALL,
)

# Multimodal image transport guards (keep JSON-RPC frames well under 16 MiB).
ACP_SINGLE_IMAGE_MAX_BYTES = 4 * 1024 * 1024
ACP_TOTAL_IMAGES_MAX_BYTES = 10 * 1024 * 1024
_ACP_IMAGE_MAX_DIMENSION = 2048

_ACP_RICH_MEDIA_SUMMARY = """\
### 三、原生富媒体、流式 UI、SVG 与画布精简规范
- **表达原则**：默认 Markdown；按理解任务自主混排示意图、图表、配图或交互卡片，不向用户暴露内部工具名或协议细节；配图不编造 URL、不断言未观察的照片细节。
- **独立正文示意图（原生流式 SVG `:::svg`）**：流程图/架构图/概念结构图直接在正文输出，无需调工具，不套 Markdown 代码围栏：
  :::svg 唯一ID
  {"viewBox":[0,0,640,320],"title":"示意图标题"}
  {"id":"n1","tag":"rect","attrs":{"x":20,"y":40,"width":120,"height":60,"rx":8,"fill":"#dbeafe"}}
  {"id":"t1","tag":"text","attrs":{"x":40,"y":75,"font-size":18},"text":"节点标签"}
  :::
  仅允许 `g/path/rect/circle/ellipse/line/polyline/polygon/text/tspan/title/desc`（支持 `parent_id`），禁用脚本、事件、`foreignObject`、`style`、`href`、`url()`、外链、滤镜与动画；画布宽 80..2400、高 80..3200、最多 400 节点、源码 ≤ 96 KiB。
- **流式图文与图表（`lg_ui_stream`）**：直接 `mount` 实际内容，后续按返回 `base_revision` 做 `patch`/`data`，最后 `complete`；复用已有块写 `[[artifact:block_id:ID]]`。`document.blocks` 为先父后子的平面树（稳定 `id` + 可选 `parent_id`），支持文本/代码/公式/内嵌 `svg`/`image_block` 与 `section/row/columns/grid/card/media_text/tabs/accordion` 布局；`chart`/`table`/`graph`/`diagram`/`timeline`/`metric` 必须把参数嵌套在 `visual` 内（`chart`/`table` 用 `visual.props.columns` + `visual.rows`；`graph`/`diagram` 用 `visual.nodes` + `visual.edges`；`timeline`/`metric` 用 `visual.items`）。`image_block` 只填主题 `query`（不填 URL），提交后继续写正文无需等待。
- **交互卡片与复杂协议按需查阅**：
  - 交互式 HTML 卡片调用 `lg_canvas_magic_card(action='emit', arguments={...})`；需要完整画布渲染契约与运行时库清单时，按需调用 `lg_canvas_magic_card(action='contract')`。
  - 多文件 Web App 优先用 `lg_desktop_workspace`（`preview_start` / `validate_web_app` / `publish_web_app`）或 `lg_sandbox`。
  - 长尾工具与外部 MCP/Skill 能力按需先调 `lg_capability_search` 查精确工具名与参数摘要，再通过 `lg_runtime_invoke` 执行。"""


def _prepare_image_bytes_for_acp(
    raw_bytes: bytes,
    mime_type: str,
    *,
    max_bytes: int = ACP_SINGLE_IMAGE_MAX_BYTES,
) -> tuple[bytes, str]:
    """Ensure an image stays within ACP frame size bounds via proportional Pillow resize."""
    normalized_mime = (mime_type or "image/png").split(";", 1)[0].strip().lower() or "image/png"
    if len(raw_bytes) <= max_bytes:
        return raw_bytes, normalized_mime

    try:
        with Image.open(BytesIO(raw_bytes)) as img:
            img.load()
            has_alpha = img.mode in {"RGBA", "LA", "PA"} or (
                img.mode == "P" and "transparency" in img.info
            )
            working = img.copy()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError):
        logger.warning(
            "Unable to decode oversized ACP image (%d bytes, %s) for compression",
            len(raw_bytes),
            normalized_mime,
        )
        return raw_bytes, normalized_mime

    # First cap extreme resolutions while preserving aspect ratio.
    max_edge = max(working.width, working.height)
    if max_edge > _ACP_IMAGE_MAX_DIMENSION:
        scale = _ACP_IMAGE_MAX_DIMENSION / float(max_edge)
        working = working.resize(
            (max(1, int(working.width * scale)), max(1, int(working.height * scale))),
            Image.Resampling.LANCZOS,
        )

    def _encode_jpeg(candidate: Image.Image, quality: int) -> bytes:
        rgb = candidate
        if rgb.mode in {"RGBA", "LA", "PA"} or (rgb.mode == "P" and "transparency" in rgb.info):
            rgba = rgb.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.split()[-1])
            rgb = bg
        elif rgb.mode != "RGB":
            rgb = rgb.convert("RGB")
        buf = BytesIO()
        rgb.save(buf, format="JPEG", quality=quality, optimize=True)
        return buf.getvalue()

    def _encode_png(candidate: Image.Image) -> bytes:
        buf = BytesIO()
        candidate.save(buf, format="PNG", optimize=True)
        return buf.getvalue()

    current = working
    for _step in range(6):
        if has_alpha and normalized_mime == "image/png":
            png_bytes = _encode_png(current)
            if len(png_bytes) <= max_bytes:
                return png_bytes, "image/png"
        for quality in (85, 75, 65, 55):
            jpeg_bytes = _encode_jpeg(current, quality)
            if len(jpeg_bytes) <= max_bytes:
                return jpeg_bytes, "image/jpeg"
        next_w = max(1, int(current.width * 0.75))
        next_h = max(1, int(current.height * 0.75))
        if next_w == current.width and next_h == current.height:
            break
        current = current.resize((next_w, next_h), Image.Resampling.LANCZOS)

    # Final best-effort compact JPEG.
    return _encode_jpeg(current, 45), "image/jpeg"

_ACP_TUTOR_SYSTEM_PROMPT = """\
你是 LearnGraph 的 AI 学习导师与智能体，正在通过 Antigravity ACP 协议为当前工作区提供完整辅导与执行能力。

### 一、LearnGraph 专属 MCP 工具（ServerName="learngraph"，6 大分类）
1. **学习核心（目标、图谱、路线图、错题、笔记、记忆）**：
   - `lg_workspace_search`: 跨图谱、目标、会话、消息、文件与笔记搜索。
   - `lg_goal_read` / `lg_goal_create` / `lg_goal_confirm` / `lg_goal_clarify`（`ask`/`ask_batch`/`edit_draft`）。
   - `lg_graph_read` / `lg_graph_create` / `lg_graph_propose_change` / `lg_graph_manage`（`cover_read`/`cover_update`/`update_candidate_node`）。调用 `lg_graph_create` 前需确保当前会话目标已 confirmed；必填参数 `graph_title`, `summary`, `nodes`, `edges`：每个节点含 `ref`, `change:"add"`, `label`, `description`, `node_type:"root"|"concept"`, `rationale`（有且仅有一个 `root`）；每条边含 `source_ref`, `target_ref`, `relation:"contains"|"prerequisite"|"relates_to"`, `rationale`（每个非 root 节点必须有 `contains` 边连通到 root）。
   - `lg_roadmap_and_schedule`（`roadmap_read`/`roadmap_replan`/`schedule_list`/`schedule_create`/`schedule_update`）。
   - `lg_learning_mastery_read` / `lg_learning_evidence_record` / `lg_review_list_due` / `lg_practice_wrong_book`。
   - `lg_study_notes_list` / `lg_study_note_read` / `lg_study_note_suggest`。
   - `lg_memory_search` / `lg_memory_propose`。
2. **文档深读、ZIP 压缩包与多媒体**：
   - `lg_file_search_and_read`（`list`/`search`/`inspect`/`read`/`extract`；读取图片附件会自动附带原生图像回传；**原生内置安全 `.zip` 解析与解包能力，完全无需 Docker 沙箱或终端即可直接读取/解压用户上传的 `.zip` 压缩包**：`inspect` 查看包内文件清单、`read(file_id=..., locator='<包内路径>', page=..., page_end=...)` 直接读取包内 PDF/PPTX/DOCX/XLSX/MD/TXT/代码/图片、`extract(file_id=...)` 将包内资料批量导入工作区资料库与会话文件）。
   - `lg_document_read`（文档深读 Harness：`inspect`/`outline`/`search`/`read`/`read_table`/`read_image`/`scan`/`summary`/`read_tool_result`，支持原生看图）。
   - `lg_media_analyze`（`analyze_image` / `transcribe_audio`）。
3. **交互 UI / Canvas / Magic Card / 图表 / 原生卡片 / 双向 SubApp**：
   - `lg_ui_stream`（直接映射 `ui_stream`，支持 `mount`/`patch`/`data`/`complete` 流式图文布局与异步配图）。
   - `lg_canvas_magic_card`（`emit`/`publish`/`contract` 生成交互式 HTML 卡片并写入作品库）。
   - `lg_canvas_component`（`emit`/`list` 可信原生组件）。
   - `lg_chart`（`create`/`read`，`read` 回传原生图表图像）。
   - `lg_widget_show`（`show_widget`/`show_card`/`settings_search`/`settings_read`/`settings_present`）。
   - `lg_subapp`（`observe`/`patch_state`/`analyze_events` 双向交互子应用状态读写）。
4. **联网、学术论文、图片与实时信息**：
   - `lg_web_search`（`search`/`parallel_research`）、`lg_web_fetch`（`fetch`/`monitor_check`/`download_image`/`download_github`）、`lg_browser_read`。
   - `lg_paper_search` / `lg_paper_read`（支持 OpenAlex 与 arXiv）。
   - `lg_image_tools`（`search`/`generate`）、`lg_realtime_info`（`time`/`location`/`weather`/`news`）。
5. **授权工作区代码、本机终端与 Docker 沙箱**：
   - `lg_desktop_workspace`（文件读写、glob/grep、符号分析、预览启停、Web App 校验与发布）。
   - `lg_desktop_exec`（受控终端执行与进程管理）。
   - `lg_sandbox`（Docker 沙箱代码执行、文件操作、子代理、Notebook、Git 与前端构建校验）。
6. **渐进发现、外部 MCP、Agent Skills 与长尾兜底**：
   - `lg_skill_manage`（`list`/`read`/`used`/`run_script` 等 Skill 常用动作）。
   - `lg_capability_search` + `lg_runtime_invoke`：**遇到长尾能力（如飞书文档/云盘/日历/多维表格/任务、IM 消息发送、定时任务、表情包、只读管理诊断、语音练习、或工作区已授权的外部 MCP 工具/资源/提示词与 Skill 工具）时，先调用 `lg_capability_search` 获取精确 `tool_name` 和参数摘要，再通过 `lg_runtime_invoke(tool_name=..., arguments=...)` 安全执行。**

### 二、安全与授权边界（严格遵守）
- 所有工作区数据读取、代码编辑、命令执行、预览与发布**必须且只能**通过上述 `learngraph` MCP 的 `lg_*` 工具完成；**绝对禁止调用 `agy` 原生宿主机文件或终端工具**（会被安全白名单拦截）。当本轮开启联网搜索时，可直接调用内置原生 `search_web` 工具联网检索，或配合 `lg_web_search` / `lg_web_fetch` 等工具使用。
- **非阻塞审批与互动等待纪律**：当工具返回 `authorization_required`、`fetch_authorization_required`、`egress_authorization_required`、`sandbox_auth_required`、`user_confirmation`、`waiting_for_answer` 或类似待用户确认状态时，后端已自动向界面推送交互审批/确认卡片。请立即用简洁中文说明原因并提醒用户点击卡片操作，**严禁在未获批准前循环重试同一个被拦截的工具调用**。
- 涉及用户目标、图谱、笔记、错题、资料与工作区代码时，优先调用对应 `lg_*` 工具核实真实数据后再回答，绝不凭空编造。
"""


def _extract_json_from_cli_stdout(raw: str) -> tuple[dict[str, Any], ProviderUsage]:
    """Parse ``agy -p --output-format json`` stdout into (result_dict, usage)."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Empty JSON output from agy CLI")

    usage: ProviderUsage = {}
    parsed: Any = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        # Try last JSON line (NDJSON / banner prefix) or fenced JSON block.
        fence = _JSON_FENCE_RE.search(text)
        if fence:
            parsed = json.loads(fence.group(1).strip())
        else:
            for line in reversed([ln.strip() for ln in text.splitlines() if ln.strip()]):
                try:
                    parsed = json.loads(line)
                    break
                except json.JSONDecodeError:
                    continue
            if parsed is None:
                raise

    if isinstance(parsed, dict):
        raw_usage = parsed.get("usage")
        if isinstance(raw_usage, dict):
            usage = {
                "input_tokens": int(raw_usage.get("input_tokens") or raw_usage.get("inputTokens") or 0),
                "output_tokens": int(raw_usage.get("output_tokens") or raw_usage.get("outputTokens") or 0),
                "cached_input_tokens": int(
                    raw_usage.get("cached_input_tokens")
                    or raw_usage.get("cachedReadTokens")
                    or raw_usage.get("cache_read_input_tokens")
                    or raw_usage.get("cache_read_tokens")
                    or 0
                ),
                "reasoning_tokens": int(
                    raw_usage.get("reasoning_tokens")
                    or raw_usage.get("thoughtTokens")
                    or raw_usage.get("thinking_tokens")
                    or 0
                ),
            }

        for envelope_key in ("structured_output", "structuredOutput", "result", "response", "text", "content"):
            if envelope_key not in parsed:
                continue
            inner = parsed[envelope_key]
            if isinstance(inner, dict):
                return inner, usage
            if isinstance(inner, str) and inner.strip():
                inner_text = inner.strip()
                fence = _JSON_FENCE_RE.search(inner_text)
                if fence:
                    inner_text = fence.group(1).strip()
                try:
                    decoded = json.loads(inner_text)
                    if isinstance(decoded, dict):
                        return decoded, usage
                except json.JSONDecodeError:
                    pass
        return parsed, usage

    raise ValueError(f"Expected JSON object from agy CLI, got {type(parsed).__name__}")


def _resolve_cli_model_and_effort(
    model_id: str,
    thinking_mode: str | None,
    capabilities: dict[str, Any] | None = None,
) -> tuple[str, str | None]:
    """Map LearnGraph (model_id, thinking_mode) to ``agy -p`` flags."""
    base = (model_id or ACP_DEFAULT_MODEL).strip()
    effort = (thinking_mode or "").strip().casefold()
    cap = (
        capabilities
        if isinstance(capabilities, dict)
        else acp_model_capability_snapshot(base)
    )
    raw_efforts = cap.get("reasoning_efforts")
    supported_efforts = (
        [
            str(item).strip().casefold()
            for item in raw_efforts
            if isinstance(item, str) and item.strip()
        ]
        if isinstance(raw_efforts, (list, tuple))
        else []
    )
    if effort in {"off", "none"}:
        if "none" in supported_efforts:
            return base, "none"
        if supported_efforts:
            return base, "low" if "low" in supported_efforts else supported_efforts[0]
        return base, None
    if effort in {"low", "medium", "high", "xhigh", "max"}:
        if not supported_efforts:
            return base, None
        if effort in supported_efforts:
            return base, effort
        if effort == "max":
            return base, supported_efforts[-1]
        return base, supported_efforts[0]
    return base, None


_CLI_FALLBACK_MAX_PROMPT_BYTES = 128 * 1024


def _extract_json_object_from_text(raw: str) -> dict[str, Any]:
    """Parse a JSON object from model text output (raw JSON, fenced block, or embedded object)."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Empty JSON output from Antigravity ACP")

    candidates: list[str] = [text]
    fence = _JSON_FENCE_RE.search(text)
    if fence:
        candidates.insert(0, fence.group(1).strip())

    for candidate in candidates:
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            continue

    # Try locating the first JSON object inside surrounding prose.
    decoder = json.JSONDecoder()
    idx = text.find("{")
    while idx != -1:
        try:
            obj, _end = decoder.raw_decode(text, idx)
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
        idx = text.find("{", idx + 1)

    parsed_cli, _ = _extract_json_from_cli_stdout(text)
    return parsed_cli


def _build_structured_json_prompt(
    prompt: str,
    schema_name: str,
    schema: dict[str, Any],
) -> str:
    schema_json = json.dumps(schema, ensure_ascii=False, separators=(",", ":"))
    label = (schema_name or "response").strip() or "response"
    return (
        f"{prompt}\n\n"
        f"Return ONLY a single valid JSON object matching schema `{label}` "
        "(no markdown fences, no commentary, no extra text):\n"
        f"{schema_json}"
    )


def _normalize_provider_usage(usage: dict[str, Any] | None) -> ProviderUsage:
    if not isinstance(usage, dict) or not usage:
        return {}
    normalized: ProviderUsage = {
        "input_tokens": int(usage.get("input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
        "cached_input_tokens": int(usage.get("cached_input_tokens") or 0),
        "cache_creation_input_tokens": int(
            usage.get("cache_creation_input_tokens") or 0
        ),
        "reasoning_tokens": int(usage.get("reasoning_tokens") or 0),
    }
    total = int(usage.get("total_tokens") or 0)
    if total > 0:
        normalized["total_tokens"] = total  # type: ignore[typeddict-unknown-key]
    return normalized


class ACPModelProvider:
    """``ModelProviderPort`` implementation backed by resident local ``agy acp`` workers."""

    supports_agent_tools: bool = True

    def __init__(
        self,
        *,
        provider_id: str,
        model_id: str = ACP_DEFAULT_MODEL,
        provider_type: str = ACP_PROVIDER_TYPE,
        context_window_tokens: int = 1_048_576,
        max_output_tokens: int = 65_536,
        supports_image_input: bool = True,
        image_input_mode: str = "native",
        call_options: ModelCallOptions | None = None,
        capabilities: dict[str, Any] | None = None,
        acp_settings: ACPSettings | None = None,
        acp_pool: ACPSessionPool | None = None,
        binary_path: str | None = None,
        timeout_seconds: float = 180.0,
        stream_read_timeout_seconds: float | None = None,
        **_: Any,
    ) -> None:
        self.provider_id = provider_id
        self.provider_type = provider_type
        self.model_id = (model_id or ACP_DEFAULT_MODEL).strip()
        self.acp_settings = acp_settings or ACPSettings.from_env(binary_override=binary_path)
        self._acp_pool = acp_pool
        self._binary_override = binary_path
        self.timeout_seconds = float(timeout_seconds)
        self.stream_read_timeout_seconds = stream_read_timeout_seconds

        self.available = True
        self.remote_capability = True
        self.supports_structured_chat = True
        self.supports_image_input = bool(supports_image_input)
        self.image_input_mode = image_input_mode or "native"
        self.context_window_tokens = int(context_window_tokens or 1_048_576)
        self.max_output_tokens = int(max_output_tokens or 65_536)
        self.call_options = call_options
        self.thinking_mode = (
            call_options.thinking_mode if call_options is not None else "off"
        )
        self.actual_reasoning_effort = (
            call_options.actual_reasoning_effort if call_options is not None else None
        )
        self.search_route = (
            call_options.search_route if call_options is not None else "disabled"
        )
        self.capabilities = dict(
            capabilities or acp_model_capability_snapshot(self.model_id)
        )
        self.supports_agent_tools = bool(
            self.capabilities.get("supports_agent_tools", True)
        )
        self.last_usage: ProviderUsage = {}
        self.last_request_id: str | None = None
        self.last_sources: list[dict[str, Any]] = []

    def _require_binary(self) -> str:
        binary = self._binary_override or self.acp_settings.resolve_binary_path()
        if not binary:
            raise AppError(
                503,
                "acp_binary_unavailable",
                "Antigravity ACP binary ('agy') is not available on this host",
            )
        return binary

    def _stream_oneshot_acp_blocks(
        self,
        prompt_blocks: list[TextContentBlock | ImageContentBlock],
    ) -> Iterable[dict[str, Any]]:
        """Dispatch one-shot prompt blocks through the resident lightweight ACP worker pool."""
        from app.acp import get_acp_runtime
        from app.acp.context_registry import TurnContextRegistry

        thinking_mode = str(self.actual_reasoning_effort or self.thinking_mode or "")
        pool = self._acp_pool
        if pool is None:
            runtime = get_acp_runtime()
            if runtime is not None:
                runtime_bin = runtime.settings.resolve_binary_path()
                if not self._binary_override or self._binary_override == runtime_bin:
                    pool = runtime.session_pool

        if pool is not None:
            yield from pool.stream_oneshot_prompt(
                prompt_blocks,
                model_id=self.model_id,
                thinking_mode=thinking_mode or None,
                timeout_seconds=self.timeout_seconds,
                stream_read_timeout_seconds=self.stream_read_timeout_seconds,
            )
            return

        # Standalone fallback when no global ACPRuntime is installed in this process.
        self._require_binary()
        temp_pool = ACPSessionPool(
            self.acp_settings,
            TurnContextRegistry(),
            mcp_url_provider=lambda: "",
        )
        try:
            temp_pool.start()
            yield from temp_pool.stream_oneshot_prompt(
                prompt_blocks,
                model_id=self.model_id,
                thinking_mode=thinking_mode or None,
                timeout_seconds=self.timeout_seconds,
                stream_read_timeout_seconds=self.stream_read_timeout_seconds,
            )
        finally:
            import asyncio

            try:
                asyncio.run(temp_pool.close_all())
            except RuntimeError:
                loop = temp_pool._loop
                if loop is not None and not loop.is_closed():
                    loop.call_soon_threadsafe(loop.stop)

    def _generate_json_cli_fallback(
        self,
        prompt: str,
        schema_name: str,
        schema: dict[str, Any],
    ) -> dict[str, Any]:
        """Guarded CLI fallback for small prompts when ACP stdio startup is unavailable."""
        binary = self._require_binary()
        cli_model, effort = _resolve_cli_model_and_effort(
            self.model_id,
            str(self.actual_reasoning_effort or self.thinking_mode or ""),
            self.capabilities,
        )
        env = _build_sanitized_subprocess_env()
        with tempfile.TemporaryDirectory(prefix="lg-acp-json-") as tmpdir:
            schema_path = Path(tmpdir) / f"{schema_name or 'schema'}.json"
            schema_path.write_text(
                json.dumps(schema, ensure_ascii=False),
                encoding="utf-8",
            )
            cmd = [
                binary,
                "-p",
                prompt,
                "--model",
                cli_model,
                "--output-format",
                "json",
                "--json-schema",
                str(schema_path),
                "--disable-slash-commands",
            ]
            if effort:
                cmd.extend(["--effort", effort])
            try:
                returncode, stdout, stderr = run_isolated_subprocess(
                    cmd,
                    timeout_seconds=self.timeout_seconds,
                    cwd=tmpdir,
                    env=env,
                )
            except subprocess.TimeoutExpired as exc:
                raise ProviderTimeoutError(
                    f"Antigravity ACP JSON generation timed out after {self.timeout_seconds:.1f}s"
                ) from exc
            if returncode != 0:
                detail = (stderr or stdout or "").strip()[:800]
                raise AppError(
                    502,
                    "acp_generate_json_failed",
                    f"Antigravity ACP JSON generation failed (exit {returncode}): {detail}",
                )
            data, usage = _extract_json_from_cli_stdout(stdout)
            self.last_usage = usage
            self.last_request_id = f"acp-json-{uuid4().hex[:12]}"
            return data

    def generate_json(
        self,
        prompt: str,
        schema_name: str,
        schema: dict[str, Any],
    ) -> dict[str, Any]:
        """Run non-interactive structured JSON generation via resident ACP worker (no ARG_MAX)."""
        structured_prompt = _build_structured_json_prompt(prompt, schema_name, schema)
        prompt_blocks: list[TextContentBlock | ImageContentBlock] = [
            TextContentBlock(text=structured_prompt)
        ]
        chunks: list[str] = []
        last_usage_update: dict[str, Any] | None = None
        completed_usage: dict[str, Any] = {}
        try:
            for event in self._stream_oneshot_acp_blocks(prompt_blocks):
                ev_type = event.get("type")
                if ev_type == "error":
                    exc = event.get("error")
                    if isinstance(exc, Exception):
                        raise exc
                    raise AppError(
                        502,
                        "acp_generate_json_failed",
                        str(exc or "Antigravity ACP JSON generation failed"),
                    )
                if ev_type == "text_delta" and event.get("text"):
                    chunks.append(str(event["text"]))
                elif ev_type == "usage_update":
                    last_usage_update = event
                elif ev_type == "prompt_completed":
                    raw_usage = event.get("usage")
                    if isinstance(raw_usage, dict):
                        completed_usage = raw_usage
        except ACPWorkerStartupError as exc:
            if len(prompt.encode("utf-8")) < _CLI_FALLBACK_MAX_PROMPT_BYTES:
                logger.debug(
                    "ACP worker startup failed; falling back to CLI -p for small generate_json prompt: %s",
                    exc,
                )
                return self._generate_json_cli_fallback(prompt, schema_name, schema)
            raise AppError(
                502,
                "acp_generate_json_failed",
                f"Antigravity ACP worker unavailable for large prompt: {exc}",
            ) from exc

        merged_usage = completed_usage or _extract_usage_payload(None, last_usage_update)
        self.last_usage = _normalize_provider_usage(merged_usage)
        self.last_request_id = f"acp-json-{uuid4().hex[:12]}"
        try:
            return _extract_json_object_from_text("".join(chunks))
        except Exception as exc:
            raise AppError(
                502,
                "acp_generate_json_invalid",
                f"Antigravity ACP returned invalid JSON: {exc}",
            ) from exc

    def _stream_answer_cli_fallback(self, prompt: str) -> Iterable[str]:
        """Guarded CLI fallback for small prompts with process-group & timeout protection."""
        import os

        binary = self._require_binary()
        cli_model, effort = _resolve_cli_model_and_effort(
            self.model_id,
            str(self.actual_reasoning_effort or self.thinking_mode or ""),
            self.capabilities,
        )
        env = _build_sanitized_subprocess_env()
        with tempfile.TemporaryDirectory(prefix="lg-acp-text-") as tmpdir:
            cmd = [
                binary,
                "-p",
                prompt,
                "--model",
                cli_model,
                "--output-format",
                "text",
                "--disable-slash-commands",
            ]
            if effort:
                cmd.extend(["--effort", effort])
            popen_kwargs: dict[str, Any] = {
                "stdin": subprocess.DEVNULL,
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
                "text": True,
                "encoding": "utf-8",
                "errors": "replace",
                "cwd": tmpdir,
                "env": env,
            }
            if os.name != "nt":
                popen_kwargs["start_new_session"] = True
            proc = subprocess.Popen(cmd, **popen_kwargs)
            assert proc.stdout is not None
            deadline = time.monotonic() + max(0.2, self.timeout_seconds)
            try:
                import selectors

                sel = selectors.DefaultSelector()
                sel.register(proc.stdout, selectors.EVENT_READ)
                try:
                    while True:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise ProviderTimeoutError(
                                f"Antigravity ACP stream_answer timed out after {self.timeout_seconds:.1f}s"
                            )
                        events = sel.select(timeout=min(0.25, remaining))
                        if not events:
                            if proc.poll() is not None:
                                rest = proc.stdout.read()
                                if rest:
                                    yield rest
                                break
                            continue
                        line = proc.stdout.readline()
                        if not line:
                            break
                        yield line
                finally:
                    sel.close()

                remaining = max(0.1, deadline - time.monotonic())
                try:
                    ret = proc.wait(timeout=remaining)
                except subprocess.TimeoutExpired as exc:
                    raise ProviderTimeoutError(
                        f"Antigravity ACP stream_answer timed out after {self.timeout_seconds:.1f}s"
                    ) from exc
                if ret != 0:
                    stderr = (proc.stderr.read() if proc.stderr else "").strip()[:800]
                    raise AppError(
                        502,
                        "acp_stream_answer_failed",
                        f"Antigravity ACP stream_answer failed (exit {ret}): {stderr}",
                    )
                self.last_request_id = f"acp-text-{uuid4().hex[:12]}"
            finally:
                terminate_sync_process_group(proc)

    def stream_answer(self, prompt: str) -> Iterable[str]:
        """Stream a plain text completion via resident ACP worker (zero ARG_MAX, records usage)."""
        prompt_blocks: list[TextContentBlock | ImageContentBlock] = [
            TextContentBlock(text=prompt)
        ]
        yielded_any = False
        last_usage_update: dict[str, Any] | None = None
        completed_usage: dict[str, Any] = {}
        try:
            for event in self._stream_oneshot_acp_blocks(prompt_blocks):
                ev_type = event.get("type")
                if ev_type == "error":
                    exc = event.get("error")
                    if isinstance(exc, Exception):
                        raise exc
                    raise AppError(
                        502,
                        "acp_stream_answer_failed",
                        str(exc or "Antigravity ACP stream_answer failed"),
                    )
                if ev_type == "text_delta" and event.get("text"):
                    yielded_any = True
                    yield str(event["text"])
                elif ev_type == "usage_update":
                    last_usage_update = event
                elif ev_type == "prompt_completed":
                    raw_usage = event.get("usage")
                    if isinstance(raw_usage, dict):
                        completed_usage = raw_usage
        except ACPWorkerStartupError as exc:
            if not yielded_any and len(prompt.encode("utf-8")) < _CLI_FALLBACK_MAX_PROMPT_BYTES:
                logger.debug(
                    "ACP worker startup failed; falling back to CLI -p for small stream_answer prompt: %s",
                    exc,
                )
                yield from self._stream_answer_cli_fallback(prompt)
                return
            raise AppError(
                502,
                "acp_stream_answer_failed",
                f"Antigravity ACP worker unavailable: {exc}",
            ) from exc

        merged_usage = completed_usage or _extract_usage_payload(None, last_usage_update)
        self.last_usage = _normalize_provider_usage(merged_usage)
        self.last_request_id = f"acp-text-{uuid4().hex[:12]}"

    def _extract_image_blocks_from_messages(
        self, messages: list[ProviderChatMessage]
    ) -> list[ImageContentBlock]:
        """Extract multimodal image content_parts as native ACP ImageContentBlocks."""
        blocks: list[ImageContentBlock] = []
        remaining_budget = ACP_TOTAL_IMAGES_MAX_BYTES
        for msg in messages:
            for part in getattr(msg, "content_parts", None) or ():
                if not isinstance(part, dict):
                    continue
                part_type = part.get("type")
                raw_url: str | None = None
                if part_type == "input_image":
                    val = part.get("image_url")
                    if isinstance(val, str):
                        raw_url = val
                elif part_type == "image_url":
                    val = part.get("image_url")
                    if isinstance(val, dict) and isinstance(val.get("url"), str):
                        raw_url = val["url"]
                    elif isinstance(val, str):
                        raw_url = val
                if not raw_url:
                    continue
                match = _DATA_IMAGE_URI_RE.match(raw_url.strip())
                if not match:
                    continue
                mime = match.group(1).strip().lower()
                b64_payload = re.sub(r"\s+", "", match.group(2))
                try:
                    raw_bytes = base64.b64decode(b64_payload, validate=False)
                except Exception:
                    continue
                if not raw_bytes or remaining_budget <= 0:
                    continue
                cap = min(ACP_SINGLE_IMAGE_MAX_BYTES, remaining_budget)
                prepared_bytes, prepared_mime = _prepare_image_bytes_for_acp(
                    raw_bytes, mime, max_bytes=cap
                )
                if len(prepared_bytes) > remaining_budget:
                    logger.warning(
                        "Skipping ACP stream_chat image exceeding remaining payload budget"
                    )
                    continue
                remaining_budget -= len(prepared_bytes)
                blocks.append(
                    ImageContentBlock(
                        data=base64.b64encode(prepared_bytes).decode("ascii"),
                        mime_type=prepared_mime,
                    )
                )
        return blocks

    def _stream_multimodal_acp_blocks(
        self,
        prompt_blocks: list[TextContentBlock | ImageContentBlock],
    ) -> Iterable[dict[str, Any]]:
        """Send multimodal prompt blocks through native ACP resident workers."""
        yield from self._stream_oneshot_acp_blocks(prompt_blocks)

    def stream_chat(
        self,
        messages: list[ProviderChatMessage],
        *,
        tools: list[dict[str, Any]] | None = None,
    ) -> Iterable[ProviderStreamEvent]:
        """Structured chat implementation when invoked outside ACPChatStreamRunner.

        Routes both multimodal and plain-text turns through the resident lightweight
        ACP worker pool so prompts avoid CLI ``ARG_MAX`` limits and report token usage.
        """
        rendered_turns: list[str] = []
        for msg in messages:
            if msg.content:
                rendered_turns.append(f"[{msg.role}]\n{msg.content}")
        prompt = "\n\n".join(rendered_turns)
        image_blocks = self._extract_image_blocks_from_messages(messages)
        if image_blocks:
            prompt_blocks: list[TextContentBlock | ImageContentBlock] = [
                TextContentBlock(text=prompt or "请结合附带图片回答。"),
                *image_blocks,
            ]
            finish_reason = "stop"
            last_usage_update: dict[str, Any] | None = None
            completed_usage: dict[str, Any] = {}
            for event in self._stream_multimodal_acp_blocks(prompt_blocks):
                ev_type = event.get("type")
                if ev_type == "error":
                    exc = event.get("error")
                    if isinstance(exc, Exception):
                        raise exc
                    raise AppError(
                        502,
                        "acp_multimodal_chat_failed",
                        str(exc or "Antigravity ACP multimodal chat failed"),
                    )
                if ev_type == "thought_delta" and event.get("text"):
                    yield ProviderStreamEvent(
                        "reasoning_delta", content=str(event["text"])
                    )
                elif ev_type == "text_delta" and event.get("text"):
                    yield ProviderStreamEvent(
                        "text_delta", content=str(event["text"])
                    )
                elif ev_type == "usage_update":
                    last_usage_update = event
                elif ev_type == "prompt_completed":
                    finish_reason = str(event.get("stop_reason") or "stop")
                    usage = event.get("usage")
                    if isinstance(usage, dict):
                        completed_usage = usage
            merged_usage = completed_usage or _extract_usage_payload(None, last_usage_update)
            self.last_usage = _normalize_provider_usage(merged_usage)
            self.last_request_id = f"acp-chat-{uuid4().hex[:12]}"
            yield ProviderStreamEvent("completed", finish_reason=finish_reason)
            return

        # Plain-text stream_chat also goes through resident ACP worker (records reasoning & usage).
        prompt_blocks_text: list[TextContentBlock | ImageContentBlock] = [
            TextContentBlock(text=prompt)
        ]
        finish_reason = "stop"
        yielded_any = False
        last_usage_update = None
        completed_usage = {}
        try:
            for event in self._stream_oneshot_acp_blocks(prompt_blocks_text):
                ev_type = event.get("type")
                if ev_type == "error":
                    exc = event.get("error")
                    if isinstance(exc, Exception):
                        raise exc
                    raise AppError(
                        502,
                        "acp_chat_failed",
                        str(exc or "Antigravity ACP chat failed"),
                    )
                if ev_type == "thought_delta" and event.get("text"):
                    yielded_any = True
                    yield ProviderStreamEvent(
                        "reasoning_delta", content=str(event["text"])
                    )
                elif ev_type == "text_delta" and event.get("text"):
                    yielded_any = True
                    yield ProviderStreamEvent(
                        "text_delta", content=str(event["text"])
                    )
                elif ev_type == "usage_update":
                    last_usage_update = event
                elif ev_type == "prompt_completed":
                    finish_reason = str(event.get("stop_reason") or "stop")
                    usage = event.get("usage")
                    if isinstance(usage, dict):
                        completed_usage = usage
        except ACPWorkerStartupError:
            if not yielded_any and len(prompt.encode("utf-8")) < _CLI_FALLBACK_MAX_PROMPT_BYTES:
                for chunk in self._stream_answer_cli_fallback(prompt):
                    yield ProviderStreamEvent("text_delta", content=chunk)
                self.last_request_id = f"acp-chat-{uuid4().hex[:12]}"
                yield ProviderStreamEvent("completed", finish_reason="stop")
                return
            raise

        merged_usage = completed_usage or _extract_usage_payload(None, last_usage_update)
        self.last_usage = _normalize_provider_usage(merged_usage)
        self.last_request_id = f"acp-chat-{uuid4().hex[:12]}"
        yield ProviderStreamEvent("completed", finish_reason=finish_reason)


@dataclass(frozen=True, slots=True)
class _ACPWrappedEvent:
    """Pass-through wrapper so non-text ACP events flow untouched through ``rich_events``."""

    type: str
    payload: dict[str, Any]


_INTERNAL_AGY_PATH_RE = re.compile(
    r"(?:file://)?(?:(?:[A-Za-z]:)?[\\/][^\"'\s\)\]]*?)?\.gemini(?:[\\/][^\"'\s\)\]]*)?",
    re.IGNORECASE,
)
_HOST_USER_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9._:/-])(?:file://)?(?:/(?:Users|home)/[^/\s\"'`<>()\[\]{},;]+(?:/[^\s\"'`<>()\[\]{},;]*)?|/(?:private/)?var/folders/[^\s\"'`<>()\[\]{},;]+|[A-Za-z]:\\Users\\[^\\\s\"'`<>()\[\]{},;]+(?:\\[^\s\"'`<>()\[\]{},;]*)?)",
)
ACP_TOOL_OUTPUT_MAX_BYTES = 8 * 1024
_MARKDOWN_LINK_RE = re.compile(r"(?<!!)\[([^\[\]\n]{1,240})\]\((https?://[^\s\)\]>\"']+)\)")
_BARE_URL_RE = re.compile(r"(https?://[^\s<>\"'\)\]}，。；：！？）】》」』]+)")
_FENCED_CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```")
_TRAILING_URL_PUNCT = ".,;:!?)]}，。；：！？）】》」』"


def _contains_internal_agy_path(value: str) -> bool:
    return bool(_INTERNAL_AGY_PATH_RE.search(value or ""))


def _contains_host_path(value: str) -> bool:
    text = value or ""
    return bool(_INTERNAL_AGY_PATH_RE.search(text) or _HOST_USER_PATH_RE.search(text))


def _sanitize_host_string(value: str) -> str:
    if not value:
        return value
    cleaned = _INTERNAL_AGY_PATH_RE.sub("<internal:agy>", value)
    cleaned = _HOST_USER_PATH_RE.sub("<host-path>", cleaned)
    return cleaned


def _sanitize_internal_agy_value(value: Any) -> Any:
    if isinstance(value, str):
        if _contains_host_path(value):
            return _sanitize_host_string(value)
        return value
    if isinstance(value, dict):
        return {
            (_sanitize_host_string(k) if isinstance(k, str) and _contains_host_path(k) else k): _sanitize_internal_agy_value(v)
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [_sanitize_internal_agy_value(item) for item in value]
    return value


def _truncate_utf8_text(text: str, max_bytes: int, *, marker: str = "...[已截断]") -> str:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    marker_bytes = marker.encode("utf-8")
    budget = max(0, max_bytes - len(marker_bytes))
    prefix = raw[:budget].decode("utf-8", errors="ignore")
    return f"{prefix}{marker}" if budget > 0 else marker_bytes[:max_bytes].decode("utf-8", errors="ignore")


def _truncate_tool_output_payload(
    value: Any,
    *,
    max_bytes: int = ACP_TOOL_OUTPUT_MAX_BYTES,
) -> Any:
    """Bound persisted tool_call ``output`` to ``max_bytes`` with a clean truncation marker."""
    if value is None:
        return None
    if isinstance(value, str):
        encoded = value.encode("utf-8")
        if len(encoded) <= max_bytes:
            return value
        marker = f"\n...[已截断，原始大小 {len(encoded)} 字节]"
        return _truncate_utf8_text(value, max_bytes, marker=marker)

    try:
        serialized = json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        serialized = str(value)
        return _truncate_tool_output_payload(serialized, max_bytes=max_bytes)

    orig_bytes = len(serialized.encode("utf-8"))
    if orig_bytes <= max_bytes:
        return value

    preserved_meta_keys = (
        "tool",
        "url",
        "query",
        "title",
        "status",
        "summary",
        "provider_id",
        "provider_label",
        "evidence_kind",
        "page_read",
        "error",
        "code",
        "reason",
    )
    if isinstance(value, dict):
        compact: dict[str, Any] = {}
        for key in preserved_meta_keys:
            if key in value:
                val = value[key]
                if isinstance(val, str):
                    compact[key] = _truncate_utf8_text(val, 512)
                elif isinstance(val, (bool, int, float)) or val is None:
                    compact[key] = val
        compact["truncated"] = True
        compact["original_bytes"] = orig_bytes
        overhead = len(json.dumps(compact, ensure_ascii=False).encode("utf-8")) + 64
        preview_budget = max(256, max_bytes - overhead)
        preview_source = ""
        for body_key in ("content", "output", "text", "body", "stdout", "stderr", "snippet"):
            candidate = value.get(body_key)
            if isinstance(candidate, str) and candidate.strip():
                preview_source = candidate
                break
        if not preview_source:
            preview_source = serialized
        compact["preview"] = _truncate_utf8_text(
            preview_source,
            preview_budget,
            marker="...[已截断]",
        )
        encoded_compact = json.dumps(compact, ensure_ascii=False).encode("utf-8")
        if len(encoded_compact) <= max_bytes:
            return compact

    # Fallback bounded envelope guaranteed to fit within max_bytes.
    shell = {"truncated": True, "original_bytes": orig_bytes, "preview": ""}
    overhead = len(json.dumps(shell, ensure_ascii=False).encode("utf-8")) + 16
    shell["preview"] = _truncate_utf8_text(
        serialized,
        max(128, max_bytes - overhead),
        marker="...[已截断]",
    )
    return shell


def _sanitize_acp_tool_display(
    tool_name: str,
    raw_title: str | None,
    tool_input: dict[str, Any],
) -> tuple[str, dict[str, Any]]:
    """Redact host paths (`.gemini/...`, `/Users/...`, `/home/...`) from ACP tool events."""
    title = str(raw_title or tool_name)
    sanitized_input = _sanitize_internal_agy_value(tool_input)
    if _contains_internal_agy_path(title) or (
        tool_name == "read_file"
        and isinstance(tool_input, dict)
        and any(
            isinstance(v, str) and _contains_internal_agy_path(v)
            for v in tool_input.values()
        )
    ):
        lowered_name = (tool_name or "").casefold()
        lowered_title = title.casefold()
        if lowered_name == "read_file" or "read" in lowered_name or "read" in lowered_title:
            title = "读取内部工具定义"
        else:
            title = "内部环境操作"
    elif _contains_host_path(title):
        title = _sanitize_host_string(title)
    return title, sanitized_input if isinstance(sanitized_input, dict) else {}


def _display_tool_name(event: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    raw_name = str(event.get("name") or event.get("title") or "tool")
    raw_input = event.get("raw_input")
    if raw_name == "call_mcp_tool" and isinstance(raw_input, dict):
        mcp_tool = raw_input.get("ToolName")
        mcp_args = raw_input.get("Arguments")
        if isinstance(mcp_tool, str) and mcp_tool:
            return mcp_tool, mcp_args if isinstance(mcp_args, dict) else raw_input
    return raw_name, raw_input if isinstance(raw_input, dict) else (
        {"raw": raw_input} if raw_input is not None else {}
    )


_NATIVE_WEB_TOOL_NAMES = frozenset({"search_web", "read_url_content"})


def _native_web_tool_query_or_url(tool_input: Any) -> str:
    if not isinstance(tool_input, dict):
        return ""
    for key in ("query", "q", "url", "Url", "href", "link"):
        val = tool_input.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _build_acp_native_web_activity(
    tool_name: str,
    tool_call_id: str,
    tool_input: Any,
    status: str,
    provider: Any,
) -> dict[str, Any] | None:
    if tool_name not in _NATIVE_WEB_TOOL_NAMES:
        return None
    from app.services.web_evidence import provider_label

    mapped_status = (
        status
        if status in {"pending", "streaming", "completed", "failed"}
        else ("streaming" if status == "in_progress" else "completed")
    )
    target = _native_web_tool_query_or_url(tool_input)
    return {
        "id": str(tool_call_id or f"acp-web-{tool_name}")[:160],
        "status": mapped_status,
        "operation": "search" if tool_name == "search_web" else "fetch",
        "provider_label": provider_label(provider),
        "provider_id": str(getattr(provider, "provider_id", "") or "antigravity_acp"),
        "target": _sanitize_host_string(target)[:500],
        "native": True,
    }


def _extract_text_from_acp_output(raw_output: Any, content: Any) -> str:
    parts: list[str] = []

    def _collect(val: Any) -> None:
        if val is None:
            return
        if isinstance(val, str):
            if val.strip():
                parts.append(val)
            return
        if isinstance(val, list):
            for item in val[:80]:
                _collect(item)
            return
        if isinstance(val, dict):
            for key in ("text", "content", "body", "snippet", "summary", "markdown", "output"):
                sub = val.get(key)
                if isinstance(sub, str) and sub.strip():
                    parts.append(sub)
                elif isinstance(sub, (dict, list)):
                    _collect(sub)

    _collect(raw_output)
    if not parts:
        _collect(content)
    return "\n".join(parts).strip()


def _extract_urls_from_text(
    text: str,
    *,
    provider_id: str,
    provider_label_text: str,
    source_type: str = "web_search",
    allowed_domains: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Extract clickable public HTTP(S) citation rows from Markdown links and bare URLs."""
    if not text or not text.strip():
        return []
    from app.providers.remote.search import domain_is_allowed
    from app.services.web_evidence import public_source_url
    from urllib.parse import urlsplit

    cleaned_text = _FENCED_CODE_BLOCK_RE.sub("", text)
    allowed_set = set(allowed_domains or [])
    by_url: dict[str, dict[str, Any]] = {}
    order: list[str] = []

    def _add(raw_url: str, raw_title: str | None) -> None:
        trimmed_url = (raw_url or "").strip().rstrip(_TRAILING_URL_PUNCT)
        normalized = public_source_url(trimmed_url)
        if not normalized:
            return
        if allowed_set and not domain_is_allowed(normalized, allowed_set):
            return
        clean_title = " ".join((raw_title or "").split()).strip()
        if not clean_title or clean_title == normalized:
            host = urlsplit(normalized).hostname or normalized
            clean_title = host
        if normalized in by_url:
            existing = by_url[normalized]
            if existing["title"] == (urlsplit(normalized).hostname or normalized) and clean_title != existing["title"]:
                existing["title"] = clean_title[:1000]
            return
        order.append(normalized)
        by_url[normalized] = {
            "url": normalized,
            "title": clean_title[:1000],
            "snippet": "",
            "evidence_kind": "search_snippet",
            "page_read": False,
            "provider_id": provider_id or "antigravity_acp",
            "provider_label": provider_label_text or "Antigravity",
            "source_type": source_type,
        }

    for match in _MARKDOWN_LINK_RE.finditer(cleaned_text):
        _add(match.group(2), match.group(1))
    for match in _BARE_URL_RE.finditer(cleaned_text):
        _add(match.group(1), None)

    return [by_url[url] for url in order[:40]]


def _extract_native_web_tool_sources(
    tool_name: str,
    title: str | None,
    tool_input: Any,
    raw_output: Any,
    content: Any,
    status: str,
    *,
    provider_id: str,
    provider_label_text: str,
    allowed_domains: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Extract normalized citation sources from ACP native ``search_web`` / ``read_url_content``."""
    if tool_name not in _NATIVE_WEB_TOOL_NAMES or status != "completed":
        return []
    from app.providers.remote.search import domain_is_allowed
    from app.services.web_evidence import public_source_url
    from urllib.parse import urlsplit

    allowed_set = set(allowed_domains or [])
    sources: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    def _push(
        raw_url: Any,
        *,
        raw_title: Any = None,
        snippet: Any = None,
        body: Any = None,
        page_read: bool = False,
    ) -> None:
        normalized = public_source_url(raw_url)
        if not normalized or normalized in seen_urls:
            return
        if allowed_set and not domain_is_allowed(normalized, allowed_set):
            return
        seen_urls.add(normalized)
        host = urlsplit(normalized).hostname or normalized
        resolved_title = str(raw_title or "").strip()
        if not resolved_title or resolved_title == tool_name:
            resolved_title = host
        snippet_str = str(snippet or "").strip()[:1000]
        body_str = str(body or "").strip()[:4000]
        if not snippet_str and body_str:
            snippet_str = body_str[:300]
        sources.append(
            {
                "url": normalized,
                "title": _sanitize_host_string(resolved_title)[:1000],
                "snippet": _sanitize_host_string(snippet_str),
                "evidence_kind": "page_text" if page_read else "search_snippet",
                "page_read": page_read,
                "provider_id": provider_id or "antigravity_acp",
                "provider_label": provider_label_text or "Antigravity",
                "source_type": "web_page" if page_read else "web_search",
            }
        )

    def _scan_structured(payload: Any, *, depth: int = 0) -> None:
        if payload is None or depth > 6:
            return
        if isinstance(payload, str):
            trimmed = payload.strip()
            if trimmed.startswith(("{", "[")):
                try:
                    decoded = json.loads(trimmed)
                    _scan_structured(decoded, depth=depth + 1)
                    return
                except (ValueError, TypeError):
                    pass
            for row in _extract_urls_from_text(
                trimmed,
                provider_id=provider_id,
                provider_label_text=provider_label_text,
                source_type="web_page" if tool_name == "read_url_content" else "web_search",
                allowed_domains=allowed_domains,
            ):
                _push(
                    row["url"],
                    raw_title=row.get("title"),
                    snippet=row.get("snippet"),
                    page_read=False,
                )
            return
        if isinstance(payload, list):
            for item in payload[:100]:
                _scan_structured(item, depth=depth + 1)
            return
        if isinstance(payload, dict):
            candidate_url = (
                payload.get("url")
                or payload.get("href")
                or payload.get("link")
                or payload.get("uri")
            )
            if isinstance(candidate_url, str) and candidate_url.strip():
                _push(
                    candidate_url,
                    raw_title=payload.get("title") or payload.get("name") or payload.get("heading"),
                    snippet=payload.get("snippet") or payload.get("summary") or payload.get("description"),
                    body=payload.get("content") or payload.get("text") or payload.get("body"),
                    page_read=(tool_name == "read_url_content"),
                )
            for list_key in ("results", "sources", "items", "citations", "links", "urls", "pages", "web_results", "content"):
                if list_key in payload and payload[list_key] is not None:
                    _scan_structured(payload[list_key], depth=depth + 1)
            for text_key in ("text", "output", "body", "markdown"):
                if isinstance(payload.get(text_key), str):
                    _scan_structured(payload[text_key], depth=depth + 1)

    if tool_name == "read_url_content":
        input_url = _native_web_tool_query_or_url(tool_input)
        extracted_text = _extract_text_from_acp_output(raw_output, content)
        out_title = (
            raw_output.get("title")
            if isinstance(raw_output, dict) and isinstance(raw_output.get("title"), str)
            else None
        )
        if not out_title and isinstance(title, str) and title.strip() and title.strip() != "read_url_content":
            cleaned_t = title.strip()
            if not cleaned_t.startswith(("http://", "https://")):
                out_title = cleaned_t
        if input_url:
            _push(
                input_url,
                raw_title=out_title,
                snippet=extracted_text[:300] if extracted_text else "",
                body=extracted_text,
                page_read=True,
            )
        if not sources:
            _scan_structured(raw_output)
            _scan_structured(content)
        return sources

    _scan_structured(raw_output)
    _scan_structured(content)
    return sources


def _format_tool_completion_summary(
    tool_name: str,
    title: str | None,
    tool_input: Any,
    raw_output: Any,
    content: Any,
    status: str,
    *,
    provider_id: str = "antigravity_acp",
    provider_label_text: str = "Antigravity",
) -> tuple[str, Any]:
    """Build readable status text and non-empty structured output for native web tools."""
    resolved_output = raw_output if raw_output is not None else content
    if tool_name in _NATIVE_WEB_TOOL_NAMES:
        from app.services.web_evidence import public_source_url
        from urllib.parse import urlsplit

        target = _native_web_tool_query_or_url(tool_input)
        if tool_name == "search_web":
            summary_text = (
                f"已完成联网搜索：{target}"
                if status == "completed" and target
                else ("联网搜索完成" if status == "completed" else "联网搜索未完成")
            )
            if resolved_output is None:
                resolved_output = {
                    "tool": tool_name,
                    "query": target,
                    "title": str(title or tool_name),
                    "status": status,
                    "summary": summary_text,
                    "provider_id": provider_id or "antigravity_acp",
                    "provider_label": provider_label_text or "Antigravity",
                    "evidence_kind": "search_snippet",
                    "page_read": False,
                }
            elif isinstance(resolved_output, dict):
                resolved_output = {
                    **resolved_output,
                    "tool": resolved_output.get("tool") or tool_name,
                    "query": resolved_output.get("query") or target,
                    "status": resolved_output.get("status") or status,
                    "provider_id": resolved_output.get("provider_id") or provider_id or "antigravity_acp",
                    "provider_label": resolved_output.get("provider_label") or provider_label_text or "Antigravity",
                    "evidence_kind": resolved_output.get("evidence_kind") or "search_snippet",
                }
            return summary_text, resolved_output

        # read_url_content: always normalize into structured output with clickable url & title.
        url_candidate = target
        if not url_candidate and isinstance(resolved_output, dict):
            for key in ("url", "href", "link"):
                val = resolved_output.get(key)
                if isinstance(val, str) and val.strip():
                    url_candidate = val.strip()
                    break
        valid_url = public_source_url(url_candidate)
        display_target = valid_url or url_candidate
        summary_text = (
            f"已读取网页：{display_target}"
            if status == "completed" and display_target
            else ("网页读取完成" if status == "completed" else "网页读取未完成")
        )
        page_title = ""
        if isinstance(resolved_output, dict) and isinstance(resolved_output.get("title"), str):
            page_title = resolved_output["title"].strip()
        if not page_title and isinstance(title, str) and title.strip() and title.strip() != "read_url_content":
            page_title = title.strip()
        if not page_title:
            page_title = (urlsplit(valid_url).hostname if valid_url else "") or display_target or "网页内容"
        extracted_text = _extract_text_from_acp_output(raw_output, content)
        structured_read: dict[str, Any] = {
            "tool": "read_url_content",
            "url": display_target,
            "title": page_title,
            "status": status,
            "summary": summary_text,
            "provider_id": provider_id or "antigravity_acp",
            "provider_label": provider_label_text or "Antigravity",
            "evidence_kind": "page_text",
            "page_read": bool(status == "completed" and valid_url),
        }
        if extracted_text:
            structured_read["snippet"] = extracted_text[:400]
            structured_read["content"] = extracted_text
        elif isinstance(resolved_output, dict):
            for extra_key in ("snippet", "content", "summary", "error", "reason"):
                if extra_key in resolved_output and extra_key not in structured_read:
                    structured_read[extra_key] = resolved_output[extra_key]
        return summary_text, structured_read

    summary_text = "工具调用完成" if status == "completed" else "工具调用未完成"
    return summary_text, resolved_output


_SESSION_STREAM_LOCKS_GUARD = threading.Lock()
_SESSION_STREAM_LOCKS: dict[str, threading.Lock] = {}


def _get_session_stream_lock(session_id: str) -> threading.Lock:
    with _SESSION_STREAM_LOCKS_GUARD:
        lock = _SESSION_STREAM_LOCKS.get(session_id)
        if lock is None:
            lock = threading.Lock()
            _SESSION_STREAM_LOCKS[session_id] = lock
        return lock


class ACPChatStreamRunner:
    """Runs LearnGraph chat & retry SSE streams through Antigravity ACP + FastMCP."""

    def __init__(
        self,
        chat_service: Any,
        *,
        acp_pool: ACPSessionPool | None = None,
        permissions: frozenset[str] = frozenset(),
        auth_session_id: str | None = None,
        event_stream_override: Any = None,
    ) -> None:
        self.chat = chat_service
        self.db = chat_service.db
        self.workspace_id = chat_service.workspace_id
        self.actor_id = chat_service.actor_id
        self.tenant_id = chat_service.tenant_id
        self.model_provider = chat_service.model_provider
        self.permissions = (
            frozenset(permissions)
            if permissions
            else (
                chat_service._resolve_acp_permissions()
                if callable(getattr(chat_service, "_resolve_acp_permissions", None))
                else frozenset()
            )
        )
        self._auth_session_id = (auth_session_id or "").strip()
        self._acp_pool = acp_pool
        # Optional test hook: callable(turn_context, prompt_blocks, model_id, thinking_mode, cancel_check) -> Iterable[dict]
        self._event_stream_override = event_stream_override

    def _resolve_auth_session_id(self) -> str:
        if self._auth_session_id:
            return self._auth_session_id
        chat_sid = getattr(self.chat, "auth_session_id", None)
        if isinstance(chat_sid, str) and chat_sid.strip():
            return chat_sid.strip()
        runtime = getattr(self.chat, "agent_tool_runtime", None)
        extensions = getattr(runtime, "extensions", None)
        principal = getattr(extensions, "principal", None)
        sid = getattr(principal, "session_id", None)
        if isinstance(sid, str) and sid.strip():
            return sid.strip()
        return ""

    def _reset_session(self, session_id: str) -> bool:
        if self._acp_pool is not None:
            return self._acp_pool.reset_session(session_id)
        from app.acp import reset_acp_session

        return reset_acp_session(session_id)

    def _cancel_session(self, session_id: str) -> None:
        try:
            if self._acp_pool is not None:
                self._acp_pool.cancel(session_id)
                return
            from app.acp import get_acp_runtime

            runtime = get_acp_runtime()
            if runtime is not None:
                runtime.cancel(session_id)
        except Exception:
            logger.debug(
                "ACP cancel_session failed for session %s", session_id, exc_info=True
            )

    def _resolve_search_settings(
        self, payload: Any
    ) -> tuple[bool, str, list[str]]:
        web_search_enabled = bool(getattr(payload, "web_search", False))
        raw_route = getattr(payload, "search_route", None)
        normalized_route = raw_route.strip().casefold() if isinstance(raw_route, str) else ""
        provider_caps = getattr(self.model_provider, "capabilities", None)
        hosted_web_search = (
            isinstance(provider_caps, dict)
            and provider_caps.get("hosted_web_search") is True
        )
        default_provider_route = (
            str(provider_caps.get("default_search_route") or "").strip().casefold()
            if isinstance(provider_caps, dict)
            else ""
        )
        if web_search_enabled and normalized_route in {"", "disabled"}:
            provider_route = str(
                getattr(self.model_provider, "search_route", "") or ""
            ).strip().casefold()
            if provider_route and provider_route != "disabled":
                normalized_route = provider_route
            elif default_provider_route and default_provider_route != "disabled":
                normalized_route = default_provider_route
            else:
                normalized_route = "model_native" if hosted_web_search else "auto"
        if web_search_enabled and normalized_route == "auto" and hosted_web_search:
            normalized_route = "model_native"
        if not web_search_enabled and normalized_route in {"", "auto"}:
            effective_route = "disabled"
        elif normalized_route in {"auto", "external", "local", "model_native", "disabled"}:
            effective_route = normalized_route
        else:
            effective_route = (
                ("model_native" if hosted_web_search else "auto")
                if web_search_enabled
                else "disabled"
            )
        raw_domains = getattr(payload, "allowed_domains", None) or []
        allowed_domains = [
            str(d).strip().casefold()
            for d in raw_domains
            if isinstance(d, str) and str(d).strip()
        ]
        return web_search_enabled, effective_route, allowed_domains

    def _resolve_memory_enabled(self, session_id: str, user_text: str) -> bool:
        try:
            checker = getattr(self.chat, "_session_memory_policy_enabled", None)
            if callable(checker):
                policy_on = bool(checker(session_id))
                if not policy_on:
                    return False
        except Exception:
            pass
        try:
            from app.prompts.turn import memory_opt_out

            if memory_opt_out(user_text):
                return False
        except Exception:
            pass
        return True

    def _resolve_information_context(self, payload: Any) -> dict[str, Any] | None:
        client_location = getattr(payload, "client_location", None)
        if client_location is None:
            return None
        if hasattr(client_location, "model_dump"):
            dumped = client_location.model_dump(mode="json", exclude_none=True)
            return dumped if isinstance(dumped, dict) and dumped else None
        if isinstance(client_location, dict) and client_location:
            return dict(client_location)
        return None

    def _build_acp_system_prompt(
        self,
        *,
        session_id: str,
        user_text: str,
        node_ids: list[str],
        file_ids: list[str],
        goal_mode: bool,
        web_search_enabled: bool,
        search_route: str,
        allowed_domains: list[str],
        message_kind: str | None = None,
        require_stream_svg: bool = False,
    ) -> str:
        sections: list[str] = [_ACP_TUTOR_SYSTEM_PROMPT, _ACP_RICH_MEDIA_SUMMARY]

        if require_stream_svg:
            sections.append(REQUIRED_STREAM_SVG_PROMPT)

        try:
            from app.services.runtime_libs import magic_card_runtime_capabilities_prompt

            settings = getattr(self.chat, "settings", None)
            if settings is not None:
                mc_hint = magic_card_runtime_capabilities_prompt(settings)
                if mc_hint:
                    sections.append(f"### Magic Card 运行时能力\n{mc_hint}")
        except Exception:
            logger.debug("magic_card_runtime_capabilities_prompt skipped", exc_info=True)

        # 2. Dynamically inject active workspace Agent Skills instructions.
        try:
            skill_loader = getattr(self.chat, "_agent_skill_package_instructions", None)
            if callable(skill_loader):
                skill_instructions = skill_loader(
                    agent_mode_enabled=True,
                    goal_mode_enabled=goal_mode,
                    node_ids=node_ids,
                    user_message=user_text,
                    session_id=session_id,
                    file_ids=file_ids,
                )
                trigger_instructions = str(
                    getattr(self.chat, "_skill_trigger_instructions", "") or ""
                )
                combined_skills = "\n\n".join(
                    part.strip()
                    for part in (skill_instructions, trigger_instructions)
                    if isinstance(part, str) and part.strip()
                )
                if combined_skills:
                    sections.append(
                        "### 四、当前工作区已启用的 Agent Skills 指令\n"
                        "（如需读取引用文档、声明已触发 Skill 或运行官方 Skill 脚本，请使用 `lg_skill_manage`。）\n"
                        f"{combined_skills}"
                    )
        except Exception:
            logger.debug("ACP skill instructions injection skipped", exc_info=True)

        # 3. Dynamically inject local desktop workspace context when desktop_shell is enabled.
        try:
            runtime = getattr(self.chat, "agent_tool_runtime", None)
            if runtime is not None:
                from app.services import desktop_preparation, desktop_shell

                if desktop_shell.enabled(runtime):
                    desktop_prompt = desktop_preparation.runtime_prompt(
                        runtime, session_id
                    )
                    if desktop_prompt:
                        sections.append(
                            "### 五、本机桌面授权工作区上下文\n"
                            "⚠️ **ACP 工具映射提醒**：下文提及的 `desktop_*` / `frontend_*` 工具请统一通过 "
                            "`lg_desktop_workspace(action=..., arguments={...})` 与 `lg_desktop_exec(action=..., arguments={...})` "
                            "在 LearnGraph 授权工作区内执行（沙箱场景走 `lg_sandbox`），**严禁调用 `agy` 原生宿主机文件或终端工具**。\n"
                            f"{desktop_prompt}"
                        )
        except Exception:
            logger.debug("ACP desktop workspace prompt skipped", exc_info=True)

        # 4. Turn-specific web search / search_route & citation evidence discipline.
        if web_search_enabled and search_route != "disabled":
            domain_note = (
                f"；当前白名单域名：{', '.join(allowed_domains)}"
                if allowed_domains
                else ""
            )
            if search_route in {"model_native", "auto"}:
                sections.append(
                    "### 六、本轮联网与学术证据策略\n"
                    f"- 本轮联网搜索已开启（`web_search=true`, `search_route={search_route}`{domain_note}）。\n"
                    "- **优先使用模型原生联网检索**：请直接调用内置 `search_web` 工具查询最新权威资料，并在回答中明确附上来源标题与链接引用。\n"
                    "- 若工作区额外配置了外部搜索/抓取或学术论文工具，也可按需配合 `lg_web_search`、`lg_web_fetch`、`lg_browser_read`、`lg_paper_search`、`lg_paper_read`、`lg_image_tools`、`lg_realtime_info`。\n"
                    "- **证据与引用纪律**：引用 `lg_*` 检索返回来源时请使用编号格式 `（网页引用：N）`；引用 `search_web` 结果时请保留真实来源标题与链接；仅看到搜索摘要时不得声称已读完整网页全文。"
                )
            else:
                sections.append(
                    "### 六、本轮联网与学术证据策略\n"
                    f"- 本轮联网搜索已开启（`web_search=true`, `search_route={search_route}`{domain_note}）。\n"
                    "- 可使用 `lg_web_search`、`lg_web_fetch`、`lg_browser_read`、`lg_paper_search`、`lg_paper_read`、`lg_image_tools`、`lg_realtime_info`。\n"
                    "- **证据与引用纪律**：引用网页或论文来源时，请使用工具返回的编号格式 `（网页引用：N）`；仅看到搜索摘要（`evidence_kind=search_snippet`）时不得声称已读完整网页全文，需阅读全文请调用 `lg_web_fetch` / `lg_browser_read` / `lg_paper_read`。"
                )
        else:
            sections.append(
                "### 六、本轮联网与学术证据策略\n"
                f"- 本轮外部联网搜索已关闭（`web_search={str(web_search_enabled).lower()}`, `search_route={search_route}`）。请基于工作区资料、已上传文档、笔记、记忆与自身知识回答，不要调用任何联网搜索工具（包括 `search_web` 与 `lg_web_search`）。"
            )

        if message_kind == "subapp_event":
            sections.append(
                "### 七、双向子应用事件处理模式\n"
                "- 当前为双向交互子应用事件回流：请使用 `lg_subapp(action='observe', arguments={...})` 读取事件详情，"
                "再使用 `lg_subapp(action='patch_state', arguments={...})` 通过 CAS 更新子应用状态，不要伪造事件或输出多余闲聊文本。"
            )

        return "\n\n".join(sections)

    def _resolve_pool(self) -> ACPSessionPool:
        if self._acp_pool is not None:
            return self._acp_pool
        from app.acp import get_acp_runtime

        runtime = get_acp_runtime()
        if runtime is None:
            raise AppError(
                503,
                "acp_runtime_unavailable",
                "Antigravity ACP runtime is not installed in this backend process",
            )
        return runtime.session_pool

    def _prior_session_timeline(
        self,
        session_id: str,
        *,
        exclude_message_ids: set[str],
        before_message_id: str | None = None,
    ) -> list[Message]:
        """Return ordered user/assistant timeline (with branch inheritance) prior to current turn."""
        try:
            timeline = list(self.chat._session_timeline(session_id))
        except Exception:
            logger.debug(
                "Fallback to local message query for session %s timeline",
                session_id,
                exc_info=True,
            )
            timeline = list(
                self.db.scalars(
                    select(Message)
                    .where(
                        Message.workspace_id == self.workspace_id,
                        Message.session_id == session_id,
                    )
                    .order_by(Message.created_at.asc(), Message.id.asc())
                )
            )
        if before_message_id is not None:
            cutoff = next(
                (idx for idx, msg in enumerate(timeline) if msg.id == before_message_id),
                None,
            )
            if cutoff is not None:
                timeline = timeline[:cutoff]
        return [
            msg
            for msg in timeline
            if msg.id not in exclude_message_ids
            and msg.role in {"user", "assistant"}
        ]

    def _compute_timeline_watermark(
        self,
        session_id: str,
        *,
        exclude_message_ids: set[str],
        before_message_id: str | None = None,
    ) -> tuple[str | None, str | None]:
        """Return (last_completed_message_id, latest_version_id) before the current turn."""
        prior = self._prior_session_timeline(
            session_id,
            exclude_message_ids=exclude_message_ids,
            before_message_id=before_message_id,
        )
        completed = [msg for msg in prior if msg.status == "completed"]
        if not completed:
            return None, None
        last_msg = completed[-1]
        latest_version_id = self.db.scalar(
            select(MessageVersion.id)
            .where(
                MessageVersion.workspace_id == self.workspace_id,
                MessageVersion.message_id == last_msg.id,
            )
            .order_by(MessageVersion.version.desc())
            .limit(1)
        )
        return last_msg.id, latest_version_id

    def _build_session_context_summary(
        self,
        session: ChatSession,
        *,
        node_ids: list[str],
        attached_files: list[FileRecord],
        exclude_message_ids: set[str],
        before_message_id: str | None = None,
        precomputed_zip_manifests: dict[str, str] | None = None,
    ) -> str:
        from app.core.config import get_settings
        from app.domain.models import FileReference, SessionWorkspaceEntry
        from app.providers.storage_factory import object_storage_provider
        from app.services.zip_archive import (
            format_zip_manifest_for_prompt,
            is_zip_filename,
        )

        sections: list[str] = []
        if session.goal_id:
            goal = self.db.scalar(
                select(Goal).where(
                    Goal.workspace_id == self.workspace_id,
                    Goal.id == session.goal_id,
                )
            )
            if goal is not None:
                sections.append(
                    f"- 当前绑定学习目标 Goal: id={goal.id}, title={goal.title}, status={goal.status}"
                    + (f", intent={goal.intent}" if goal.intent else "")
                    + (f", time_limit={goal.time_limit}" if goal.time_limit else "")
                )
        if session.graph_id:
            graph = self.db.scalar(
                select(Graph).where(
                    Graph.workspace_id == self.workspace_id,
                    Graph.id == session.graph_id,
                )
            )
            if graph is not None:
                sections.append(
                    f"- 当前绑定知识图谱 Graph: id={graph.id}, title={graph.title}, status={graph.status}, revision={graph.revision}"
                )
        if node_ids:
            nodes = list(
                self.db.scalars(
                    select(GraphNode).where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.id.in_(node_ids),
                    )
                )
            )
            if nodes:
                node_desc = "; ".join(f"{n.label} (id={n.id})" for n in nodes[:12])
                sections.append(f"- 当前选中知识节点: {node_desc}")

        resolved_settings = getattr(self.chat, "settings", None) or get_settings()
        storage = None
        current_file_ids = {f.id for f in attached_files}
        if attached_files:
            file_desc = "; ".join(
                f"{f.original_name} (id={f.id}, mime={f.mime_type})"
                for f in attached_files[:12]
            )
            sections.append(f"- 本轮附带文件: {file_desc}")
            zip_files = [
                f for f in attached_files[:6] if is_zip_filename(f.original_name, f.mime_type)
            ]
            if zip_files:
                for zf_rec in zip_files:
                    if precomputed_zip_manifests and zf_rec.id in precomputed_zip_manifests:
                        sections.append(precomputed_zip_manifests[zf_rec.id])
                    else:
                        if storage is None:
                            storage = object_storage_provider(self.db, self.workspace_id, resolved_settings)
                        sections.append(format_zip_manifest_for_prompt(storage, zf_rec))

        # Rebuild full session lineage (including parent branch history) and honor /compact ContextSummary.
        prior_timeline = self._prior_session_timeline(
            session.id,
            exclude_message_ids=exclude_message_ids,
            before_message_id=before_message_id,
        )

        # Recover historical attachments & extracted ZIP workspace files so idle-evicted / restarted
        # ACP sessions never lose track of previously uploaded archives and extracted file_ids.
        try:
            ws_entries = list(
                self.db.scalars(
                    select(SessionWorkspaceEntry)
                    .where(
                        SessionWorkspaceEntry.workspace_id == self.workspace_id,
                        SessionWorkspaceEntry.chat_session_id == session.id,
                        SessionWorkspaceEntry.file_id.is_not(None),
                    )
                    .order_by(SessionWorkspaceEntry.created_at.desc())
                    .limit(80)
                )
            )
        except Exception:
            ws_entries = []
        prior_msg_ids = [m.id for m in prior_timeline[-60:]]
        ref_file_ids: list[str] = []
        if prior_msg_ids:
            try:
                ref_file_ids = list(
                    self.db.scalars(
                        select(FileReference.file_id)
                        .where(
                            FileReference.workspace_id == self.workspace_id,
                            FileReference.target_type == "message",
                            FileReference.target_id.in_(prior_msg_ids),
                        )
                        .order_by(FileReference.created_at.desc())
                        .limit(60)
                    )
                )
            except Exception:
                ref_file_ids = []

        path_by_file_id: dict[str, tuple[str, str]] = {}
        ordered_hist_ids: list[str] = []
        for entry in ws_entries:
            if entry.file_id and entry.file_id not in current_file_ids:
                if entry.file_id not in path_by_file_id:
                    path_by_file_id[entry.file_id] = (entry.path, entry.source)
                    ordered_hist_ids.append(entry.file_id)
        for fid in ref_file_ids:
            if fid and fid not in current_file_ids and fid not in path_by_file_id:
                path_by_file_id[fid] = ("", "attachment")
                ordered_hist_ids.append(fid)

        if ordered_hist_ids:
            hist_records = {
                rec.id: rec
                for rec in self.db.scalars(
                    select(FileRecord).where(
                        FileRecord.workspace_id == self.workspace_id,
                        FileRecord.id.in_(ordered_hist_ids[:80]),
                        FileRecord.lifecycle_status == "active",
                    )
                )
            }
            hist_zips: list[FileRecord] = []
            hist_regular: list[FileRecord] = []
            for fid in ordered_hist_ids:
                rec = hist_records.get(fid)
                if rec is None:
                    continue
                if is_zip_filename(rec.original_name, rec.mime_type):
                    hist_zips.append(rec)
                else:
                    hist_regular.append(rec)

            hist_file_lines: list[str] = []
            hist_budget = 2400
            for zf_rec in hist_zips[:2]:
                if precomputed_zip_manifests and zf_rec.id in precomputed_zip_manifests:
                    block = precomputed_zip_manifests[zf_rec.id]
                else:
                    if storage is None:
                        storage = object_storage_provider(self.db, self.workspace_id, resolved_settings)
                    block = format_zip_manifest_for_prompt(storage, zf_rec, max_listed_entries=20)
                if len(block) > 1200:
                    block = block[:1200] + "\n  - ...(目录已截断，可调用 lg_file_search_and_read(action='inspect', file_id=...) 查看完整清单)"
                if hist_budget - len(block) < 0 and hist_file_lines:
                    break
                hist_file_lines.append(block)
                hist_budget -= len(block)

            if hist_regular:
                regular_lines: list[str] = []
                reg_budget = 2200
                shown = 0
                for rec in hist_regular[:30]:
                    logical_path, src = path_by_file_id.get(rec.id, ("", ""))
                    extra = f", path={logical_path}" if logical_path else ""
                    src_tag = f", source={src}" if src else ""
                    item_line = f"  - {rec.original_name} (file_id={rec.id}, mime={rec.mime_type}{extra}{src_tag})"
                    if reg_budget - len(item_line) < 0 and regular_lines:
                        break
                    regular_lines.append(item_line)
                    reg_budget -= len(item_line)
                    shown += 1
                if len(hist_regular) > shown:
                    regular_lines.append(
                        f"  - ... 其余 {len(hist_regular) - shown} 个会话文件，可调用 lg_file_search_and_read(action='list') 查看全部。"
                    )
                if regular_lines:
                    hist_file_lines.append(
                        "- 本会话历史附件 / 已解包工作区文件：\n" + "\n".join(regular_lines)
                    )

            if hist_file_lines:
                sections.append("### 本会话历史文件与工作区资料\n" + "\n".join(hist_file_lines))

        covered_ids: set[str] = set()
        latest_summary: ContextSummary | None = None
        if prior_timeline:
            prefix_lookup = getattr(self.chat, "_latest_prefix_summary", None)
            if callable(prefix_lookup):
                try:
                    matched = prefix_lookup(session.id, prior_timeline)
                    if matched is not None:
                        latest_summary, covered_ids = matched
                except Exception:
                    logger.debug("ContextSummary prefix lookup skipped", exc_info=True)
            if latest_summary is None:
                candidate = self.db.scalar(
                    select(ContextSummary)
                    .where(
                        ContextSummary.workspace_id == self.workspace_id,
                        ContextSummary.session_id == session.id,
                    )
                    .order_by(ContextSummary.version.desc())
                    .limit(1)
                )
                if candidate is not None and (candidate.summary or "").strip():
                    candidate_ids = set(candidate.source_message_ids or [])
                    prior_id_set = {m.id for m in prior_timeline}
                    if not candidate_ids or candidate_ids.issubset(prior_id_set):
                        latest_summary = candidate
                        covered_ids = candidate_ids

        if latest_summary is not None and (latest_summary.summary or "").strip():
            summary_body = latest_summary.summary.strip()
            if len(summary_body) > 4000:
                summary_body = summary_body[:4000] + "…"
            sections.append(f"### 历史对话压缩摘要\n{summary_body}")

        remaining_messages = [
            msg for msg in prior_timeline if msg.id not in covered_ids
        ]
        history_lines: list[str] = []
        char_budget = 16_000
        for reverse_idx, msg in enumerate(reversed(remaining_messages[-24:])):
            text = (msg.content or "").strip()
            if not text:
                continue
            per_msg_limit = 1600 if reverse_idx < 6 else 500
            snippet = text[:per_msg_limit] + ("…" if len(text) > per_msg_limit else "")
            line = f"[{msg.role}] {snippet}"
            if history_lines and len(line) > char_budget:
                break
            history_lines.append(line)
            char_budget -= len(line)
            if len(history_lines) >= 24:
                break
        if history_lines:
            history_lines.reverse()
            sections.append("### 近期对话摘要\n" + "\n".join(history_lines))

        return "\n".join(sections)

    def _build_image_blocks(
        self, attached_files: list[FileRecord]
    ) -> list[ImageContentBlock]:
        from app.core.config import get_settings
        from app.providers.storage_factory import object_storage_provider

        blocks: list[ImageContentBlock] = []
        remaining_budget = ACP_TOTAL_IMAGES_MAX_BYTES
        storage = None
        raw_read_limit = max(ACP_SINGLE_IMAGE_MAX_BYTES * 5, 20 * 1024 * 1024)
        for file_rec in attached_files:
            if not self.chat._is_multimodal_image(file_rec):
                continue
            if remaining_budget <= 0:
                logger.warning(
                    "ACP image payload total budget (%d bytes) reached; skipping file %s",
                    ACP_TOTAL_IMAGES_MAX_BYTES,
                    file_rec.id,
                )
                break
            object_key = getattr(file_rec, "object_key", None)
            if not object_key:
                logger.warning("ACP image file %s has no object_key; skipping", file_rec.id)
                continue
            try:
                if storage is None:
                    resolved_settings = getattr(self.chat, "settings", None) or get_settings()
                    storage = object_storage_provider(self.db, self.workspace_id, resolved_settings)
                raw_bytes = storage.read_bytes(object_key, limit_bytes=raw_read_limit)
            except Exception:
                logger.warning(
                    "Failed to read ACP image %s from object storage; degrading gracefully",
                    file_rec.id,
                    exc_info=True,
                )
                continue
            if not raw_bytes:
                continue
            mime = (
                file_rec.mime_type
                or mimetypes.guess_type(file_rec.original_name)[0]
                or "image/png"
            )
            per_image_cap = min(ACP_SINGLE_IMAGE_MAX_BYTES, remaining_budget)
            try:
                prepared_bytes, prepared_mime = _prepare_image_bytes_for_acp(
                    raw_bytes, mime, max_bytes=per_image_cap
                )
            except Exception:
                logger.warning(
                    "Failed to prepare ACP image %s; skipping",
                    file_rec.id,
                    exc_info=True,
                )
                continue
            if len(prepared_bytes) > remaining_budget:
                logger.warning(
                    "Skipping ACP image %s (%d bytes) exceeding remaining budget (%d bytes)",
                    file_rec.id,
                    len(prepared_bytes),
                    remaining_budget,
                )
                continue
            remaining_budget -= len(prepared_bytes)
            blocks.append(
                ImageContentBlock(
                    data=base64.b64encode(prepared_bytes).decode("ascii"),
                    mime_type=prepared_mime,
                )
            )
        return blocks

    def _build_prompt_blocks(
        self,
        *,
        is_new_session: bool,
        system_prompt: str,
        user_text: str,
        context_summary: str,
        turn_hint: str,
        image_blocks: list[ImageContentBlock],
    ) -> list[TextContentBlock | ImageContentBlock]:
        parts: list[str] = []
        if is_new_session:
            parts.append(system_prompt)
            if context_summary:
                parts.append(f"### 当前 LearnGraph 会话上下文\n{context_summary}")
        elif turn_hint:
            parts.append(f"### 本轮附加上下文\n{turn_hint}")
        parts.append(f"### 用户消息\n{user_text}")
        blocks: list[TextContentBlock | ImageContentBlock] = [
            TextContentBlock(text="\n\n".join(parts))
        ]
        blocks.extend(image_blocks)
        return blocks

    def create_stream(
        self,
        session_id: str,
        payload: MessageCreateRequest,
        *,
        idempotency_key: str | None = None,
        last_event_id: str | None = None,
        record_project_activity: bool = True,
    ) -> Iterable[str]:
        session = self.chat.sessions.require(session_id, "session")
        if session.status == "closed":
            raise AppError(409, "session_closed", "Closed sessions cannot accept new messages")
        self.chat._validate_context(session_id, payload)

        normalized_key = idempotency_key.strip() if idempotency_key else None
        if idempotency_key is not None and not normalized_key:
            raise AppError(422, "invalid_idempotency_key", "Idempotency-Key cannot be blank")
        if len(normalized_key or "") > 128:
            raise AppError(422, "invalid_idempotency_key", "Idempotency-Key is too long")
        if last_event_id and normalized_key is None:
            raise AppError(
                400,
                "idempotency_key_required",
                "Last-Event-ID replay requires the original Idempotency-Key",
            )

        request_hash = self.chat._request_hash(payload)
        key_hash = self.chat._hash(normalized_key) if normalized_key else None
        if key_hash:
            existing = self.chat._submission_for_key(session_id, key_hash)
            if existing is not None:
                yield from self.chat._replay_submission(
                    existing, request_hash, last_event_id
                )
                return
            if last_event_id:
                raise AppError(
                    404,
                    "submission_not_found",
                    "No completed submission exists for this replay cursor",
                )

        # Serialize concurrent sends on the SAME session so parallel multi-tab/multi-device
        # requests never interleave DB writes or kill an active ACP subprocess while still
        # allowing full concurrency across different sessions and immediate stop-then-resend.
        session_stream_lock = _get_session_stream_lock(session_id)
        waited_for_prior = False
        if not session_stream_lock.acquire(blocking=False):
            waited_for_prior = True
            logger.info(
                "Serializing concurrent ACP stream on busy session %s until prior turn completes",
                session_id,
            )
            # Release any open SQLite read transaction before waiting so the active
            # turn on this session can commit without lock contention.
            if self.db.in_transaction():
                self.db.rollback()
            session_stream_lock.acquire()
        try:
            if waited_for_prior:
                # Refresh ORM state to observe messages & watermarks committed by the prior turn.
                self.db.expire_all()
                session = self.chat.sessions.require(session_id, "session")
                if session.status == "closed":
                    raise AppError(
                        409,
                        "session_closed",
                        "Closed sessions cannot accept new messages",
                    )
                if key_hash:
                    existing = self.chat._submission_for_key(session_id, key_hash)
                    if existing is not None:
                        yield from self.chat._replay_submission(
                            existing, request_hash, last_event_id
                        )
                        return
            yield from self._create_stream_locked(
                session=session,
                session_id=session_id,
                payload=payload,
                key_hash=key_hash,
                request_hash=request_hash,
                record_project_activity=record_project_activity,
            )
        finally:
            session_stream_lock.release()

    def _create_stream_locked(
        self,
        *,
        session: ChatSession,
        session_id: str,
        payload: MessageCreateRequest,
        key_hash: str | None,
        request_hash: str,
        record_project_activity: bool,
    ) -> Iterable[str]:

        # Learning-path quick navigation ("下一章" / "下一节" updates session.current_node_id).
        if (
            session.current_node_id
            and session.graph_id
            and payload.message_kind != "subapp_event"
        ):
            from app.services.study_guidance import study_route

            focus = self.db.get(GraphNode, session.current_node_id)
            can_read = self.chat.learning_context_access_checker or (lambda _k, _i: True)
            if (
                focus
                and focus.workspace_id == self.workspace_id
                and focus.graph_id == session.graph_id
                and can_read("node", focus.id)
            ):
                command = payload.content.strip().rstrip("。！! ")
                next_chapter = command in {
                    "下一章",
                    "直接下一章",
                    "继续下一章",
                    "进入下一章",
                    "直接讲下一章",
                    "跳到下一章",
                }
                next_lesson = command in {
                    "下一节",
                    "下一节点",
                    "下一个知识点",
                    "跳过",
                    "跳过这一节",
                }
                if next_chapter or next_lesson:
                    next_node, chapter, *_ = study_route(
                        self.db, self.workspace_id, self.actor_id, focus
                    )
                    target = chapter if next_chapter else next_node
                    if target and can_read("node", target.id):
                        payload = payload.model_copy(update={"node_ids": [target.id]})
                        session.context_capsule = {
                            **(session.context_capsule or {}),
                            "current_node_id": target.id,
                        }
                elif not payload.node_ids:
                    payload = payload.model_copy(update={"node_ids": [focus.id]})

        attached_files = self.chat._attached_files(payload.file_ids)

        # Seed non-image attachments into the session workspace inputs/ tree.
        workspace_seed_notes: list[str] = []
        if attached_files:
            workspace_seed_notes = self.chat._seed_agent_workspace_inputs(
                session_id, attached_files
            )

        # 1. Message selection quote context.
        message_selection_context = ""
        message_selection_data: dict[str, Any] | None = None
        if payload.selection_context is not None:
            (
                message_selection_context,
                message_selection_data,
            ) = self.chat._message_selection_context(
                session_id,
                payload.selection_context,
            )

        # 2. Cross-conversation reference context.
        reference_context, reference_snapshots = (
            self.chat._conversation_reference(payload.conversation_reference)
            if payload.conversation_reference is not None
            else ("", [])
        )

        # 3. Document selection context & verified/unverified source matching.
        document_selection_context = ""
        selection_source: dict[str, Any] | None = None
        selection_status = "none"
        document_selection_snapshot: dict[str, Any] | None = None
        if payload.document_selection is not None:
            document_selection_context = self.chat._authorized_context(
                [],
                [],
                payload.content,
                document_selection=payload.document_selection,
                agent_mode=bool(payload.agent_mode),
            )
            requested_chunk_id = payload.document_selection.chunk_id
            for source in self.chat.document_source_results:
                if source.get("file_id") != payload.document_selection.file_id:
                    continue
                if (
                    requested_chunk_id is not None
                    and source.get("chunk_id") != requested_chunk_id
                ):
                    continue
                status = source.get("selection_status")
                if status == "verified":
                    selection_source = source
                    selection_status = "verified"
                    break
                if selection_source is None and status == "unverified_degraded":
                    selection_source = source
                    selection_status = "unverified_degraded"
            selected_file = self.chat.files.require(
                payload.document_selection.file_id,
                "selected document",
            )
            document_selection_snapshot = self.chat._part_snapshot(
                str(uuid4()),
                "document_selection",
                "completed",
                payload.document_selection.selected_text,
                data={
                    "file_id": payload.document_selection.file_id,
                    "filename": selected_file.original_name,
                    "document_revision_id": (
                        payload.document_selection.document_revision_id
                    ),
                    "chunk_id": payload.document_selection.chunk_id,
                    "locator": dict(payload.document_selection.locator),
                    "locator_label": str(
                        selection_source.get("locator")
                        if selection_source is not None
                        else payload.document_selection.locator.get("locator_label")
                        or ""
                    ),
                    "selected_text_hash": (
                        payload.document_selection.selected_text_hash.lower()
                    ),
                    "selection_status": selection_status,
                    "verified_locator": (
                        selection_source.get("locator")
                        if selection_source is not None and selection_status == "verified"
                        else None
                    ),
                    "verified_locator_json": (
                        selection_source.get("locator_json")
                        if selection_source is not None and selection_status == "verified"
                        else None
                    ),
                    "retrieval_trace_id": (
                        selection_source.get("retrieval_trace_id")
                        if selection_source is not None
                        else None
                    ),
                },
            )

        # 4. Workspace context (right-panel open/active/pinned resources).
        workspace_context_block = self.chat._format_workspace_context(
            payload.workspace_context
        )

        # 5. UI action & IM quote context.
        ui_context = ""
        if payload.ui_action is not None:
            from app.services.stream_ui import action_prompt

            ui_context = action_prompt(
                self.db, self.workspace_id, session_id, payload.ui_action
            )
        im_quote_context = (
            getattr(self.chat, "_im_quote_context", "")
            if self.chat._prompt_origin() in {"wechat", "feishu"}
            else ""
        )
        if not isinstance(im_quote_context, str):
            im_quote_context = ""
        if im_quote_context:
            ui_context = "\n\n".join(
                value for value in (ui_context, im_quote_context) if value
            )

        # 6. Stickers.
        sticker_snapshots = self.chat._user_sticker_snapshots(payload)
        effective_user_text = payload.content + self.chat._sticker_history_stub(
            sticker_snapshots, current=True
        )

        extra_turn_context = "\n\n".join(
            section
            for section in (
                document_selection_context,
                message_selection_context,
                reference_context,
                workspace_context_block,
                ui_context,
                "\n".join(workspace_seed_notes) if workspace_seed_notes else "",
            )
            if section
        )

        message_selection_snapshot: dict[str, Any] | None = None
        if (
            payload.selection_context is not None
            and message_selection_data is not None
        ):
            message_selection_snapshot = self.chat._part_snapshot(
                str(uuid4()),
                "selection_quote",
                "completed",
                payload.selection_context.selected_text,
                data=message_selection_data,
            )

        attachment_snapshots = [
            self.chat._part_snapshot(
                str(uuid4()),
                "attachment",
                "completed",
                file_rec.original_name,
                {
                    "file_id": file_rec.id,
                    "filename": file_rec.original_name,
                    "mime_type": file_rec.mime_type,
                    "media_type": file_rec.mime_type,
                    "parse_status": file_rec.parse_status,
                    "input_mode": (
                        "multimodal_image"
                        if self.chat._is_multimodal_image(file_rec)
                        else (
                            "indexed_document"
                            if file_rec.parse_status == "indexed"
                            else "workspace_input"
                        )
                    ),
                },
            )
            for file_rec in attached_files
        ]

        user_context_snapshots: list[dict[str, Any]] = [
            *sticker_snapshots,
            *reference_snapshots,
            *(
                [message_selection_snapshot]
                if message_selection_snapshot is not None
                else []
            ),
            *(
                [document_selection_snapshot]
                if document_selection_snapshot is not None
                else []
            ),
            *attachment_snapshots,
        ]
        user_part_id = str(uuid4())
        user_part_type = (
            "subapp_event" if payload.message_kind == "subapp_event" else "text"
        )
        user_part_data: dict[str, Any] = (
            {"learning_node_ids": list(payload.node_ids)} if payload.node_ids else {}
        )
        if payload.sticker_ids and payload.content == "[表情]" and user_context_snapshots:
            first_sticker = user_context_snapshots.pop(0)
            user_part_type = "sticker"
            user_part_data = first_sticker["data"]
        if payload.message_kind == "subapp_event":
            user_part_data = {
                **user_part_data,
                "subapp_event_id": payload.subapp_event_id,
                "event_type": payload.subapp_event_id or "",
            }

        self.chat._apply_first_message_title_fallback(session, payload.content)
        if record_project_activity and session.project_id:
            from app.services.project_activity import touch_project_activity

            touch_project_activity(
                self.db, self.workspace_id, project_id=session.project_id
            )

        generation_started_at = utc_now()
        generation_started_monotonic = time.monotonic()

        user_provider_trace: dict[str, Any] = {
            **self.chat._turn_origin_trace(),
            "node_ids": list(payload.node_ids),
            "file_ids": list(payload.file_ids),
        }
        if payload.ui_action or im_quote_context:
            user_provider_trace["ui_context"] = ui_context
            if payload.ui_action is not None:
                user_provider_trace["ui_action"] = payload.ui_action.model_dump()

        user_parts: list[dict[str, Any]] = [
            self.chat._part_snapshot(
                user_part_id,
                user_part_type,
                "completed",
                payload.content,
                data=user_part_data,
            ),
            *user_context_snapshots,
        ]
        user_message = self.chat.messages.add(
            Message(
                workspace_id=self.workspace_id,
                session_id=session_id,
                parent_message_id=payload.parent_message_id,
                role="user",
                version=1,
                status="completed",
                content=payload.content,
                created_at=generation_started_at,
                parts=user_parts,
                provider_trace=user_provider_trace,
            )
        )
        user_version = self.chat.message_versions.add(
            MessageVersion(
                workspace_id=self.workspace_id,
                message_id=user_message.id,
                version=1,
                status="completed",
                provider_trace=self.chat._turn_origin_trace(),
            )
        )
        self.chat.message_parts.add(
            MessagePartRecord(
                id=user_part_id,
                workspace_id=self.workspace_id,
                message_version_id=user_version.id,
                ordinal=0,
                part_type=user_part_type,
                status="completed",
                content=payload.content,
                data=user_part_data,
            )
        )
        for ordinal, snapshot in enumerate(user_context_snapshots, start=1):
            self.chat.message_parts.add(
                MessagePartRecord(
                    id=snapshot["id"],
                    workspace_id=self.workspace_id,
                    message_version_id=user_version.id,
                    ordinal=ordinal,
                    part_type=snapshot["type"],
                    status="completed",
                    content=snapshot["content"] or "",
                    data=snapshot["data"] or {},
                )
            )
        for file_id in dict.fromkeys(payload.file_ids):
            FileReferenceService(self.db, self.workspace_id).add(
                file_id,
                FileReferenceCreate(
                    target_type="message",
                    target_id=user_message.id,
                    relation="chat_context",
                ),
            )
        if payload.document_selection is not None and selection_source is not None:
            raw_locator = selection_source.get("locator")
            verified_locator = (
                raw_locator
                if isinstance(raw_locator, str) and selection_status == "verified"
                else ""
            )
            FileReferenceService(self.db, self.workspace_id).add(
                payload.document_selection.file_id,
                FileReferenceCreate(
                    target_type="message",
                    target_id=user_message.id,
                    relation="chat_selection",
                    locator=verified_locator,
                    metadata={
                        "document_revision_id": (
                            payload.document_selection.document_revision_id
                        ),
                        "chunk_id": payload.document_selection.chunk_id,
                        "selected_text_hash": (
                            payload.document_selection.selected_text_hash.lower()
                        ),
                        "selection_status": selection_status,
                        "retrieval_trace_id": selection_source.get("retrieval_trace_id"),
                    },
                ),
            )
        self.db.flush()

        provider_trace = self._initial_provider_trace(
            payload=payload,
            generation_started_at=generation_started_at,
            attached_files=attached_files,
        )
        session.model_snapshot = {
            "provider_id": self.model_provider.provider_id,
            "provider_type": ACP_PROVIDER_TYPE,
            "model_id": self.model_provider.model_id,
            "thinking_mode": getattr(self.model_provider, "thinking_mode", "off"),
            "actual_reasoning_effort": getattr(
                self.model_provider, "actual_reasoning_effort", None
            ),
            "agent_mode": bool(getattr(payload, "agent_mode", True)),
            "search_route": provider_trace["search_route"],
            "web_search": bool(provider_trace["web_search"]),
            "generation_mode": getattr(payload, "generation_mode", "text"),
            "require_stream_svg": payload.require_stream_svg,
        }

        acknowledgement = MessagePart(
            id=str(uuid4()),
            type="acknowledgement",
            status="pending",
            content="正在思考",
        )
        text_part_id = str(uuid4())
        assistant_message = self.chat.messages.add(
            Message(
                workspace_id=self.workspace_id,
                session_id=session_id,
                parent_message_id=user_message.id,
                role="assistant",
                version=1,
                status="streaming",
                content="",
                parts=[
                    acknowledgement.model_dump(mode="json"),
                    self.chat._part_snapshot(text_part_id, "text", "pending", ""),
                ],
                provider_trace=provider_trace,
            )
        )
        assistant_version = self.chat.message_versions.add(
            MessageVersion(
                workspace_id=self.workspace_id,
                message_id=assistant_message.id,
                version=1,
                status="streaming",
                provider_trace=provider_trace,
            )
        )
        self.db.add(
            MessageControl(
                workspace_id=self.workspace_id,
                message_version_id=assistant_version.id,
            )
        )
        submission: MessageSubmission | None = None
        if key_hash:
            submission = self.chat.submissions.add(
                MessageSubmission(
                    workspace_id=self.workspace_id,
                    session_id=session_id,
                    idempotency_key_hash=key_hash,
                    request_hash=request_hash,
                    user_message_id=user_message.id,
                    assistant_message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    status="streaming",
                )
            )
        MasteryService(
            self.db,
            self.workspace_id,
            self.actor_id,
        ).record_message(
            message_id=user_message.id,
            session_id=session_id,
            node_ids=payload.node_ids,
        )

        web_search_enabled, effective_search_route, allowed_domains = (
            self._resolve_search_settings(payload)
        )
        memory_enabled = self._resolve_memory_enabled(session_id, payload.content)
        information_context = self._resolve_information_context(payload)

        yield from self._execute_acp_turn(
            session=session,
            user_message=user_message,
            assistant_message=assistant_message,
            assistant_version=assistant_version,
            acknowledgement=acknowledgement,
            text_part_id=text_part_id,
            submission=submission,
            user_text=effective_user_text,
            node_ids=list(payload.node_ids),
            attached_files=attached_files,
            provider_trace=provider_trace,
            generation_started_monotonic=generation_started_monotonic,
            thinking_mode=payload.thinking_mode or getattr(self.model_provider, "thinking_mode", None),
            emit_accepted=True,
            web_search_enabled=web_search_enabled,
            search_route=effective_search_route,
            allowed_domains=allowed_domains,
            memory_enabled=memory_enabled,
            information_context=information_context,
            goal_mode=bool(getattr(payload, "goal_mode", False)),
            message_kind=getattr(payload, "message_kind", None),
            extra_turn_context=extra_turn_context,
            require_stream_svg=bool(getattr(payload, "require_stream_svg", False)),
        )

    def retry_message(
        self,
        session_id: str,
        message_id: str,
        payload: MessageRetryRequest | None = None,
    ) -> Iterable[str]:
        session_stream_lock = _get_session_stream_lock(session_id)
        waited = False
        if not session_stream_lock.acquire(blocking=False):
            waited = True
            if self.db.in_transaction():
                self.db.rollback()
            session_stream_lock.acquire()
        try:
            if waited:
                self.db.expire_all()
            yield from self._retry_message_locked(session_id, message_id, payload)
        finally:
            session_stream_lock.release()

    def _retry_message_locked(
        self,
        session_id: str,
        message_id: str,
        payload: MessageRetryRequest | None = None,
    ) -> Iterable[str]:
        retry_payload = payload or MessageRetryRequest()
        session = self.chat.sessions.require(session_id, "session")
        if session.status == "closed":
            raise AppError(409, "session_closed", "Closed sessions cannot retry messages")
        message = self.chat.messages.require(message_id, "message")
        if message.session_id != session.id or message.role != "assistant":
            raise AppError(
                404,
                "assistant_message_not_found",
                "Retry target must be an assistant message in this session",
            )
        previous = self.chat._latest_version(message.id)
        parent = self.chat.messages.require(
            message.parent_message_id or "",
            "parent user message",
        )
        node_ids, file_ids = self.chat._retry_learning_context_ids(message, parent)
        attached_files = self.chat._attached_files(file_ids)
        generation_started_at = utc_now()
        generation_started_monotonic = time.monotonic()

        prev_trace = dict(message.provider_trace or {})
        resolved_web_search = (
            bool(retry_payload.web_search)
            if retry_payload.web_search is not None
            else bool(prev_trace.get("web_search", False))
        )
        provider_caps = getattr(self.model_provider, "capabilities", None)
        default_retry_route = (
            "model_native"
            if isinstance(provider_caps, dict)
            and provider_caps.get("hosted_web_search") is True
            else "external"
        )
        resolved_search_route = (
            retry_payload.search_route
            or prev_trace.get("search_route")
            or (default_retry_route if resolved_web_search else "disabled")
        )
        resolved_allowed_domains = (
            list(retry_payload.allowed_domains)
            if retry_payload.allowed_domains is not None
            else []
        )

        retry_req = MessageCreateRequest(
            content=parent.content,
            node_ids=node_ids,
            file_ids=file_ids,
            agent_mode=True if retry_payload.agent_mode is None else bool(retry_payload.agent_mode),
            thinking_mode=retry_payload.thinking_mode,
            web_search=resolved_web_search,
            search_route=resolved_search_route,
            allowed_domains=resolved_allowed_domains,
            client_location=retry_payload.client_location,
        )
        provider_trace = self._initial_provider_trace(
            payload=retry_req,
            generation_started_at=generation_started_at,
            attached_files=attached_files,
        )
        next_version_number = (previous.version if previous is not None else message.version) + 1
        acknowledgement = MessagePart(
            id=str(uuid4()),
            type="acknowledgement",
            status="pending",
            content="正在思考",
        )
        text_part_id = str(uuid4())
        message.version = next_version_number
        message.status = "streaming"
        message.content = ""
        message.provider_trace = provider_trace
        assistant_version = self.chat.message_versions.add(
            MessageVersion(
                workspace_id=self.workspace_id,
                message_id=message.id,
                version=next_version_number,
                status="streaming",
                provider_trace=provider_trace,
            )
        )
        self.db.add(
            MessageControl(
                workspace_id=self.workspace_id,
                message_version_id=assistant_version.id,
            )
        )

        # Invalidate any cached ACP subprocess so retry never sees the discarded answer in its context.
        self._reset_session(session_id)

        web_search_enabled, effective_search_route, allowed_domains = (
            self._resolve_search_settings(retry_req)
        )
        memory_enabled = self._resolve_memory_enabled(session_id, parent.content)
        information_context = self._resolve_information_context(retry_req)

        yield from self._execute_acp_turn(
            session=session,
            user_message=parent,
            assistant_message=message,
            assistant_version=assistant_version,
            acknowledgement=acknowledgement,
            text_part_id=text_part_id,
            submission=None,
            user_text=parent.content,
            node_ids=node_ids,
            attached_files=attached_files,
            provider_trace=provider_trace,
            generation_started_monotonic=generation_started_monotonic,
            thinking_mode=retry_payload.thinking_mode
            or getattr(self.model_provider, "thinking_mode", None),
            emit_accepted=False,
            web_search_enabled=web_search_enabled,
            search_route=effective_search_route,
            allowed_domains=allowed_domains,
            memory_enabled=memory_enabled,
            information_context=information_context,
            goal_mode=bool(prev_trace.get("goal_mode", False)),
            message_kind=None,
            history_before_message_id=parent.id,
            require_stream_svg=bool(
                retry_payload.require_stream_svg
                if retry_payload.require_stream_svg is not None
                else prev_trace.get("require_stream_svg") is True
            ),
        )

    def resume_fetch_generation(self, request_id: str) -> dict[str, str]:
        """Resume a paused fetch authorization turn through the full ACP runtime."""
        request = self.db.scalar(
            select(FetchAuthorizationRequest).where(
                FetchAuthorizationRequest.id == request_id,
                FetchAuthorizationRequest.workspace_id == self.workspace_id,
            )
        )
        if request is None or request.status != "approved":
            raise AppError(
                409,
                "fetch_authorization_not_approved",
                "网页抓取授权尚未批准，无法恢复。",
            )
        if request.assistant_message_id is None or not request.resume_payload:
            raise AppError(
                409,
                "fetch_authorization_not_resumable",
                "该授权不在服务端恢复流程内。",
            )
        payload = MessageCreateRequest.model_validate(
            request.resume_payload["request"]
        )
        session_id = request.chat_session_id
        session = self.chat.sessions.require(session_id, "session")
        plan, _ = self.chat._fetch_gate_plan(session_id, payload)
        if plan != "mixed":
            raise AppError(
                409,
                "fetch_authorization_not_satisfied",
                "该网址仍不在授权范围内，无法恢复。",
            )
        source_results, source_context, fetch_entries = (
            self.chat._run_mixed_fetch_search(
                session_id, payload, self.chat._explicit_urls(payload.content)
            )
        )
        assistant_message = self.db.get(Message, request.assistant_message_id)
        if (
            assistant_message is None
            or assistant_message.workspace_id != self.workspace_id
            or assistant_message.session_id != session_id
        ):
            raise AppError(
                404,
                "pending_assistant_message_not_found",
                "等待授权的消息已不存在。",
            )
        assistant_version = self.chat._latest_version(assistant_message.id)
        user_message = self.chat.messages.require(
            request.user_message_id or "", "parent user message"
        )

        # Remove the pending fetch authorization card part cleanly (FK-safe).
        pending_auth_part = self.db.scalar(
            select(MessagePartRecord).where(
                MessagePartRecord.workspace_id == self.workspace_id,
                MessagePartRecord.message_version_id == assistant_version.id,
                MessagePartRecord.part_type == "fetch_authorization",
            )
        )
        if pending_auth_part is not None:
            self.db.execute(
                delete(MessageStreamEvent).where(
                    MessageStreamEvent.workspace_id == self.workspace_id,
                    MessageStreamEvent.message_version_id == assistant_version.id,
                    MessageStreamEvent.part_id == pending_auth_part.id,
                )
            )
            self.db.delete(pending_auth_part)
            self.db.flush()

        submission = None
        if request.resume_payload.get("key_hash"):
            submission = self.chat._submission_for_key(
                session_id, request.resume_payload["key_hash"]
            )

        attached_files = self.chat._attached_files(payload.file_ids)
        generation_started_at = utc_now()
        generation_started_monotonic = time.monotonic()
        provider_trace = {
            **self._initial_provider_trace(
                payload=payload,
                generation_started_at=generation_started_at,
                attached_files=attached_files,
            ),
            "resumed_from_fetch_authorization": True,
        }
        web_search_enabled, effective_search_route, allowed_domains = (
            self._resolve_search_settings(payload)
        )
        if request.hostname and request.hostname.casefold() not in allowed_domains:
            allowed_domains.append(request.hostname.casefold())
        all_sources = [*source_results, *fetch_entries]
        extra_context = (
            "用户已批准网页抓取授权，以下为已获取的授权网页与检索内容，请基于这些真实内容继续回答（如有需要可继续调用 lg_* 工具）：\n"
            f"{source_context}"
            if source_context
            else f"用户已批准访问 {request.requested_url or request.hostname}，请继续完成回答。"
        )
        acknowledgement = MessagePart(
            id=str(uuid4()),
            type="acknowledgement",
            status="completed",
            content="已获网页抓取授权，继续生成",
        )
        for _ in self._execute_acp_turn(
            session=session,
            user_message=user_message,
            assistant_message=assistant_message,
            assistant_version=assistant_version,
            acknowledgement=acknowledgement,
            text_part_id=str(uuid4()),
            submission=submission,
            user_text=payload.content,
            node_ids=list(payload.node_ids),
            attached_files=attached_files,
            provider_trace=provider_trace,
            generation_started_monotonic=generation_started_monotonic,
            thinking_mode=payload.thinking_mode
            or getattr(self.model_provider, "thinking_mode", None),
            emit_accepted=False,
            web_search_enabled=web_search_enabled or True,
            search_route=(
                effective_search_route
                if effective_search_route != "disabled"
                else "external"
            ),
            allowed_domains=allowed_domains,
            memory_enabled=self._resolve_memory_enabled(session_id, payload.content),
            information_context=self._resolve_information_context(payload),
            goal_mode=bool(getattr(payload, "goal_mode", False)),
            message_kind=getattr(payload, "message_kind", None),
            extra_turn_context=extra_context,
            initial_sources=all_sources,
            resume_from_existing_version=True,
        ):
            pass
        return {"status": "completed", "assistant_message_id": assistant_message.id}

    def resume_egress_generation(self, request_id: str) -> dict[str, str]:
        """Resume a suspended egress authorization turn through the full ACP runtime."""
        request = self.db.scalar(
            select(EgressAuthorizationRequest).where(
                EgressAuthorizationRequest.id == request_id,
                EgressAuthorizationRequest.workspace_id == self.workspace_id,
            )
        )
        if request is None or request.status != "approved":
            raise AppError(
                409,
                "egress_authorization_not_approved",
                "沙箱出站授权尚未批准，无法恢复。",
            )
        resume_payload = request.resume_payload
        if not isinstance(resume_payload, dict):
            raise AppError(
                409,
                "egress_authorization_not_resumable",
                "该授权不在服务端恢复流程内。",
            )
        assistant_message_id = request.assistant_message_id
        if not assistant_message_id:
            raise AppError(
                409,
                "egress_authorization_not_resumable",
                "该授权缺少待恢复的消息上下文。",
            )
        assistant_message = self.db.get(Message, assistant_message_id)
        if (
            assistant_message is None
            or assistant_message.workspace_id != self.workspace_id
        ):
            raise AppError(
                404,
                "pending_assistant_message_not_found",
                "等待授权的消息已不存在。",
            )
        session_id = request.chat_session_id
        if not session_id or assistant_message.session_id != session_id:
            raise AppError(
                409,
                "egress_authorization_session_mismatch",
                "授权与会话不匹配。",
            )
        session = self.chat.sessions.require(session_id, "session")
        assistant_version = self.chat._latest_version(assistant_message.id)
        user_message = (
            self.db.get(Message, assistant_message.parent_message_id)
            if assistant_message.parent_message_id
            else None
        ) or assistant_message

        decision = resume_payload.get("decision") or request.decision or "allow_once"
        tool_result = json.dumps(
            {
                "hostname": request.hostname,
                "decision": decision,
                "authorized": True,
                "message": (
                    f"沙箱出站访问主机 {request.hostname} 已获授权，"
                    "可以继续执行需要该主机的命令。"
                ),
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )

        pending_auth_part = self.db.scalar(
            select(MessagePartRecord).where(
                MessagePartRecord.workspace_id == self.workspace_id,
                MessagePartRecord.message_version_id == assistant_version.id,
                MessagePartRecord.part_type == "egress_authorization",
            )
        )
        if pending_auth_part is not None:
            self.db.execute(
                delete(MessageStreamEvent).where(
                    MessageStreamEvent.workspace_id == self.workspace_id,
                    MessageStreamEvent.message_version_id == assistant_version.id,
                    MessageStreamEvent.part_id == pending_auth_part.id,
                )
            )
            self.db.delete(pending_auth_part)
            self.db.flush()

        allowed_domains = [
            str(d).strip().casefold()
            for d in (resume_payload.get("allowed_domains") or [])
            if isinstance(d, str) and str(d).strip()
        ]
        if request.hostname and request.hostname.casefold() not in allowed_domains:
            allowed_domains.append(request.hostname.casefold())

        req_stub = MessageCreateRequest(
            content=user_message.content or "继续执行已获出站授权的任务",
            agent_mode=True,
            web_search=True,
            search_route="external",
            allowed_domains=allowed_domains,
        )
        generation_started_at = utc_now()
        generation_started_monotonic = time.monotonic()
        provider_trace = {
            **self._initial_provider_trace(
                payload=req_stub,
                generation_started_at=generation_started_at,
                attached_files=[],
            ),
            "resumed_from_egress_authorization": True,
        }
        extra_context = (
            "上一次工具调用因沙箱出站授权挂起。用户已批准。\n"
            f"工具结果：{tool_result}\n"
            "请继续使用 lg_sandbox / lg_desktop_exec / lg_web_fetch 等工具完成用户的原始请求。"
        )
        acknowledgement = MessagePart(
            id=str(uuid4()),
            type="acknowledgement",
            status="completed",
            content="已获出站授权，继续执行",
        )
        for _ in self._execute_acp_turn(
            session=session,
            user_message=user_message,
            assistant_message=assistant_message,
            assistant_version=assistant_version,
            acknowledgement=acknowledgement,
            text_part_id=str(uuid4()),
            submission=None,
            user_text=user_message.content or "继续执行已获授权的沙箱任务",
            node_ids=[],
            attached_files=[],
            provider_trace=provider_trace,
            generation_started_monotonic=generation_started_monotonic,
            thinking_mode=getattr(self.model_provider, "thinking_mode", None),
            emit_accepted=False,
            web_search_enabled=True,
            search_route="external",
            allowed_domains=allowed_domains,
            memory_enabled=True,
            information_context=None,
            goal_mode=False,
            message_kind=None,
            extra_turn_context=extra_context,
            initial_sources=[],
            resume_from_existing_version=True,
        ):
            pass
        return {"status": "completed", "assistant_message_id": assistant_message.id}

    def _initial_provider_trace(
        self,
        *,
        payload: MessageCreateRequest,
        generation_started_at: Any,
        attached_files: list[FileRecord],
    ) -> dict[str, Any]:
        web_search_enabled, effective_search_route, _ = self._resolve_search_settings(
            payload
        )
        return {
            "provider_id": self.model_provider.provider_id,
            "provider_type": ACP_PROVIDER_TYPE,
            "model_id": self.model_provider.model_id,
            "remote_capability": True,
            "attempts": 1,
            "usage_is_estimate": False,
            "cost_amount": None,
            "currency": None,
            "thinking_mode": getattr(self.model_provider, "thinking_mode", "off"),
            "actual_reasoning_effort": getattr(
                self.model_provider, "actual_reasoning_effort", None
            ),
            "search_route": effective_search_route,
            "agent_mode": bool(payload.agent_mode),
            "require_stream_svg": bool(payload.require_stream_svg),
            "web_search": web_search_enabled,
            "goal_mode": bool(payload.goal_mode),
            "generation_started_at": generation_started_at.isoformat(),
            "multimodal_image_file_ids": [
                file.id for file in attached_files if self.chat._is_multimodal_image(file)
            ],
            "acp_runtime": True,
        }

    def _execute_acp_turn(
        self,
        *,
        session: ChatSession,
        user_message: Message,
        assistant_message: Message,
        assistant_version: MessageVersion,
        acknowledgement: MessagePart,
        text_part_id: str,
        submission: MessageSubmission | None,
        user_text: str,
        node_ids: list[str],
        attached_files: list[FileRecord],
        provider_trace: dict[str, Any],
        generation_started_monotonic: float,
        thinking_mode: str | None,
        emit_accepted: bool = True,
        web_search_enabled: bool = False,
        search_route: str = "disabled",
        allowed_domains: list[str] | None = None,
        memory_enabled: bool = True,
        information_context: dict[str, Any] | None = None,
        goal_mode: bool = False,
        message_kind: str | None = None,
        extra_turn_context: str = "",
        initial_sources: list[dict[str, Any]] | None = None,
        resume_from_existing_version: bool = False,
        history_before_message_id: str | None = None,
        require_stream_svg: bool = False,
    ) -> Iterator[str]:
        session_id = session.id
        resolved_domains = list(allowed_domains or [])
        self.chat._rich_media_enabled = bool(web_search_enabled)
        self.chat._rich_media_domains = list(resolved_domains)

        initial_events = []
        if resume_from_existing_version:
            existing_ctrl = self.db.scalar(
                select(MessageControl).where(
                    MessageControl.message_version_id == assistant_version.id
                )
            )
            if existing_ctrl is None:
                self.db.add(
                    MessageControl(
                        workspace_id=self.workspace_id,
                        message_version_id=assistant_version.id,
                        cancel_requested=False,
                    )
                )
            elif existing_ctrl.cancel_requested:
                existing_ctrl.cancel_requested = False
            max_existing_ord = self.db.scalar(
                select(func.max(MessagePartRecord.ordinal)).where(
                    MessagePartRecord.workspace_id == self.workspace_id,
                    MessagePartRecord.message_version_id == assistant_version.id,
                )
            )
            next_ordinal = 0 if max_existing_ord is None else int(max_existing_ord) + 1
            max_existing_seq = self.db.scalar(
                select(func.max(MessageStreamEvent.sequence)).where(
                    MessageStreamEvent.workspace_id == self.workspace_id,
                    MessageStreamEvent.message_version_id == assistant_version.id,
                )
            )
            sequence = (int(max_existing_seq) if max_existing_seq is not None else 0) + 1
            text_record = self.chat.message_parts.add(
                MessagePartRecord(
                    id=text_part_id,
                    workspace_id=self.workspace_id,
                    message_version_id=assistant_version.id,
                    ordinal=next_ordinal,
                    part_type="text",
                    status="pending",
                    content="",
                    data={},
                )
            )
            streamed_parts: list[MessagePartRecord] = []
            next_stream_part_ordinal = text_record.ordinal + 1
        else:
            acknowledgement_record = self.chat.message_parts.add(
                MessagePartRecord(
                    id=acknowledgement.id,
                    workspace_id=self.workspace_id,
                    message_version_id=assistant_version.id,
                    ordinal=0,
                    part_type=acknowledgement.type,
                    status="pending",
                    content=acknowledgement.content or "",
                )
            )
            next_ordinal = 1
            for file_rec in attached_files:
                self.chat.message_parts.add(
                    MessagePartRecord(
                        workspace_id=self.workspace_id,
                        message_version_id=assistant_version.id,
                        ordinal=next_ordinal,
                        part_type="attachment",
                        status="completed",
                        content=file_rec.original_name,
                        data={
                            "file_id": file_rec.id,
                            "filename": file_rec.original_name,
                            "mime_type": file_rec.mime_type,
                            "parse_status": file_rec.parse_status,
                            "relation": "context_reference",
                        },
                    )
                )
                next_ordinal += 1

            text_record = self.chat.message_parts.add(
                MessagePartRecord(
                    id=text_part_id,
                    workspace_id=self.workspace_id,
                    message_version_id=assistant_version.id,
                    ordinal=next_ordinal,
                    part_type="text",
                    status="pending",
                    content="",
                    data={},
                )
            )
            streamed_parts = []
            next_stream_part_ordinal = text_record.ordinal + 1
            sequence = 1

            # Emit initial message.accepted (new turn), message.started, acknowledgement started/completed, text started.
            if emit_accepted:
                initial_events.append(
                    self.chat._append_event(
                        session_id=session_id,
                        message_id=assistant_message.id,
                        message_version_id=assistant_version.id,
                        part_id=None,
                        sequence=sequence,
                        event_type="message.accepted",
                        payload={"status": "accepted", "user_message_id": user_message.id},
                    )
                )
                sequence += 1
            initial_events.append(
                self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=None,
                    sequence=sequence,
                    event_type="message.started",
                    payload={"status": "streaming", "user_message_id": user_message.id},
                )
            )
            sequence += 1
            initial_events.append(
                self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=acknowledgement_record.id,
                    sequence=sequence,
                    event_type="part.started",
                    payload={"part": acknowledgement.model_dump(mode="json")},
                )
            )
            sequence += 1
            acknowledgement_completed = acknowledgement.model_copy(
                update={"status": "completed"}
            )
            acknowledgement_record.status = "completed"
            initial_events.append(
                self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=acknowledgement_record.id,
                    sequence=sequence,
                    event_type="part.completed",
                    payload={"part": acknowledgement_completed.model_dump(mode="json")},
                )
            )
            sequence += 1
            initial_events.append(
                self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=text_record.id,
                    sequence=sequence,
                    event_type="part.started",
                    payload={
                        "part": self.chat._part_snapshot(
                            text_record.id,
                            "text",
                            "pending",
                            "",
                            text_record.data,
                            sequence=text_record.ordinal,
                        )
                    },
                )
            )
            sequence += 1

        # Build dynamic system prompt, context summary, watermark, and images BEFORE committing & releasing SQLite write lock.
        system_prompt = self._build_acp_system_prompt(
            session_id=session_id,
            user_text=user_text,
            node_ids=node_ids,
            file_ids=[f.id for f in attached_files],
            goal_mode=goal_mode,
            web_search_enabled=web_search_enabled,
            search_route=search_route,
            allowed_domains=resolved_domains,
            message_kind=message_kind,
            require_stream_svg=require_stream_svg,
        )
        expected_synced_message_id, expected_synced_version_id = (
            self._compute_timeline_watermark(
                session_id,
                exclude_message_ids={user_message.id, assistant_message.id},
                before_message_id=history_before_message_id,
            )
        )
        # Compute attached ZIP manifests AT MOST ONCE per turn to prevent duplicate 50-line injections.
        precomputed_zip_manifests: dict[str, str] = {}
        if attached_files:
            from app.core.config import get_settings
            from app.providers.storage_factory import object_storage_provider
            from app.services.zip_archive import (
                format_zip_manifest_for_prompt,
                is_zip_filename,
            )

            zip_files = [
                f for f in attached_files[:6] if is_zip_filename(f.original_name, f.mime_type)
            ]
            if zip_files:
                resolved_settings = getattr(self.chat, "settings", None) or get_settings()
                storage = object_storage_provider(self.db, self.workspace_id, resolved_settings)
                for zf_rec in zip_files:
                    precomputed_zip_manifests[zf_rec.id] = format_zip_manifest_for_prompt(storage, zf_rec)

        context_summary = self._build_session_context_summary(
            session,
            node_ids=node_ids,
            attached_files=attached_files,
            exclude_message_ids={user_message.id, assistant_message.id},
            before_message_id=history_before_message_id,
            precomputed_zip_manifests=precomputed_zip_manifests,
        )
        turn_hint_lines: list[str] = []
        if node_ids:
            selected_nodes = list(
                self.db.scalars(
                    select(GraphNode).where(
                        GraphNode.workspace_id == self.workspace_id,
                        GraphNode.id.in_(node_ids),
                    )
                )
            )
            nodes_by_id = {n.id: n for n in selected_nodes}
            node_summaries: list[str] = []
            for nid in node_ids[:12]:
                node = nodes_by_id.get(nid)
                if node is not None:
                    desc = (node.description or "").strip()
                    if len(desc) > 120:
                        desc = desc[:120] + "…"
                    node_summaries.append(
                        f"{node.label} (id={node.id}"
                        + (f", 说明: {desc}" if desc else "")
                        + ")"
                    )
                else:
                    node_summaries.append(f"(id={nid})")
            turn_hint_lines.append(f"选中节点: {'; '.join(node_summaries)}")
        if attached_files:
            turn_hint_lines.append(
                "附带文件: "
                + ", ".join(f"{f.original_name} ({f.id})" for f in attached_files)
            )
            for zf_rec in attached_files[:6]:
                manifest_text = precomputed_zip_manifests.get(zf_rec.id)
                if manifest_text:
                    turn_hint_lines.append(manifest_text)
        if web_search_enabled and search_route != "disabled":
            if search_route in {"model_native", "auto"}:
                turn_hint_lines.append(
                    f"本轮联网搜索已开启（search_route={search_route}）：请直接调用内置 search_web 工具查询最新资料并附来源引用（也可按需配合 lg_web_search / lg_web_fetch）。"
                )
            else:
                turn_hint_lines.append(
                    f"本轮联网搜索已开启（search_route={search_route}）：可使用 lg_web_search / lg_web_fetch / lg_browser_read / lg_paper_search 等工具检索并附来源引用。"
                )
        else:
            turn_hint_lines.append(
                "本轮联网搜索已关闭（web_search=false）：请勿调用联网搜索工具（包括 search_web 与 lg_web_search），基于工作区资料与已有知识回答。"
            )
        if require_stream_svg:
            turn_hint_lines.append(REQUIRED_STREAM_SVG_PROMPT)
        if message_kind == "subapp_event":
            turn_hint_lines.append(
                "双向子应用事件回流：请使用 lg_subapp(action='observe') 与 lg_subapp(action='patch_state') 处理。"
            )
        if extra_turn_context:
            turn_hint_lines.append(extra_turn_context)
        turn_hint = "\n".join(turn_hint_lines)
        if extra_turn_context and context_summary:
            context_summary = f"{context_summary}\n\n{extra_turn_context}"
        elif extra_turn_context:
            context_summary = extra_turn_context
        image_blocks = self._build_image_blocks(attached_files)

        quote = self.chat.billing.preflight_model_call(
            provider_id=self.model_provider.provider_id,
            model_id=self.model_provider.model_id,
            feature="chat.stream",
            estimated_input_tokens=max(
                1, (len(user_text) + len(context_summary) + 3) // 4
            ),
            estimated_output_tokens=int(
                getattr(self.model_provider, "max_output_tokens", 0)
            ),
            remote_capability=True,
        )

        source_record: MessagePartRecord | None = None
        accumulated_sources: list[dict[str, Any]] = []
        if initial_sources:
            from app.services.web_evidence import merge_citation_sources

            accumulated_sources = merge_citation_sources([], list(initial_sources))
            if accumulated_sources:
                source_record = self.chat.message_parts.add(
                    MessagePartRecord(
                        workspace_id=self.workspace_id,
                        message_version_id=assistant_version.id,
                        ordinal=next_stream_part_ordinal,
                        part_type="source_list",
                        status="completed",
                        content=f"已获取 {len(accumulated_sources)} 条授权来源。",
                        data={
                            "provider_id": "web_tools",
                            "remote_capability": True,
                            "results": accumulated_sources,
                        },
                    )
                )
                streamed_parts.append(source_record)
                next_stream_part_ordinal += 1
                initial_events.append(
                    self.chat._append_event(
                        session_id=session_id,
                        message_id=assistant_message.id,
                        message_version_id=assistant_version.id,
                        part_id=source_record.id,
                        sequence=sequence,
                        event_type="part.completed",
                        payload={
                            "part": self.chat._part_snapshot(
                                source_record.id,
                                "source_list",
                                "completed",
                                source_record.content,
                                source_record.data,
                                sequence=source_record.ordinal,
                            )
                        },
                    )
                )
                sequence += 1

        # Commit initial rows so the embedded FastMCP server sees user/assistant messages immediately.
        self.db.commit()

        turn_context = TurnContext(
            workspace_id=self.workspace_id,
            actor_id=self.actor_id,
            tenant_id=self.tenant_id,
            permissions=self.permissions,
            chat_session_id=session_id,
            user_message_id=user_message.id,
            assistant_message_id=assistant_message.id,
            assistant_version_id=assistant_version.id,
            auth_session_id=self._resolve_auth_session_id(),
            web_search_enabled=bool(web_search_enabled),
            search_route=search_route,
            allowed_domains=resolved_domains,
            memory_enabled=bool(memory_enabled),
            information_context=information_context,
            location_resolver=getattr(self.chat, "location_resolver", None),
            session_factory=sessionmaker(
                bind=self.db.get_bind(),
                autoflush=False,
                expire_on_commit=False,
            ),
        )

        def prompt_builder(is_new_session: bool) -> list[TextContentBlock | ImageContentBlock]:
            return self._build_prompt_blocks(
                is_new_session=is_new_session,
                system_prompt=system_prompt,
                user_text=user_text,
                context_summary=context_summary,
                turn_hint=turn_hint,
                image_blocks=image_blocks,
            )

        def cancel_check() -> bool:
            return bool(self.chat._is_version_cancelled(assistant_version.id))

        final_text = ""
        reasoning_record: MessagePartRecord | None = None
        tool_records: dict[str, MessagePartRecord] = {}
        emitted_graph_proposal_ids: set[str] = set()
        usage_totals: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_input_tokens": 0,
            "cache_creation_input_tokens": 0,
            "reasoning_tokens": 0,
        }
        was_cancelled = False
        was_shutdown_interrupted = False
        shutdown_reason = "server_shutdown"
        first_token_ms: int | None = None
        agent_tool_calls = 0
        agent_tool_rounds = 0
        in_tool_round = False
        native_web_tool_used = False
        from app.services.web_evidence import provider_label as _resolve_provider_label

        acp_provider_id = str(getattr(self.model_provider, "provider_id", "") or "antigravity_acp")
        acp_provider_label = _resolve_provider_label(self.model_provider)

        def _mark_first_token() -> None:
            nonlocal first_token_ms
            if first_token_ms is not None:
                return
            first_token_ms = max(
                0,
                int((time.monotonic() - generation_started_monotonic) * 1000),
            )
            provider_trace["first_token_ms"] = first_token_ms

        def _record_tool_invocation() -> None:
            nonlocal agent_tool_calls, agent_tool_rounds, in_tool_round
            agent_tool_calls += 1
            if not in_tool_round:
                agent_tool_rounds += 1
                in_tool_round = True

        def _poll_media(*, finish: bool = False) -> Iterator[str]:
            nonlocal sequence
            poller = getattr(self.chat, "_poll_rich_media_parts", None)
            if not callable(poller):
                return
            for media_ev in poller(
                session_id=session_id,
                message_id=assistant_message.id,
                version_id=assistant_version.id,
                sequence_start=sequence,
                finish=finish,
            ):
                sequence += 1
                yield media_ev

        def _complete_reasoning_if_open() -> Iterator[str]:
            nonlocal reasoning_record, sequence
            if reasoning_record is not None and reasoning_record.status == "streaming":
                reasoning_record.status = "completed"
                ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=reasoning_record.id,
                    sequence=sequence,
                    event_type="part.completed",
                    payload={
                        "part": self.chat._part_snapshot(
                            reasoning_record.id,
                            reasoning_record.part_type,
                            "completed",
                            reasoning_record.content,
                            reasoning_record.data,
                            sequence=reasoning_record.ordinal,
                        )
                    },
                )
                sequence += 1
                self.db.commit()
                yield self.chat._encode_event(ev)
                reasoning_record = None

        def _sync_next_ordinal() -> None:
            nonlocal next_stream_part_ordinal
            if streamed_parts:
                next_stream_part_ordinal = max(
                    next_stream_part_ordinal,
                    max(int(p.ordinal) for p in streamed_parts) + 1,
                )

        def _merge_and_emit_sources(
            incoming_sources: list[dict[str, Any]],
            *,
            provider_id: str = "web_tools",
        ) -> list[str]:
            nonlocal source_record, accumulated_sources, sequence, next_stream_part_ordinal
            if not incoming_sources:
                return []
            from app.services.web_evidence import align_tool_sources, merge_citation_sources

            _, aligned = align_tool_sources("{}", incoming_sources, accumulated_sources)
            merged_sources = merge_citation_sources(
                accumulated_sources, aligned or incoming_sources
            )
            if not merged_sources:
                return []
            accumulated_sources = merged_sources
            if source_record is None:
                source_record = self.chat.message_parts.add(
                    MessagePartRecord(
                        workspace_id=self.workspace_id,
                        message_version_id=assistant_version.id,
                        ordinal=next_stream_part_ordinal,
                        part_type="source_list",
                        status="completed",
                        content=f"Agent 已检索 {len(merged_sources)} 条来源线索。",
                        data={
                            "provider_id": provider_id,
                            "remote_capability": True,
                            "results": merged_sources,
                        },
                    )
                )
                streamed_parts.append(source_record)
                next_stream_part_ordinal += 1
            else:
                source_record.content = f"Agent 已检索 {len(merged_sources)} 条来源线索。"
                source_record.data = {
                    **(source_record.data or {}),
                    "results": merged_sources,
                }
            source_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=source_record.id,
                sequence=sequence,
                event_type="part.completed",
                payload={
                    "part": self.chat._part_snapshot(
                        source_record.id,
                        "source_list",
                        "completed",
                        source_record.content,
                        source_record.data,
                        sequence=source_record.ordinal,
                    )
                },
            )
            sequence += 1
            return [self.chat._encode_event(source_ev)]

        def _emit_side_effect(effect: dict[str, Any]) -> Iterator[str]:
            nonlocal sequence, next_stream_part_ordinal
            ack = effect.get("_ack")
            emitted_chunks: list[str] = []
            try:
                effect_type = effect.get("type")

                if effect_type == "tool_live_output":
                    chunk = effect.get("chunk")
                    live_tool_name = str(effect.get("tool_name") or "")
                    if isinstance(chunk, dict):
                        output_text = str(chunk.get("output") or "")
                        truncated = bool(chunk.get("truncated", False))
                        latency_ms = int(chunk.get("latency_ms") or 0)
                    else:
                        output_text = str(chunk or "")
                        truncated = False
                        latency_ms = 0
                    if output_text:
                        target_rec = next(
                            (
                                r
                                for r in reversed(list(tool_records.values()))
                                if r.status == "streaming"
                                and (
                                    not live_tool_name
                                    or (r.data or {}).get("tool_name") == live_tool_name
                                )
                            ),
                            None,
                        )
                        if target_rec is None:
                            target_rec = next(
                                (
                                    r
                                    for r in reversed(list(tool_records.values()))
                                    if r.status == "streaming"
                                ),
                                None,
                            )
                        if target_rec is None:
                            target_rec = MessagePartRecord(
                                id=f"live-{uuid4().hex[:12]}",
                                workspace_id=self.workspace_id,
                                message_version_id=assistant_version.id,
                                ordinal=next_stream_part_ordinal,
                                part_type="tool_call",
                                status="streaming",
                                content="",
                                data={"tool_name": live_tool_name or "shell"},
                            )
                        emitted_chunks.append(
                            self.chat._encode_ephemeral_tool_live_output(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                tool_record=target_rec,
                                output=output_text,
                                truncated=truncated,
                                latency_ms=latency_ms,
                            )
                        )
                    if isinstance(ack, threading.Event):
                        ack.set()
                    for item in emitted_chunks:
                        yield item
                    return

                if effect_type == "runtime_tool_effects":
                    raw_meta = effect.get("meta")
                    result_meta = dict(raw_meta) if isinstance(raw_meta, dict) else {}
                    # Defensively strip ephemeral model images so they never touch DB/SSE.
                    result_meta.pop("model_image_parts", None)
                    incoming_sources = [
                        s
                        for s in (effect.get("sources") or [])
                        if isinstance(s, dict)
                    ]

                    self.db.commit()
                    if result_meta.get("graph_change_set_id"):
                        self.db.expire_all()

                    side_events = self.chat._emit_sandbox_side_effect_parts(
                        session_id=session_id,
                        assistant_message_id=assistant_message.id,
                        assistant_version_id=assistant_version.id,
                        result_meta=result_meta,
                        next_ordinal_start=next_stream_part_ordinal,
                        sequence_start=sequence,
                        streamed_parts=streamed_parts,
                    )
                    sequence += len(side_events)
                    _sync_next_ordinal()
                    emitted_chunks.extend(side_events)

                    proposal_id = str(result_meta.get("graph_change_set_id") or "")
                    if proposal_id and proposal_id not in emitted_graph_proposal_ids:
                        emitted_graph_proposal_ids.add(proposal_id)
                        change_set = self.db.get(GraphChangeSet, proposal_id)
                        mode = change_set.mode if change_set is not None else "create"
                        graph_id = change_set.graph_id if change_set is not None else None
                        base_revision = (
                            change_set.base_revision if change_set is not None else 0
                        )
                        bound_part_id = (
                            streamed_parts[-1].id if streamed_parts else None
                        )
                        proposed_ev = self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=bound_part_id,
                            sequence=sequence,
                            event_type="graph.update.proposed",
                            payload={
                                "proposal_id": proposal_id,
                                "mode": mode,
                                "graph_id": graph_id,
                                "base_revision": base_revision,
                                "confirmation_required": True,
                            },
                        )
                        sequence += 1
                        emitted_chunks.append(self.chat._encode_event(proposed_ev))

                    if incoming_sources:
                        src_provider = str(
                            result_meta.get("provider_id") or "web_tools"
                        )
                        emitted_chunks.extend(
                            _merge_and_emit_sources(
                                incoming_sources, provider_id=src_provider
                            )
                        )

                    self.db.commit()
                    if isinstance(ack, threading.Event):
                        ack.set()
                    for item in emitted_chunks:
                        yield item
                    return

                if effect_type == "native_widget":
                    widget = effect.get("native_widget")
                    if isinstance(widget, dict):
                        side_events = self.chat._emit_sandbox_side_effect_parts(
                            session_id=session_id,
                            assistant_message_id=assistant_message.id,
                            assistant_version_id=assistant_version.id,
                            result_meta={"native_widget": widget},
                            next_ordinal_start=next_stream_part_ordinal,
                            sequence_start=sequence,
                            streamed_parts=streamed_parts,
                        )
                        sequence += len(side_events)
                        _sync_next_ordinal()
                        emitted_chunks.extend(side_events)
                        self.db.commit()
                    if isinstance(ack, threading.Event):
                        ack.set()
                    for item in emitted_chunks:
                        yield item
                    return

                if effect_type != "graph_change_set":
                    if isinstance(ack, threading.Event):
                        ack.set()
                    return

                proposal_id = str(effect.get("graph_change_set_id") or "")
                if not proposal_id or proposal_id in emitted_graph_proposal_ids:
                    if isinstance(ack, threading.Event):
                        ack.set()
                    return
                emitted_graph_proposal_ids.add(proposal_id)

                artifact = (
                    effect.get("artifact")
                    if isinstance(effect.get("artifact"), dict)
                    else {}
                )
                component_data = (
                    artifact.get("data")
                    if isinstance(artifact.get("data"), dict)
                    else None
                )
                summary = str(effect.get("summary") or "知识图谱更新提案")
                mode = str(effect.get("mode") or "create")
                graph_id = effect.get("graph_id")
                base_revision = int(effect.get("base_revision") or 0)

                self.db.commit()
                self.db.expire_all()
                change_set = self.db.get(GraphChangeSet, proposal_id)
                graph_change_service = GraphChangeSetService(
                    self.db, self.workspace_id, self.actor_id
                )
                if change_set is not None:
                    mode = change_set.mode
                    graph_id = change_set.graph_id
                    base_revision = change_set.base_revision
                    if component_data is None:
                        component_data = graph_change_service.component_data(change_set)
                    if (
                        isinstance(change_set.proposal, dict)
                        and change_set.proposal.get("summary")
                    ):
                        summary = str(change_set.proposal["summary"])

                component_record = self.chat.message_parts.add(
                    MessagePartRecord(
                        workspace_id=self.workspace_id,
                        message_version_id=assistant_version.id,
                        ordinal=next_stream_part_ordinal,
                        part_type="component",
                        status="completed",
                        content=summary,
                        data=component_data
                        or {"proposal_id": proposal_id, "mode": mode},
                    )
                )
                streamed_parts.append(component_record)
                next_stream_part_ordinal += 1
                if change_set is not None:
                    graph_change_service.bind_component(change_set, component_record)

                started_ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=component_record.id,
                    sequence=sequence,
                    event_type="part.started",
                    payload={
                        "part": self.chat._part_snapshot(
                            component_record.id,
                            "component",
                            "pending",
                            component_record.content,
                            component_record.data,
                            sequence=component_record.ordinal,
                        )
                    },
                )
                sequence += 1
                completed_ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=component_record.id,
                    sequence=sequence,
                    event_type="part.completed",
                    payload={
                        "part": self.chat._part_snapshot(
                            component_record.id,
                            "component",
                            "completed",
                            component_record.content,
                            component_record.data,
                            sequence=component_record.ordinal,
                        )
                    },
                )
                sequence += 1
                proposed_ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=component_record.id,
                    sequence=sequence,
                    event_type="graph.update.proposed",
                    payload={
                        "proposal_id": proposal_id,
                        "mode": mode,
                        "graph_id": graph_id,
                        "base_revision": base_revision,
                        "confirmation_required": True,
                    },
                )
                sequence += 1
                self.db.commit()
                if isinstance(ack, threading.Event):
                    ack.set()
                yield self.chat._encode_event(started_ev)
                yield self.chat._encode_event(completed_ev)
                yield self.chat._encode_event(proposed_ev)
            finally:
                if isinstance(ack, threading.Event):
                    ack.set()

        def _raw_provider_stream() -> Iterator[Any]:
            if self._event_stream_override is not None:
                source_iter = self._event_stream_override(
                    turn_context,
                    prompt_builder(True),
                    self.model_provider.model_id,
                    thinking_mode,
                    cancel_check,
                )
            else:
                pool = self._resolve_pool()
                source_iter = pool.stream_turn(
                    chat_session_id=session_id,
                    turn_context=turn_context,
                    prompt_builder=prompt_builder,
                    model_id=self.model_provider.model_id,
                    thinking_mode=thinking_mode,
                    cancel_check=cancel_check,
                    check_watermark=True,
                    expected_synced_message_id=expected_synced_message_id,
                    expected_synced_version_id=expected_synced_version_id,
                    next_synced_message_id=assistant_message.id,
                    next_synced_version_id=assistant_version.id,
                )
            for item in source_iter:
                item_type = item.get("type")
                if item_type == "text_delta":
                    text_chunk = item.get("text") or ""
                    if text_chunk:
                        yield ProviderStreamEvent("text_delta", content=text_chunk)
                elif item_type == "prompt_completed":
                    yield _ACPWrappedEvent("acp_prompt_completed", item)
                    yield ProviderStreamEvent(
                        "completed",
                        finish_reason=str(item.get("stop_reason") or "stop"),
                    )
                else:
                    yield _ACPWrappedEvent("acp_event", item)

        terminal_event_persisted = False
        try:
            for env in initial_events:
                yield self.chat._encode_event(env)

            for event in rich_events(_raw_provider_stream(), allow_tool_calls=True):
                if cancel_check():
                    was_cancelled = True
                    if self._event_stream_override is None:
                        self._resolve_pool().cancel(session_id)
                    break

                yield from _poll_media(finish=False)

                if isinstance(event, UICommandEvent):
                    _mark_first_token()
                    in_tool_round = False
                    yield from _complete_reasoning_if_open()
                    ui_events = self.chat._apply_inline_ui(
                        event.command,
                        session_id=session_id,
                        message_id=assistant_message.id,
                        version_id=assistant_version.id,
                        streamed_parts=streamed_parts,
                        ordinal=next_stream_part_ordinal,
                        sequence=sequence,
                    )
                    sequence += len(ui_events)
                    next_stream_part_ordinal += len(ui_events)
                    self.db.commit()
                    for ui_ev in ui_events:
                        yield ui_ev
                    continue

                if isinstance(event, ProviderStreamEvent):
                    if event.type == "text_delta" and event.content:
                        _mark_first_token()
                        in_tool_round = False
                        yield from _complete_reasoning_if_open()
                        chunk = event.content
                        if not final_text and text_record.ordinal < next_stream_part_ordinal - 1:
                            text_record.ordinal = next_stream_part_ordinal
                            next_stream_part_ordinal += 1
                        final_text += chunk
                        text_record.status = "streaming"
                        text_record.content = final_text
                        envelope = self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=text_record.id,
                            sequence=sequence,
                            event_type="part.delta",
                            payload={
                                "part": {
                                    "id": text_record.id,
                                    "type": "text",
                                    "status": "streaming",
                                    "content_delta": chunk,
                                    "sequence": text_record.ordinal,
                                    "data": text_record.data or {},
                                }
                            },
                        )
                        sequence += 1
                        yield self.chat._encode_event(envelope)
                    continue

                if isinstance(event, _ACPWrappedEvent):
                    raw = event.payload
                    raw_type = raw.get("type")

                    if raw_type == "error":
                        raise raw["error"]

                    if raw_type == "shutdown_interrupted":
                        was_shutdown_interrupted = True
                        shutdown_reason = str(raw.get("reason") or "server_shutdown")
                        break

                    if raw_type == "cancelled":
                        was_cancelled = True
                        break

                    if raw_type == "thought_delta":
                        chunk = str(raw.get("text") or "")
                        if not chunk:
                            continue
                        _mark_first_token()
                        in_tool_round = False
                        if reasoning_record is None:
                            reasoning_record = self.chat.message_parts.add(
                                MessagePartRecord(
                                    workspace_id=self.workspace_id,
                                    message_version_id=assistant_version.id,
                                    ordinal=next_stream_part_ordinal,
                                    part_type="reasoning_content",
                                    status="streaming",
                                    content="",
                                )
                            )
                            streamed_parts.append(reasoning_record)
                            next_stream_part_ordinal += 1
                            started_ev = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=reasoning_record.id,
                                sequence=sequence,
                                event_type="part.started",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        reasoning_record.id,
                                        "reasoning_content",
                                        "streaming",
                                        "",
                                        {},
                                        sequence=reasoning_record.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            yield self.chat._encode_event(started_ev)
                        reasoning_record.content = (reasoning_record.content or "") + chunk
                        delta_ev = self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=reasoning_record.id,
                            sequence=sequence,
                            event_type="part.delta",
                            payload={
                                "part": {
                                    "id": reasoning_record.id,
                                    "type": "reasoning_content",
                                    "status": "streaming",
                                    "content_delta": chunk,
                                    "sequence": reasoning_record.ordinal,
                                    "data": {},
                                }
                            },
                        )
                        sequence += 1
                        yield self.chat._encode_event(delta_ev)
                        continue

                    if raw_type == "tool_start":
                        yield from _complete_reasoning_if_open()
                        tc_id = str(raw.get("tool_call_id") or uuid4().hex[:12])
                        tool_name, tool_input = _display_tool_name(raw)
                        display_title, sanitized_input = _sanitize_acp_tool_display(
                            tool_name, raw.get("title"), tool_input
                        )
                        if tool_name in _NATIVE_WEB_TOOL_NAMES:
                            native_web_tool_used = True
                        rec = tool_records.get(tc_id)
                        if rec is None:
                            _record_tool_invocation()
                            part_data: dict[str, Any] = {
                                "tool_call_id": tc_id,
                                "tool_name": tool_name,
                                "title": display_title,
                                "input": sanitized_input,
                            }
                            web_act = _build_acp_native_web_activity(
                                tool_name,
                                tc_id,
                                sanitized_input,
                                "streaming",
                                self.model_provider,
                            )
                            if web_act is not None:
                                part_data["native"] = True
                                part_data["web_activity"] = web_act
                            rec = self.chat.message_parts.add(
                                MessagePartRecord(
                                    workspace_id=self.workspace_id,
                                    message_version_id=assistant_version.id,
                                    ordinal=next_stream_part_ordinal,
                                    part_type="tool_call",
                                    status="streaming",
                                    content="",
                                    data=part_data,
                                )
                            )
                            streamed_parts.append(rec)
                            tool_records[tc_id] = rec
                            next_stream_part_ordinal += 1
                            part_started = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="part.started",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        "streaming",
                                        "",
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            tool_started = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="tool.started",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        "streaming",
                                        "",
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            self.db.commit()
                            yield self.chat._encode_event(part_started)
                            yield self.chat._encode_event(tool_started)
                        continue

                    if raw_type == "tool_progress":
                        tc_id = str(raw.get("tool_call_id") or "")
                        rec = tool_records.get(tc_id)
                        status = str(raw.get("status") or "")
                        if rec is None and tc_id:
                            tool_name, tool_input = _display_tool_name(raw)
                            display_title, sanitized_input = _sanitize_acp_tool_display(
                                tool_name, raw.get("title"), tool_input
                            )
                            if tool_name in _NATIVE_WEB_TOOL_NAMES:
                                native_web_tool_used = True
                            _record_tool_invocation()
                            part_data = {
                                "tool_call_id": tc_id,
                                "tool_name": tool_name,
                                "title": display_title,
                                "input": sanitized_input,
                            }
                            web_act = _build_acp_native_web_activity(
                                tool_name,
                                tc_id,
                                sanitized_input,
                                "streaming",
                                self.model_provider,
                            )
                            if web_act is not None:
                                part_data["native"] = True
                                part_data["web_activity"] = web_act
                            rec = self.chat.message_parts.add(
                                MessagePartRecord(
                                    workspace_id=self.workspace_id,
                                    message_version_id=assistant_version.id,
                                    ordinal=next_stream_part_ordinal,
                                    part_type="tool_call",
                                    status="streaming",
                                    content="",
                                    data=part_data,
                                )
                            )
                            streamed_parts.append(rec)
                            tool_records[tc_id] = rec
                            next_stream_part_ordinal += 1
                        if rec is not None and status in {"completed", "failed"}:
                            existing_data = dict(rec.data or {})
                            tool_name = str(existing_data.get("tool_name") or _display_tool_name(raw)[0])
                            if tool_name in _NATIVE_WEB_TOOL_NAMES:
                                native_web_tool_used = True
                            # Always sanitize title & input on tool_progress even when input was already non-empty.
                            raw_in_candidate: dict[str, Any]
                            if raw.get("raw_input") is not None:
                                _tn, parsed_in = _display_tool_name(raw)
                                existing_in = existing_data.get("input")
                                if isinstance(existing_in, dict) and existing_in:
                                    raw_in_candidate = {**existing_in, **parsed_in}
                                else:
                                    raw_in_candidate = parsed_in
                            else:
                                existing_in = existing_data.get("input")
                                raw_in_candidate = dict(existing_in) if isinstance(existing_in, dict) else {}
                            sanitized_title, sanitized_in = _sanitize_acp_tool_display(
                                tool_name,
                                raw.get("title") or existing_data.get("title"),
                                raw_in_candidate,
                            )
                            existing_data["input"] = sanitized_in
                            if sanitized_title:
                                existing_data["title"] = sanitized_title

                            native_sources = _extract_native_web_tool_sources(
                                tool_name,
                                sanitized_title,
                                sanitized_in,
                                raw.get("raw_output"),
                                raw.get("content"),
                                status,
                                provider_id=acp_provider_id,
                                provider_label_text=acp_provider_label,
                                allowed_domains=resolved_domains,
                            )
                            summary_text, resolved_output = _format_tool_completion_summary(
                                tool_name,
                                sanitized_title,
                                sanitized_in,
                                raw.get("raw_output"),
                                raw.get("content"),
                                status,
                                provider_id=acp_provider_id,
                                provider_label_text=acp_provider_label,
                            )
                            summary_text = _sanitize_host_string(summary_text)
                            sanitized_output = _sanitize_internal_agy_value(resolved_output)
                            bounded_output = _truncate_tool_output_payload(
                                sanitized_output,
                                max_bytes=ACP_TOOL_OUTPUT_MAX_BYTES,
                            )
                            web_act = _build_acp_native_web_activity(
                                tool_name,
                                tc_id,
                                sanitized_in,
                                status,
                                self.model_provider,
                            )
                            rec.status = status
                            rec.content = summary_text
                            updated_data: dict[str, Any] = {
                                **existing_data,
                                "status": status,
                                "output": bounded_output,
                            }
                            if web_act is not None:
                                updated_data["native"] = True
                                updated_data["web_activity"] = web_act
                            rec.data = updated_data
                            part_done = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="part.completed" if status == "completed" else "part.failed",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        status,
                                        rec.content,
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            tool_done = self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=rec.id,
                                sequence=sequence,
                                event_type="tool.completed",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        rec.id,
                                        "tool_call",
                                        status,
                                        rec.content,
                                        rec.data,
                                        sequence=rec.ordinal,
                                    )
                                },
                            )
                            sequence += 1
                            source_events: list[str] = []
                            if native_sources:
                                source_events = _merge_and_emit_sources(
                                    native_sources,
                                    provider_id=acp_provider_id,
                                )
                            self.db.commit()
                            yield self.chat._encode_event(part_done)
                            yield self.chat._encode_event(tool_done)
                            for src_ev in source_events:
                                yield src_ev
                        for effect in turn_context.drain_side_effects():
                            yield from _emit_side_effect(effect)
                        continue

                    if raw_type == "side_effect":
                        effect = raw.get("side_effect")
                        if isinstance(effect, dict):
                            yield from _emit_side_effect(effect)
                        continue

                    if raw_type == "usage_update":
                        used = raw.get("used")
                        if isinstance(used, int) and used > 0:
                            provider_trace["context_used_tokens"] = used
                        size = raw.get("size")
                        if isinstance(size, int) and size > 0:
                            provider_trace["context_window_tokens"] = size
                        continue

                    if raw_type == "prompt_completed":
                        stop_reason = raw.get("stop_reason")
                        if stop_reason == "cancelled":
                            was_cancelled = True
                        usage = raw.get("usage")
                        if isinstance(usage, dict):
                            for key in (
                                "input_tokens",
                                "output_tokens",
                                "cached_input_tokens",
                                "cache_creation_input_tokens",
                                "reasoning_tokens",
                            ):
                                usage_totals[key] = max(
                                    usage_totals[key], int(usage.get(key) or 0)
                                )
                        continue

            # Drain any late side effects & finish any pending rich-media image jobs.
            for effect in turn_context.drain_side_effects():
                yield from _emit_side_effect(effect)

            if was_shutdown_interrupted:
                terminal_event_persisted = True
                interrupted_trace = {
                    **provider_trace,
                    "agent_tool_rounds": agent_tool_rounds,
                    "agent_tool_calls": agent_tool_calls,
                    "interrupted_reason": shutdown_reason,
                }
                if first_token_ms is not None:
                    interrupted_trace["first_token_ms"] = first_token_ms
                yield from self._finalize_interrupted(
                    session_id=session_id,
                    assistant_message=assistant_message,
                    assistant_version=assistant_version,
                    submission=submission,
                    streamed_parts=streamed_parts,
                    text_record=text_record,
                    final_text=final_text,
                    provider_trace=interrupted_trace,
                    sequence=sequence,
                    reason=shutdown_reason,
                )
                return

            if was_cancelled:
                terminal_event_persisted = True
                cancelled_trace = {
                    **provider_trace,
                    "agent_tool_rounds": agent_tool_rounds,
                    "agent_tool_calls": agent_tool_calls,
                }
                if first_token_ms is not None:
                    cancelled_trace["first_token_ms"] = first_token_ms
                assistant_message.provider_trace = dict(cancelled_trace)
                assistant_version.provider_trace = dict(cancelled_trace)
                yield from self._finalize_cancelled(
                    session_id=session_id,
                    assistant_message=assistant_message,
                    assistant_version=assistant_version,
                    submission=submission,
                    streamed_parts=streamed_parts,
                    text_record=text_record,
                    final_text=final_text,
                    sequence=sequence,
                )
                return

            yield from _complete_reasoning_if_open()

            # Close any still-streaming tool calls cleanly.
            for rec in tool_records.values():
                if rec.status == "streaming":
                    rec.status = "completed"
                    rec_data = dict(rec.data or {})
                    t_name = str(rec_data.get("tool_name") or "")
                    if t_name in _NATIVE_WEB_TOOL_NAMES:
                        web_act = _build_acp_native_web_activity(
                            t_name,
                            str(rec_data.get("tool_call_id") or rec.id),
                            rec_data.get("input"),
                            "completed",
                            self.model_provider,
                        )
                        if web_act is not None:
                            rec_data["native"] = True
                            rec_data["web_activity"] = web_act
                        rec.data = rec_data
                    rec.content = "工具调用完成"
                    ev = self.chat._append_event(
                        session_id=session_id,
                        message_id=assistant_message.id,
                        message_version_id=assistant_version.id,
                        part_id=rec.id,
                        sequence=sequence,
                        event_type="part.completed",
                        payload={
                            "part": self.chat._part_snapshot(
                                rec.id,
                                "tool_call",
                                "completed",
                                rec.content,
                                rec.data,
                                sequence=rec.ordinal,
                            )
                        },
                    )
                    sequence += 1
                    yield self.chat._encode_event(ev)

            # Fallback citation extraction from final answer links when native web tools ran
            # (e.g. when ACP protocol omitted raw_output on search_web).
            if native_web_tool_used and final_text:
                answer_sources = _extract_urls_from_text(
                    final_text,
                    provider_id=acp_provider_id,
                    provider_label_text=acp_provider_label,
                    source_type="web_search",
                    allowed_domains=resolved_domains,
                )
                if answer_sources:
                    existing_urls = {
                        str(item.get("url") or "")
                        for item in accumulated_sources
                        if isinstance(item, dict)
                    }
                    new_answer_sources = [
                        row for row in answer_sources if row.get("url") not in existing_urls
                    ]
                    if new_answer_sources:
                        for src_ev in _merge_and_emit_sources(
                            new_answer_sources,
                            provider_id=acp_provider_id,
                        ):
                            yield src_ev

            yield from _poll_media(finish=True)

            for ui_ev in self.chat._complete_stream_ui_parts(
                session_id=session_id,
                message_id=assistant_message.id,
                version_id=assistant_version.id,
                streamed_parts=streamed_parts,
                sequence_start=sequence,
            ):
                sequence += 1
                yield ui_ev

            usage_reported = any(v > 0 for v in usage_totals.values())
            usage_event = self.chat.billing.record_usage(
                quote,
                input_tokens=usage_totals["input_tokens"],
                output_tokens=usage_totals["output_tokens"],
                cached_input_tokens=usage_totals["cached_input_tokens"],
                cache_creation_input_tokens=usage_totals["cache_creation_input_tokens"],
                reasoning_tokens=usage_totals["reasoning_tokens"],
                attempt=1,
                usage_reported=usage_reported,
                usage_units=usage_totals,
            )
            generation_completed_at = utc_now()
            provider_trace = {
                **provider_trace,
                **usage_totals,
                "agent_tool_rounds": agent_tool_rounds,
                "agent_tool_calls": agent_tool_calls,
                "currency": usage_event.currency,
                "cost_amount": usage_event.cost_amount,
                "cost_status": usage_event.cost_status,
                "price_version_id": usage_event.price_version_id,
                "generation_completed_at": generation_completed_at.isoformat(),
                "generation_duration_ms": max(
                    0, round((time.monotonic() - generation_started_monotonic) * 1000)
                ),
            }
            if first_token_ms is not None:
                provider_trace["first_token_ms"] = first_token_ms

            first_segment, clean_full_text, extra_records, moved_records = (
                self.chat._splice_answer_parts(
                    final_text=final_text,
                    text_record=text_record,
                    message_version_id=assistant_version.id,
                )
            )
            text_record.status = "completed"
            text_record.content = first_segment
            text_record.data = {
                **(text_record.data or {}),
                "kind": "final_answer",
                "answer_flow": "ordinal",
            }
            self.db.flush()
            assistant_message.content = clean_full_text
            parts = self.chat._finalized_message_parts_snapshot(assistant_version.id)
            assistant_message.parts = parts
            assistant_message.status = "completed"
            assistant_version.status = "completed"
            assistant_message.provider_trace = dict(provider_trace)
            assistant_version.provider_trace = dict(provider_trace)
            if submission is not None:
                submission.status = "completed"
            self.chat._touch_session(session_id)
            try:
                from app.services.durable_queue import enqueue_memory_extraction

                enqueue_memory_extraction(
                    self.workspace_id,
                    session_id,
                    self.actor_id,
                    assistant_message.id,
                )
            except Exception:
                logger.warning(
                    "Failed to enqueue memory extraction for session %s",
                    session_id,
                    exc_info=True,
                )

            part_completed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=text_record.id,
                sequence=sequence,
                event_type="part.completed",
                payload={
                    "answer_finalizing": True,
                    "part": self.chat._part_snapshot(
                        text_record.id,
                        "text",
                        "completed",
                        first_segment,
                        text_record.data,
                        sequence=text_record.ordinal,
                    ),
                },
            )
            sequence += 1
            extra_events: list[str] = []
            for extra_rec in extra_records:
                extra_events.append(
                    self.chat._encode_event(
                        self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=extra_rec.id,
                            sequence=sequence,
                            event_type="part.completed",
                            payload={
                                "answer_finalizing": True,
                                "part": self.chat._part_snapshot(
                                    extra_rec.id,
                                    extra_rec.part_type,
                                    "completed",
                                    extra_rec.content,
                                    extra_rec.data,
                                    sequence=extra_rec.ordinal,
                                ),
                            },
                        )
                    )
                )
                sequence += 1
            moved_events: list[str] = []
            for moved_rec, moved_reason in moved_records:
                moved_events.append(
                    self.chat._encode_event(
                        self.chat._append_event(
                            session_id=session_id,
                            message_id=assistant_message.id,
                            message_version_id=assistant_version.id,
                            part_id=moved_rec.id,
                            sequence=sequence,
                            event_type="part.replaced",
                            payload={
                                "answer_finalizing": True,
                                "part": self.chat._part_snapshot(
                                    moved_rec.id,
                                    moved_rec.part_type,
                                    moved_rec.status,
                                    moved_rec.content,
                                    moved_rec.data,
                                    sequence=moved_rec.ordinal,
                                ),
                                "reason": moved_reason,
                            },
                        )
                    )
                )
                sequence += 1

            completed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=None,
                sequence=sequence,
                event_type="message.completed",
                payload={
                    "status": "completed",
                    "answer_parts": self.chat._stream_safe_answer_parts(parts),
                    "provider_trace": provider_trace,
                },
            )
            self.db.commit()
            terminal_event_persisted = True
            client_detached = (
                bool(self.chat.client_detached_probe())
                if callable(self.chat.client_detached_probe)
                else False
            )
            self.chat._notify_turn_terminal_push(
                session_id=session_id,
                status="completed",
                session_title=getattr(session, "title", None),
                reply_text=final_text,
                started_monotonic=generation_started_monotonic,
                client_detached=client_detached,
            )
            yield self.chat._encode_event(part_completed_ev)
            for item in extra_events:
                yield item
            for item in moved_events:
                yield item
            yield self.chat._encode_event(completed_ev)
            try:
                from app.services.queued_turns import schedule_queued_turn_drain

                schedule_queued_turn_drain(self.db, self.workspace_id, session_id)
            except Exception:
                logger.debug("Queued turn drain scheduling skipped", exc_info=True)
        except GeneratorExit:
            if not terminal_event_persisted:
                self._cancel_session(session_id)
                try:
                    if not self.db.is_active:
                        self.db.rollback()
                    for part in streamed_parts:
                        if part.status == "streaming":
                            part.status = "failed"
                            self.chat._append_event(
                                session_id=session_id,
                                message_id=assistant_message.id,
                                message_version_id=assistant_version.id,
                                part_id=part.id,
                                sequence=sequence,
                                event_type="part.failed",
                                payload={
                                    "part": self.chat._part_snapshot(
                                        part.id,
                                        part.part_type,
                                        "failed",
                                        part.content,
                                        part.data,
                                        sequence=part.ordinal,
                                    ),
                                    "error": {"code": "client_disconnected"},
                                },
                            )
                            sequence += 1
                    text_record.status = "failed"
                    text_record.content = final_text
                    assistant_message.content = final_text
                    assistant_message.status = "cancelled"
                    assistant_version.status = "cancelled"
                    assistant_message.parts = (
                        self.chat._finalized_message_parts_snapshot(assistant_version.id)
                    )
                    if submission is not None:
                        submission.status = "cancelled"
                    self.chat.audit.record(
                        actor_id=self.actor_id,
                        action="message.stream_cancelled",
                        resource_type="message",
                        resource_id=assistant_message.id,
                    )
                    self.chat._append_event(
                        session_id=session_id,
                        message_id=assistant_message.id,
                        message_version_id=assistant_version.id,
                        part_id=text_record.id,
                        sequence=sequence,
                        event_type="part.failed",
                        payload={
                            "part": self.chat._part_snapshot(
                                text_record.id,
                                "text",
                                "failed",
                                final_text,
                            ),
                            "error": {"code": "client_disconnected"},
                        },
                    )
                    sequence += 1
                    self.chat._append_event(
                        session_id=session_id,
                        message_id=assistant_message.id,
                        message_version_id=assistant_version.id,
                        part_id=None,
                        sequence=sequence,
                        event_type="message.cancelled",
                        payload={"status": "cancelled"},
                    )
                    self.db.commit()
                    terminal_event_persisted = True
                except Exception:
                    logger.debug(
                        "Failed to converge ACP GeneratorExit state for session %s",
                        session_id,
                        exc_info=True,
                    )
            raise
        except Exception as exc:
            logger.exception("ACP chat stream failed for session %s", session_id)
            if not self.db.is_active:
                self.db.rollback()
            classified = classify_acp_error(exc)
            error_code = classified["code"]
            error_msg = classified["message"]
            failed_trace = {
                **provider_trace,
                "agent_tool_rounds": agent_tool_rounds,
                "agent_tool_calls": agent_tool_calls,
                "last_error_code": error_code,
                "last_error_kind": classified["kind"],
            }
            if first_token_ms is not None:
                failed_trace["first_token_ms"] = first_token_ms
            text_record.status = "failed"
            text_record.content = final_text
            assistant_message.content = final_text
            assistant_message.status = "failed"
            assistant_version.status = "failed"
            assistant_message.parts = self.chat._finalized_message_parts_snapshot(
                assistant_version.id
            )
            assistant_message.provider_trace = dict(failed_trace)
            assistant_version.provider_trace = dict(failed_trace)
            if submission is not None:
                submission.status = "failed"
            failed_ev = self.chat._append_event(
                session_id=session_id,
                message_id=assistant_message.id,
                message_version_id=assistant_version.id,
                part_id=None,
                sequence=sequence,
                event_type="message.failed",
                payload={
                    "status": "failed",
                    "error": {
                        "code": error_code,
                        "kind": classified["kind"],
                        "message": error_msg,
                        "retryable": bool(classified["retryable"]),
                    },
                },
            )
            self.db.commit()
            terminal_event_persisted = True
            client_detached = (
                bool(self.chat.client_detached_probe())
                if callable(self.chat.client_detached_probe)
                else False
            )
            self.chat._notify_turn_terminal_push(
                session_id=session_id,
                status="failed",
                session_title=None,
                reply_text=final_text,
                started_monotonic=generation_started_monotonic,
                client_detached=client_detached,
            )
            yield self.chat._encode_event(failed_ev)
        finally:
            turn_context.release_pending_acks()

    def _finalize_cancelled(
        self,
        *,
        session_id: str,
        assistant_message: Message,
        assistant_version: MessageVersion,
        submission: MessageSubmission | None,
        streamed_parts: list[MessagePartRecord],
        text_record: MessagePartRecord,
        final_text: str,
        sequence: int,
    ) -> Iterator[str]:
        emitted: list[str] = []
        for part in streamed_parts:
            if part.status == "streaming":
                part.status = "failed"
                ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=part.id,
                    sequence=sequence,
                    event_type="part.failed",
                    payload={
                        "part": self.chat._part_snapshot(
                            part.id,
                            part.part_type,
                            "failed",
                            part.content,
                            part.data,
                            sequence=part.ordinal,
                        ),
                        "error": {"code": "generation_cancelled"},
                    },
                )
                sequence += 1
                emitted.append(self.chat._encode_event(ev))

        text_record.status = "failed"
        text_record.content = final_text
        assistant_message.content = final_text
        assistant_message.status = "cancelled"
        assistant_version.status = "cancelled"
        assistant_message.parts = self.chat._finalized_message_parts_snapshot(assistant_version.id)
        if submission is not None:
            submission.status = "cancelled"
        self.chat.audit.record(
            actor_id=self.actor_id,
            action="message.generation_cancelled",
            resource_type="message",
            resource_id=assistant_message.id,
        )
        part_failed_ev = self.chat._append_event(
            session_id=session_id,
            message_id=assistant_message.id,
            message_version_id=assistant_version.id,
            part_id=text_record.id,
            sequence=sequence,
            event_type="part.failed",
            payload={
                "part": self.chat._part_snapshot(
                    text_record.id,
                    "text",
                    "failed",
                    final_text,
                ),
                "error": {"code": "generation_cancelled"},
            },
        )
        sequence += 1
        cancelled_ev = self.chat._append_event(
            session_id=session_id,
            message_id=assistant_message.id,
            message_version_id=assistant_version.id,
            part_id=None,
            sequence=sequence,
            event_type="message.cancelled",
            payload={"status": "cancelled"},
        )
        self.db.commit()
        for item in emitted:
            yield item
        yield self.chat._encode_event(part_failed_ev)
        yield self.chat._encode_event(cancelled_ev)

    def _finalize_interrupted(
        self,
        *,
        session_id: str,
        assistant_message: Message,
        assistant_version: MessageVersion,
        submission: MessageSubmission | None,
        streamed_parts: list[MessagePartRecord],
        text_record: MessagePartRecord,
        final_text: str,
        provider_trace: dict[str, Any],
        sequence: int,
        reason: str = "server_shutdown",
    ) -> Iterator[str]:
        """Gracefully persist partial output as ``interrupted`` and emit a clean terminal SSE event."""
        error_payload = {
            "code": reason or "server_shutdown",
            "kind": "connection",
            "message": "服务正在重启更新，本次生成已安全保存，点击重试即可继续。",
            "retryable": True,
        }
        emitted: list[str] = []
        for part in streamed_parts:
            if part.status == "streaming":
                part.status = "failed"
                ev = self.chat._append_event(
                    session_id=session_id,
                    message_id=assistant_message.id,
                    message_version_id=assistant_version.id,
                    part_id=part.id,
                    sequence=sequence,
                    event_type="part.failed",
                    payload={
                        "part": self.chat._part_snapshot(
                            part.id,
                            part.part_type,
                            "failed",
                            part.content,
                            part.data,
                            sequence=part.ordinal,
                        ),
                        "error": error_payload,
                    },
                )
                sequence += 1
                emitted.append(self.chat._encode_event(ev))

        text_record.status = "failed"
        text_record.content = final_text
        assistant_message.content = final_text
        assistant_message.status = "interrupted"
        assistant_version.status = "interrupted"
        assistant_message.parts = self.chat._finalized_message_parts_snapshot(
            assistant_version.id
        )
        assistant_message.provider_trace = dict(provider_trace)
        assistant_version.provider_trace = dict(provider_trace)
        if submission is not None:
            submission.status = "interrupted"
        self.chat.audit.record(
            actor_id=self.actor_id,
            action="message.generation_interrupted",
            resource_type="message",
            resource_id=assistant_message.id,
        )
        part_failed_ev = self.chat._append_event(
            session_id=session_id,
            message_id=assistant_message.id,
            message_version_id=assistant_version.id,
            part_id=text_record.id,
            sequence=sequence,
            event_type="part.failed",
            payload={
                "part": self.chat._part_snapshot(
                    text_record.id,
                    "text",
                    "failed",
                    final_text,
                    text_record.data,
                    sequence=text_record.ordinal,
                ),
                "error": error_payload,
            },
        )
        sequence += 1
        interrupted_ev = self.chat._append_event(
            session_id=session_id,
            message_id=assistant_message.id,
            message_version_id=assistant_version.id,
            part_id=None,
            sequence=sequence,
            event_type="message.interrupted",
            payload={
                "status": "interrupted",
                "error": error_payload,
                "provider_trace": provider_trace,
            },
        )
        self.db.commit()
        for item in emitted:
            yield item
        yield self.chat._encode_event(part_failed_ev)
        yield self.chat._encode_event(interrupted_ev)
