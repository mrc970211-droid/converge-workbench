"""Read and write ordinary local Office files using the bundled libraries."""

import csv
import io
import json
import math
import os
import re
from pathlib import Path
import sys
import tempfile
from zipfile import ZipFile


class DocumentError(ValueError):
    pass


def string(value, limit=5000):
    if not isinstance(value, str) or len(value) > limit or any(ord(char) < 32 and char not in "\n\r\t" for char in value):
        raise DocumentError("文档文字格式无效或过长。")
    return value


def entries(values, limit, label):
    if not isinstance(values, list) or len(values) > limit:
        raise DocumentError(f"{label}最多可提供 {limit} 项。")
    return values


def validate_source(source, kind):
    if not source.is_file() or source.stat().st_size > 24 * 1024 * 1024:
        raise DocumentError("找不到文档，或文件超过 24 MB。")
    if kind != ".pdf":
        with ZipFile(source) as package:
            parts = package.infolist()
            if len(parts) > 4000 or sum(part.file_size for part in parts) > 100 * 1024 * 1024:
                raise DocumentError("该 Office 文件解压后超过读取上限。")


def read_document(kind, source, start, limit, sheet):
    validate_source(source, kind)
    end = start + limit
    details = {}
    if kind == ".docx":
        from docx import Document

        doc = Document(source)
        units = [paragraph.text[:3000] for paragraph in doc.paragraphs]
        for table in doc.tables:
            units.extend(" | ".join(cell.text[:300] for cell in row.cells[:30])[:3000] for row in table.rows)
        data = units[start - 1:end - 1]
        total = len(units)
    elif kind == ".xlsx":
        from openpyxl import load_workbook

        with source.open("rb") as stream:
            book = load_workbook(stream, read_only=True, data_only=False, keep_links=False)
            try:
                details["sheets"] = book.sheetnames
                if sheet is not None and sheet not in book.sheetnames:
                    raise DocumentError("找不到指定的工作表。")
                table = book[sheet] if sheet else book.active
                details["sheet"] = table.title
                details["columns"] = table.max_column
                total = table.max_row or 1
                data = [
                    [value if value is None or isinstance(value, (int, float, bool)) else str(value)[:400] for value in row]
                    for row in table.iter_rows(min_row=start, max_row=min(total, end - 1), max_col=min(table.max_column or 1, 60), values_only=True)
                ] if start <= total else []
            finally:
                book.close()
    elif kind == ".pptx":
        from pptx import Presentation

        slides = Presentation(source).slides
        total = len(slides)
        data = [
            "\n".join(shape.text for shape in slides[number].shapes if shape.has_text_frame)[:3000]
            for number in range(start - 1, min(total, end - 1))
        ]
    else:
        from pypdf import PdfReader

        pdf = PdfReader(source)
        if pdf.is_encrypted:
            raise DocumentError("这个 PDF 已加密。")
        total = len(pdf.pages)
        data = [(pdf.pages[number].extract_text() or "")[:3000] for number in range(start - 1, min(total, end - 1))]
    output = []
    size = 0
    for item in data:
        size += len(json.dumps(item, ensure_ascii=False).encode("utf8"))
        if output and size > 120000:
            break
        output.append(item)
    next_start = start + len(output)
    return {"format": kind[1:], "start": start, "total": total, "next_start": next_start if next_start <= total else None, "items": output, **details}


def write_formats(kind, original, output, data):
    if kind == ".docx":
        from docx import Document

        doc = Document(original) if original else Document()
        if data.get("title"):
            doc.add_heading(string(data["title"], 250), level=1 if original else 0)
        for paragraph in entries(data.get("paragraphs", []), 300, "段落"):
            doc.add_paragraph(string(paragraph))
        doc.save(output)
    elif kind == ".xlsx":
        from openpyxl import Workbook, load_workbook
        from openpyxl.utils.cell import coordinate_to_tuple

        book = load_workbook(original, keep_links=False) if original else Workbook()
        tabs = entries(data.get("sheets"), 12, "工作表")
        if not tabs:
            raise DocumentError("Excel 至少需要一张工作表。")
        used = set()
        for index, part in enumerate(tabs):
            if not isinstance(part, dict):
                raise DocumentError("工作表需要名称和行数据。")
            sheet = string(part.get("name", "数据"), 31)
            if not sheet.strip() or re.search(r"[\[\]:*/?\\\x00-\x1f]", sheet) or sheet.casefold() in used:
                raise DocumentError("工作表名称无效或重复。")
            used.add(sheet.casefold())
            if sheet in book.sheetnames:
                table = book[sheet]
            elif not original and index == 0:
                table = book.active
                table.title = sheet
            else:
                table = book.create_sheet(sheet)
            coordinate = string(part.get("start_cell", "A1"), 12).upper()
            if not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}", coordinate):
                raise DocumentError("start_cell 需要 Excel 单元格地址，例如 A1。")
            first_row, first_column = coordinate_to_tuple(coordinate)
            for row_index, row in enumerate(entries(part.get("rows"), 500, "行"), first_row):
                for column_index, value in enumerate(entries(row, 60, "列"), first_column):
                    if not 1 <= row_index <= 1048576 or not 1 <= column_index <= 16384:
                        raise DocumentError("单元格超出 Excel 范围。")
                    if value is not None and not isinstance(value, (str, bool, int, float)):
                        raise DocumentError("单元格只能填写文字、数字、布尔值或空值。")
                    if isinstance(value, str):
                        value = string(value)
                    elif isinstance(value, (int, float)) and not math.isfinite(value):
                        raise DocumentError("单元格数字超出范围。")
                    cell = table.cell(row_index, column_index)
                    cell.value = value
                    if isinstance(value, str):
                        cell.data_type = "s"
        book.save(output)
    elif kind == ".pptx":
        from pptx import Presentation

        deck = Presentation(original) if original else Presentation()
        for item in entries(data.get("slides"), 60, "幻灯片"):
            if not isinstance(item, dict):
                raise DocumentError("幻灯片需要 title 和 bullets。")
            slide = deck.slides.add_slide(deck.slide_layouts[1])
            slide.shapes.title.text = string(item.get("title", ""), 250)
            body = slide.placeholders[1].text_frame
            body.clear()
            for index, line in enumerate(entries(item.get("bullets", []), 20, "单页正文")):
                paragraph = body.paragraphs[0] if index == 0 else body.add_paragraph()
                paragraph.text = string(line, 1000)
        deck.save(output)
    else:
        from xml.sax.saxutils import escape
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.styles import ParagraphStyle
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.cidfonts import UnicodeCIDFont
        from reportlab.platypus import Paragraph, SimpleDocTemplate

        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        styles = {
            "title": ParagraphStyle("title", fontName="STSong-Light", fontSize=21, leading=28, spaceAfter=16, wordWrap="CJK"),
            "body": ParagraphStyle("body", fontName="STSong-Light", fontSize=12, leading=19, spaceAfter=8, wordWrap="CJK"),
        }
        content = []
        if data.get("title"):
            content.append(Paragraph(escape(string(data["title"], 250)), styles["title"]))
        for value in entries(data.get("paragraphs", []), 300, "段落"):
            content.append(Paragraph(escape(string(value)).replace("\n", "<br/>"), styles["body"]))
        if not content:
            raise DocumentError("PDF 至少需要标题或正文。")
        SimpleDocTemplate(str(output), pagesize=A4).build(content)


