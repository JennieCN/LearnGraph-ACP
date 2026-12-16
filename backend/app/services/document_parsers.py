from __future__ import annotations

import io
import importlib.util
import logging
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

logger = logging.getLogger(__name__)


class DocumentParseError(RuntimeError):
    pass


class ProcessorUnavailable(DocumentParseError):
    pass


@dataclass(frozen=True)
class ParsedChunk:
    locator: str
    content: str


@dataclass(frozen=True)
class ParsedDocument:
    parser_name: str
    parser_version: str
    chunks: list[ParsedChunk]
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ParserCapability:
    capability_id: str
    mode: str
    extensions: list[str]
    available: bool
    parser_name: str | None
    reason: str


IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"]
LOCAL_TEXT_EXTENSIONS = {
    ".txt",
    ".md",
    ".markdown",
    ".html",
    ".htm",
    ".csv",
    ".log",
    ".ini",
    ".cfg",
    ".conf",
    ".toml",
    ".yaml",
    ".yml",
    ".json",
    ".xml",
    ".css",
    ".scss",
    ".less",
    ".py",
    ".pyi",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".java",
    ".go",
    ".rs",
    ".c",
    ".cc",
    ".cpp",
    ".h",
    ".hpp",
    ".cs",
    ".rb",
    ".php",
    ".swift",
    ".kt",
    ".kts",
    ".scala",
    ".sql",
    ".sh",
    ".bash",
    ".zsh",
    ".ps1",
    ".r",
    ".vue",
    ".svelte",
    ".dart",
    ".lua",
    ".pl",
    ".pm",
}
BUILT_IN_DOCUMENT_EXTENSIONS = {".pdf", ".docx", ".pptx", ".xls", ".xlsx"}
ISOLATED_DOCUMENT_EXTENSIONS = {".doc"}


def parser_capabilities(
    *,
    legacy_doc_available: bool = False,
    legacy_doc_reason: str | None = None,
) -> list[ParserCapability]:
    pdf_available = importlib.util.find_spec("pypdf") is not None
    pillow_available = importlib.util.find_spec("PIL") is not None
    pytesseract_available = importlib.util.find_spec("pytesseract") is not None
    tesseract_executable = shutil.which("tesseract")
    ocr_available = bool(pillow_available and pytesseract_available and tesseract_executable)
    missing_ocr: list[str] = []
    if not pillow_available:
        missing_ocr.append("Pillow")
    if not pytesseract_available:
        missing_ocr.append("pytesseract")
    if not tesseract_executable:
        missing_ocr.append("Tesseract executable")
    return [
        ParserCapability(
            capability_id="plain_text",
            mode="built_in",
            extensions=sorted(LOCAL_TEXT_EXTENSIONS),
            available=True,
            parser_name="local_text",
            reason="UTF-8 text and source code are parsed locally with stable line locators.",
        ),
        ParserCapability(
            capability_id="ooxml",
            mode="built_in",
            extensions=[".docx", ".pptx", ".xlsx"],
            available=True,
            parser_name="ooxml",
            reason="OOXML archives are read as inert XML; macros and embedded objects are not executed.",
        ),
        ParserCapability(
            capability_id="pdf_text",
            mode="built_in",
            extensions=[".pdf"],
            available=pdf_available,
            parser_name="pypdf" if pdf_available else None,
            reason=(
                "pypdf is installed for local page-level text extraction."
                if pdf_available
                else "The required pypdf package is not installed."
            ),
        ),
        ParserCapability(
            capability_id="image_ocr",
            mode="optional",
            extensions=list(IMAGE_EXTENSIONS),
            available=ocr_available,
            parser_name="pytesseract" if ocr_available else None,
            reason=(
                "Local Pillow and Tesseract OCR processors are available."
                if ocr_available
                else "Image OCR is unavailable; missing: " + ", ".join(missing_ocr) + "."
            ),
        ),
        ParserCapability(
            capability_id="image_vision",
            mode="optional",
            extensions=list(IMAGE_EXTENSIONS),
            available=False,
            parser_name=None,
            reason="No image-vision Provider port is configured; OCR availability does not imply visual understanding.",
        ),
        ParserCapability(
            capability_id="legacy_xls",
            mode="built_in",
            extensions=[".xls"],
            available=importlib.util.find_spec("xlrd") is not None,
            parser_name="xlrd" if importlib.util.find_spec("xlrd") is not None else None,
            reason=(
                "xlrd is installed for inert legacy Excel cell extraction."
                if importlib.util.find_spec("xlrd") is not None
                else "The required xlrd package is not installed."
            ),
        ),
        ParserCapability(
            capability_id="legacy_doc",
            mode="isolated",
            extensions=[".doc"],
            available=legacy_doc_available,
            parser_name="antiword" if legacy_doc_available else None,
            reason=(
                "Legacy Word text is extracted by antiword in the isolated, network-disabled sandbox."
                if legacy_doc_available
                else legacy_doc_reason
                or "The isolated antiword sandbox converter is unavailable."
            ),
        ),
        ParserCapability(
            capability_id="legacy_ppt",
            mode="isolated",
            extensions=[".ppt"],
            available=False,
            parser_name=None,
            reason="Legacy PowerPoint requires an isolated converter and is not supported.",
        ),
    ]


def parse_document(
    original_name: str,
    payload: bytes,
    *,
    page_start: int | None = None,
    page_end: int | None = None,
    allow_empty: bool = False,
) -> ParsedDocument:
    extension = Path(original_name).suffix.casefold()
    if extension in LOCAL_TEXT_EXTENSIONS:
        return _parse_text(payload)
    if extension == ".docx":
        return _parse_docx(payload)
    if extension == ".pptx":
        return _parse_pptx(payload, page_start=page_start, page_end=page_end, allow_empty=allow_empty)
    if extension == ".xlsx":
        return _parse_xlsx(payload)
    if extension == ".xls":
        return _parse_xls(payload)
    if extension == ".pdf":
        return _parse_pdf(
            payload,
            page_start=page_start,
            page_end=page_end,
            allow_empty=allow_empty,
        )
    if extension in IMAGE_EXTENSIONS:
        return _parse_image_ocr(payload)
    if extension == ".doc":
        raise ProcessorUnavailable(
            "Legacy Word parsing must run through the isolated antiword sandbox"
        )
    if extension == ".ppt":
        raise ProcessorUnavailable(
            "Legacy PowerPoint requires an isolated converter and is not supported"
        )
    raise ProcessorUnavailable("No parser is available for this file type")


def _parse_text(payload: bytes) -> ParsedDocument:
    try:
        text = payload.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DocumentParseError("Text parser requires UTF-8") from exc
    chunks: list[ParsedChunk] = []
    block: list[str] = []
    block_start = 0
    lines = text.splitlines()
    for line_number, line in enumerate(lines, start=1):
        if line.strip():
            if not block:
                block_start = line_number
            block.append(line)
        elif block:
            chunks.append(
                ParsedChunk(
                    f"lines:{block_start}-{line_number - 1}",
                    "\n".join(block),
                )
            )
            block = []
    if block:
        chunks.append(
            ParsedChunk(
                f"lines:{block_start}-{len(lines)}",
                "\n".join(block),
            )
        )
    return _document("local_text", chunks)


def _docx_heading_level(paragraph: ElementTree.Element) -> int | None:
    for element in paragraph.iter():
        if element.tag.endswith("}pStyle"):
            val = ""
            for attr_key, attr_val in element.attrib.items():
                if attr_key.endswith("}val") or attr_key == "val":
                    val = str(attr_val or "").strip()
                    break
            if not val:
                continue
            lowered = val.casefold()
            if lowered == "title":
                return 1
            match = re.match(r"^(?:heading|标题)\s*([1-6])$", lowered)
            if match:
                return int(match.group(1))
    return None


def _docx_paragraph_text(paragraph: ElementTree.Element) -> str:
    return "".join(
        item.text or ""
        for item in paragraph.iter()
        if item.tag.endswith("}t")
    ).strip()


def _docx_table_markdown(table: ElementTree.Element) -> str:
    rows: list[list[str]] = []
    for row in table:
        if not row.tag.endswith("}tr"):
            continue
        cells: list[str] = []
        for cell in row:
            if not cell.tag.endswith("}tc"):
                continue
            parts = [
                _docx_paragraph_text(p)
                for p in cell.iter()
                if p.tag.endswith("}p")
            ]
            cell_text = " ".join(part for part in parts if part).replace("|", "\\|").strip()
            cells.append(cell_text)
        if any(cells):
            rows.append(cells)
    if not rows:
        return ""
    col_count = max(len(r) for r in rows)
    normalized = [r + [""] * (col_count - len(r)) for r in rows]
    header = "| " + " | ".join(normalized[0]) + " |"
    divider = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in normalized[1:]]
    return "\n".join([header, divider, *body])