def write_document(action, kind, destination, data):
    original = None
    if action == "update":
        if kind == ".pdf":
            raise DocumentError("PDF 支持读取和创建。请为新的 PDF 指定新文件名。")
        validate_source(destination, kind)
        original = destination
        previous = original.stat()
    elif destination.exists():
        raise DocumentError("已有同名文件，请改名或明确选择更新。")
    handle, interim = tempfile.mkstemp(prefix=".office-", suffix=kind, dir=destination.parent)
    os.close(handle)
    output = Path(interim)
    try:
        write_formats(kind, original, output, data)
        size = output.stat().st_size
        if not 0 < size <= 24 * 1024 * 1024:
            raise DocumentError("生成的文档为空或超过 24 MB。")
        if original:
            current = original.stat()
            if (previous.st_ino, previous.st_size, previous.st_mtime_ns) != (current.st_ino, current.st_size, current.st_mtime_ns):
                raise DocumentError("文件在处理期间已被修改，请重新读取。")
            os.replace(output, destination)
        elif os.name == "nt":
            os.rename(output, destination)
        else:
            os.link(output, destination)
        return {"bytes": size}
    finally:
        output.unlink(missing_ok=True)


def input_data(request, kind):
    content = string(request["content"], 100000)
    title = request.get("title", "")
    try:
        structured = json.loads(content) if content.lstrip().startswith("{") else None
    except ValueError:
        structured = None
    expected = {".xlsx": "sheets", ".pptx": "slides", ".docx": "paragraphs", ".pdf": "paragraphs"}[kind]
    if isinstance(structured, dict) and expected in structured:
        return {"title": title, **structured}
    if kind == ".xlsx":
        try:
            rows = list(csv.reader(io.StringIO(content, newline=""), strict=True))
        except csv.Error:
            raise DocumentError("Excel 的 content 需要逗号分隔的 CSV，每行一条记录。") from None
        values = []
        for row in rows:
            parsed = []
            for cell in row:
                if re.fullmatch(r"-?(?:0|[1-9]\d{0,14})", cell):
                    parsed.append(int(cell))
                elif re.fullmatch(r"-?(?:0|[1-9]\d{0,12})\.\d{1,10}", cell):
                    parsed.append(float(cell))
                else:
                    parsed.append(cell)
            values.append(parsed)
        return {"sheets": [{"name": request.get("sheet", "数据"), "start_cell": request.get("start_cell", "A1"), "rows": values}]}
    if kind == ".pptx":
        slides = []
        current = None
        for line in content.splitlines():
            if line.startswith("## "):
                current = {"title": line[3:].strip(), "bullets": []}
                slides.append(current)
            elif line.strip():
                if current is None:
                    current = {"title": title, "bullets": []}
                    slides.append(current)
                current["bullets"].append(line.strip().removeprefix("- "))
        return {"slides": slides}
    return {"title": title, "paragraphs": [line for line in content.splitlines() if line.strip()]}


def main(request):
    action, kind, target = request["action"], request["kind"], Path(request["target"])
    if action == "read":
        return read_document(kind, target, request.get("start", 1), request.get("limit", 12), request.get("sheet"))
    return write_document(action, kind, target, input_data(request, kind))


try:
    result = main(json.load(sys.stdin))
except DocumentError as error:
    result = {"error": str(error)}
except ImportError:
    result = {"error": "缺少文档格式所需的本机依赖。"}
except FileExistsError:
    result = {"error": "已有同名文件，请改名或明确选择更新。"}
except (OSError, KeyError, TypeError, ValueError, OverflowError, csv.Error):
    result = {"error": "无法处理此文档。请检查文件格式、名称、内容及访问权限。"}
except Exception:
    result = {"error": "文档格式无法读取或生成。"}
print(json.dumps(result, ensure_ascii=False, allow_nan=False, default=str))