def _parse_docx(payload: bytes) -> ParsedDocument:
    archive = _open_office_archive(payload)
    try:
        root = _read_xml(archive, "word/document.xml")
        body = next((el for el in root if el.tag.endswith("}body")), None)
        paragraphs: list[ParsedChunk] = []
        paragraph_index = 0
        table_index = 0
        children = list(body) if body is not None else [el for el in root.iter() if el.tag.endswith("}p")]
        for child in children:
            if child.tag.endswith("}p"):
                paragraph_index += 1
                text = _docx_paragraph_text(child)
                if text:
                    level = _docx_heading_level(child)
                    if level is not None and not text.startswith("#"):
                        text = f"{'#' * level} {text}"
                    paragraphs.append(ParsedChunk(f"paragraph:{paragraph_index}", text))
            elif child.tag.endswith("}tbl"):
                md_table = _docx_table_markdown(child)
                if md_table:
                    table_index += 1
                    paragraphs.append(ParsedChunk(f"table:{table_index}", md_table))
        media_count = sum(
            1
            for name in archive.namelist()
            if name.startswith("word/media/") and not name.endswith("/")
        )
        return _document(
            "ooxml_docx",
            paragraphs,
            metadata={"table_count": table_index, "image_count": media_count},
        )
    finally:
        archive.close()


def _pptx_notes_target(archive: zipfile.ZipFile, slide_number: int, available_names: set[str]) -> str | None:
    rels_name = f"ppt/slides/_rels/slide{slide_number}.xml.rels"
    if rels_name in available_names:
        try:
            rels_root = _read_xml(archive, rels_name)
            for rel in rels_root.iter():
                if not rel.tag.endswith("}Relationship") and rel.tag != "Relationship":
                    continue
                rel_type = str(rel.attrib.get("Type") or "")
                if not rel_type.endswith("/notesSlide"):
                    continue
                target = str(rel.attrib.get("Target") or "").strip()
                if not target:
                    continue
                resolved = (
                    target.lstrip("/")
                    if target.startswith("/")
                    else posixpath.normpath(posixpath.join("ppt/slides", target))
                )
                if resolved in available_names:
                    return resolved
        except DocumentParseError:
            pass
    fallback = f"ppt/notesSlides/notesSlide{slide_number}.xml"
    return fallback if fallback in available_names else None


def _pptx_extract_notes_text(root: ElementTree.Element) -> str:
    """Extract speaker notes text while skipping slide-number placeholders."""
    parts: list[str] = []
    shapes = [el for el in root.iter() if el.tag.endswith("}sp")]
    if shapes:
        for sp in shapes:
            is_slide_num = any(
                el.tag.endswith("}ph") and str(el.attrib.get("type") or "").casefold() == "sldnum"
                for el in sp.iter()
            )
            if is_slide_num:
                continue
            for p in (el for el in sp.iter() if el.tag.endswith("}p")):
                line = "".join(
                    t.text or ""
                    for t in p.iter()
                    if t.tag.endswith("}t")
                ).strip()
                if line:
                    parts.append(line)
        return "\n".join(parts).strip()
    return "\n".join(
        item.text.strip()
        for item in root.iter()
        if item.tag.endswith("}t") and item.text and item.text.strip()
    ).strip()


def inspect_pptx_metadata(payload: bytes) -> dict[str, Any]:
    archive = _open_office_archive(payload)
    try:
        slide_names = [
            name
            for name in archive.namelist()
            if re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name)
        ]
        return {"page_count": len(slide_names), "slide_count": len(slide_names)}
    finally:
        archive.close()


def _parse_pptx(
    payload: bytes,
    *,
    page_start: int | None = None,
    page_end: int | None = None,
    allow_empty: bool = False,
) -> ParsedDocument:
    archive = _open_office_archive(payload)
    try:
        available_names = set(archive.namelist())
        slide_names = sorted(
            (
                (int(match.group(1)), name)
                for name in available_names
                if (match := re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name))
            ),
            key=lambda item: item[0],
        )
        total_slides = len(slide_names)
        start_slide = max(1, int(page_start)) if page_start is not None else 1
        end_slide = (
            max(start_slide, int(page_end))
            if page_end is not None
            else (total_slides if total_slides > 0 else start_slide)
        )
        chunks: list[ParsedChunk] = []
        notes_count = 0
        for slide_number, name in slide_names:
            if page_start is not None or page_end is not None:
                if slide_number < start_slide or slide_number > end_slide:
                    continue
            root = _read_xml(archive, name)
            slide_text = "\n".join(
                item.text.strip()
                for item in root.iter()
                if item.tag.endswith("}t") and item.text and item.text.strip()
            )
            notes_text = ""
            notes_target = _pptx_notes_target(archive, slide_number, available_names)
            if notes_target:
                try:
                    notes_root = _read_xml(archive, notes_target)
                    notes_text = _pptx_extract_notes_text(notes_root)
                except DocumentParseError:
                    notes_text = ""
            combined_parts: list[str] = []
            if slide_text:
                combined_parts.append(slide_text)
            if notes_text:
                notes_count += 1
                combined_parts.append(f"[演讲者备注]\n{notes_text}")
            combined = "\n\n".join(combined_parts).strip()
            if combined:
                chunks.append(ParsedChunk(f"slide:{slide_number}", combined))
        return _document(
            "ooxml_pptx",
            chunks,
            metadata={
                "page_count": total_slides,
                "slide_count": total_slides,
                "speaker_notes_count": notes_count,
            },
            allow_empty=allow_empty,
        )
    finally:
        archive.close()


def _parse_xlsx(payload: bytes) -> ParsedDocument:
    archive = _open_office_archive(payload)
    try:
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared_root = _read_xml(archive, "xl/sharedStrings.xml")
            for item in shared_root.iter():
                if item.tag.endswith("}si"):
                    shared_strings.append(
                        "".join(part.text or "" for part in item.iter() if part.tag.endswith("}t"))
                    )
        sheet_names = sorted(
            (
                (int(match.group(1)), name)
                for name in archive.namelist()
                if (match := re.fullmatch(r"xl/worksheets/sheet(\d+)\.xml", name))
            ),
            key=lambda item: item[0],
        )
        chunks: list[ParsedChunk] = []
        for sheet_index, name in sheet_names:
            root = _read_xml(archive, name)
            for row in (element for element in root.iter() if element.tag.endswith("}row")):
                values: list[str] = []
                for cell in (element for element in row if element.tag.endswith("}c")):
                    value = next((item.text for item in cell.iter() if item.tag.endswith("}v")), None)
                    cell_type = cell.attrib.get("t")
                    if cell_type == "s" and value is not None:
                        try:
                            value = shared_strings[int(value)]
                        except (ValueError, IndexError):
                            value = ""
                    elif cell_type == "inlineStr":
                        value = "".join(item.text or "" for item in cell.iter() if item.tag.endswith("}t"))
                    values.append((value or "").strip())
                if any(values):
                    row_number = row.attrib.get("r") or str(len(chunks) + 1)
                    chunks.append(
                        ParsedChunk(
                            f"sheet:{sheet_index}!row:{row_number}",
                            "\t".join(values),
                        )
                    )
        return _document("ooxml_xlsx", chunks)
    finally:
        archive.close()


def _parse_xls(payload: bytes) -> ParsedDocument:
    try:
        import xlrd
    except ImportError as exc:
        raise ProcessorUnavailable("Legacy Excel parsing requires xlrd") from exc
    workbook = None
    try:
        workbook = xlrd.open_workbook(file_contents=payload, on_demand=True)
        chunks: list[ParsedChunk] = []
        for sheet_index, sheet in enumerate(workbook.sheets(), start=1):
            for row_index in range(sheet.nrows):
                values = [str(value).strip() for value in sheet.row_values(row_index)]
                if any(values):
                    chunks.append(
                        ParsedChunk(
                            f"sheet:{sheet_index}!row:{row_index + 1}",
                            "\t".join(values),
                        )
                    )
    except Exception as exc:
        raise DocumentParseError("Legacy Excel parser could not extract cells") from exc
    finally:
        if workbook is not None:
            workbook.release_resources()
    return _document("xlrd", chunks, parser_version=str(xlrd.__version__))


def isolated_text_document(
    text: str,
    *,
    parser_name: str,
    parser_version: str,
) -> ParsedDocument:
    return _document(
        parser_name,
        [ParsedChunk("document", text)],
        parser_version=parser_version,
    )


def _extract_pdf_outline(reader: Any) -> list[dict[str, Any]]:
    pdf_outline: list[dict[str, Any]] = []
    try:
        raw_outline = getattr(reader, "outline", None) or []

        def _walk_outline(items: Any, level: int = 1) -> None:
            if not isinstance(items, list):
                return
            for entry in items:
                if isinstance(entry, list):
                    _walk_outline(entry, level=min(6, level + 1))
                    continue
                title = getattr(entry, "title", None)
                if not isinstance(title, str) or not title.strip():
                    continue
                page_num: int | None = None
                try:
                    page_num = int(reader.get_destination_page_number(entry)) + 1
                except Exception:
                    page_num = None
                pdf_outline.append(
                    {
                        "title": title.strip()[:160],
                        "level": level,
                        "page": page_num,
                    }
                )
                if len(pdf_outline) >= 500:
                    return

        _walk_outline(raw_outline)
    except Exception:
        return []
    return pdf_outline


def inspect_pdf_metadata(payload: bytes) -> dict[str, Any]:
    """Lightweight PDF page count & outline probe without running page.extract_text()."""
    try:
        from pypdf import PdfReader
    except ImportError as exc:
        raise ProcessorUnavailable("PDF parsing requires the optional pypdf processor") from exc
    try:
        reader = PdfReader(io.BytesIO(payload), strict=False)
        page_count = len(reader.pages)
        pdf_outline = _extract_pdf_outline(reader)
    except Exception as exc:
        raise DocumentParseError("PDF parser could not inspect metadata") from exc
    return {
        "page_count": page_count,
        "total_pages": page_count,
        "pdf_outline": pdf_outline,
    }


def _parse_pdf(
    payload: bytes,
    *,
    max_pages: int | None = None,
    page_start: int | None = None,
    page_end: int | None = None,
    allow_empty: bool = False,
) -> ParsedDocument:
    try:
        import pypdf
        from pypdf import PdfReader
    except ImportError as exc:
        raise ProcessorUnavailable("PDF parsing requires the optional pypdf processor") from exc
    try:
        reader = PdfReader(io.BytesIO(payload), strict=False)
        page_count = len(reader.pages)
        if max_pages is not None and page_count > max_pages:
            raise DocumentParseError("PDF exceeds this reader's page limit")
        pdf_outline = _extract_pdf_outline(reader)
        start_idx = max(1, int(page_start)) if page_start is not None else 1
        end_idx = min(page_count, int(page_end)) if page_end is not None else page_count
        chunks: list[ParsedChunk] = []
        if page_count > 0 and start_idx <= end_idx:
            for index in range(start_idx, end_idx + 1):
                page = reader.pages[index - 1]
                text = (page.extract_text() or "").strip()
                if text:
                    chunks.append(ParsedChunk(f"page:{index}", text))
    except DocumentParseError:
        raise
    except Exception as exc:
        raise DocumentParseError("PDF parser could not extract text") from exc
    return _document(
        "pypdf",
        chunks,
        parser_version=str(pypdf.__version__),
        metadata={
            "page_count": page_count,
            "total_pages": page_count,
            "pdf_outline": pdf_outline,
            "extracted_page_range": [start_idx, end_idx] if (page_count > 0 and start_idx <= end_idx) else [],
        },
        allow_empty=allow_empty,
    )


def _compress_rendered_png(
    raw_png: bytes,
    *,
    max_dimension: int = 1568,
    max_bytes: int = 1_500_000,
) -> tuple[bytes, str]:
    """Resize/compress rendered PDF page bytes while never upscaling small images."""
    try:
        from PIL import Image
    except ImportError:
        return raw_png, "image/png"
    try:
        with Image.open(io.BytesIO(raw_png)) as im:
            im.load()
            width, height = im.size
            if max(width, height) > max_dimension:
                ratio = max_dimension / float(max(width, height))
                im = im.resize(
                    (max(1, int(width * ratio)), max(1, int(height * ratio))),
                    Image.Resampling.LANCZOS,
                )
            out = io.BytesIO()
            im.save(out, format="PNG", optimize=True)
            data = out.getvalue()
            if len(data) <= max_bytes:
                return data, "image/png"
            rgb = im.convert("RGB")
            for quality in (85, 72, 58):
                jbuf = io.BytesIO()
                rgb.save(jbuf, format="JPEG", quality=quality, optimize=True)
                jdata = jbuf.getvalue()
                if len(jdata) <= max_bytes:
                    return jdata, "image/jpeg"
            return jdata, "image/jpeg"
    except Exception:
        return raw_png, "image/png"


def available_pdf_page_renderer() -> str | None:
    """Return the name of the first available lightweight local PDF page renderer, or None."""
    if importlib.util.find_spec("pypdfium2") is not None:
        return "pypdfium2"
    if importlib.util.find_spec("fitz") is not None:
        return "pymupdf"
    if shutil.which("pdftoppm"):
        return "pdftoppm"
    if sys.platform == "darwin" and shutil.which("sips") and importlib.util.find_spec("pypdf") is not None:
        return "macos_sips"
    return None


def render_pdf_pages_to_png(
    payload: bytes,
    *,
    page_start: int = 1,
    page_end: int | None = None,
    max_pages: int = 3,
    max_dimension: int = 1568,
    max_bytes_per_page: int = 1_500_000,
) -> tuple[list[tuple[int, bytes, str]], str | None]:
    """Render 1..3 PDF pages to PNG/JPEG bytes using local lightweight renderers (no Docker).

    Returns ``(rendered_pages, renderer_name)`` where each item is
    ``(1_based_page_number, image_bytes, mime_type)``.
    """
    renderer = available_pdf_page_renderer()
    if renderer is None:
        return [], None

    capped_max = max(1, min(3, int(max_pages or 3)))
    start_p = max(1, int(page_start or 1))
    end_p = max(start_p, int(page_end)) if page_end is not None else start_p
    end_p = min(end_p, start_p + capped_max - 1)

    rendered: list[tuple[int, bytes, str]] = []
    try:
        if renderer == "pypdfium2":
            import pypdfium2 as pdfium  # type: ignore[import-not-found]

            doc = pdfium.PdfDocument(payload)
            try:
                total = len(doc)
                actual_end = min(end_p, total)
                for p in range(start_p, actual_end + 1):
                    page = doc[p - 1]
                    bitmap = page.render(scale=1.5)
                    pil_img = bitmap.to_pil()
                    buf = io.BytesIO()
                    pil_img.save(buf, format="PNG")
                    data, mime = _compress_rendered_png(
                        buf.getvalue(),
                        max_dimension=max_dimension,
                        max_bytes=max_bytes_per_page,
                    )
                    rendered.append((p, data, mime))
            finally:
                doc.close()
            return rendered, renderer

        if renderer == "pymupdf":
            import fitz  # type: ignore[import-not-found]

            doc = fitz.open(stream=payload, filetype="pdf")
            try:
                total = len(doc)
                actual_end = min(end_p, total)
                for p in range(start_p, actual_end + 1):
                    pix = doc[p - 1].get_pixmap(dpi=150)
                    data, mime = _compress_rendered_png(
                        pix.tobytes("png"),
                        max_dimension=max_dimension,
                        max_bytes=max_bytes_per_page,
                    )
                    rendered.append((p, data, mime))
            finally:
                doc.close()
            return rendered, renderer

        if renderer == "pdftoppm":
            pdftoppm_bin = shutil.which("pdftoppm")
            if not pdftoppm_bin:
                return [], None
            with tempfile.TemporaryDirectory(prefix="lg_pdf_render_") as td:
                td_path = Path(td)
                src = td_path / "src.pdf"
                src.write_bytes(payload)
                out_prefix = td_path / "page"
                proc = subprocess.run(
                    [
                        pdftoppm_bin,
                        "-png",
                        "-r",
                        "144",
                        "-f",
                        str(start_p),
                        "-l",
                        str(end_p),
                        str(src),
                        str(out_prefix),
                    ],
                    capture_output=True,
                    timeout=20,
                    check=False,
                )
                if proc.returncode != 0:
                    return [], None
                png_files = sorted(td_path.glob("page-*.png"))
                for idx, png_file in enumerate(png_files[:capped_max]):
                    page_num = start_p + idx
                    m = re.search(r"-(\d+)\.png$", png_file.name)
                    if m:
                        page_num = int(m.group(1))
                    data, mime = _compress_rendered_png(
                        png_file.read_bytes(),
                        max_dimension=max_dimension,
                        max_bytes=max_bytes_per_page,
                    )
                    rendered.append((page_num, data, mime))
            return rendered, renderer

        if renderer == "macos_sips":
            from pypdf import PdfReader, PdfWriter

            sips_bin = shutil.which("sips")
            if not sips_bin:
                return [], None
            reader = PdfReader(io.BytesIO(payload), strict=False)
            total = len(reader.pages)
            actual_end = min(end_p, total)
            if total <= 0 or start_p > actual_end:
                return [], renderer
            with tempfile.TemporaryDirectory(prefix="lg_pdf_sips_") as td:
                td_path = Path(td)
                for p in range(start_p, actual_end + 1):
                    writer = PdfWriter()
                    writer.add_page(reader.pages[p - 1])
                    single_pdf = td_path / f"p{p}.pdf"
                    out_png = td_path / f"p{p}.png"
                    with single_pdf.open("wb") as fh:
                        writer.write(fh)
                    proc = subprocess.run(
                        [sips_bin, "-s", "format", "png", str(single_pdf), "--out", str(out_png)],
                        capture_output=True,
                        timeout=15,
                        check=False,
                    )
                    if proc.returncode != 0 or not out_png.is_file():
                        continue
                    data, mime = _compress_rendered_png(
                        out_png.read_bytes(),
                        max_dimension=max_dimension,
                        max_bytes=max_bytes_per_page,
                    )
                    rendered.append((p, data, mime))
            return rendered, renderer
    except Exception:
        logger.debug("Local PDF page rendering failed via %s", renderer, exc_info=True)
        return [], None
    return [], None


def _parse_image_ocr(payload: bytes) -> ParsedDocument:
    capability = next(
        item for item in parser_capabilities() if item.capability_id == "image_ocr"
    )
    if not capability.available:
        raise ProcessorUnavailable(capability.reason)
    try:
        from PIL import Image
        import pytesseract
    except ImportError as exc:
        raise ProcessorUnavailable("Image OCR requires optional Pillow and Tesseract processors") from exc
    try:
        image = Image.open(io.BytesIO(payload))
        text = pytesseract.image_to_string(image).strip()
    except Exception as exc:
        raise DocumentParseError("Image OCR failed") from exc
    return _document("pytesseract", [ParsedChunk("image:1", text)])


def _open_office_archive(payload: bytes) -> zipfile.ZipFile:
    try:
        archive = zipfile.ZipFile(io.BytesIO(payload))
    except zipfile.BadZipFile as exc:
        raise DocumentParseError("Office file is not a valid OOXML archive") from exc
    infos = archive.infolist()
    if len(infos) > 2_000 or sum(info.file_size for info in infos) > 100 * 1024 * 1024:
        archive.close()
        raise DocumentParseError("Office archive exceeds parser safety limits")
    return archive


def _read_xml(archive: zipfile.ZipFile, name: str) -> ElementTree.Element:
    try:
        return ElementTree.fromstring(archive.read(name))
    except (KeyError, ElementTree.ParseError) as exc:
        raise DocumentParseError("Office document contains invalid XML") from exc


def _document(
    parser_name: str,
    chunks: list[ParsedChunk],
    *,
    parser_version: str = "1.0.0",
    metadata: dict[str, Any] | None = None,
    allow_empty: bool = False,
) -> ParsedDocument:
    normalized = [
        ParsedChunk(chunk.locator, chunk.content.strip())
        for chunk in chunks
        if chunk.content and chunk.content.strip()
    ]
    if not normalized and not allow_empty:
        raise DocumentParseError("The document contains no extractable text")
    return ParsedDocument(
        parser_name=parser_name,
        parser_version=parser_version,
        chunks=normalized,
        metadata=dict(metadata or {}),
    )
