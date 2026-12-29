import os, sys
from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from docx import Document
from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter

os.chdir(sys.argv[1])
font = "/System/Library/Fonts/STHeiti Medium.ttc"
pdfmetrics.registerFont(TTFont("Heiti", font))
for name, text in [("01.txt", "<img onerror=alert(1)>云杉溪谷"), ("02.md", "# 落日灯塔")]:
    with open(name, "w", encoding="utf8") as out:
        out.write(text)
doc = Document()
doc.add_paragraph("古城书院")
doc.add_table(rows=1, cols=1).cell(0, 0).text = "山谷回声"
doc.save("03.docx")
book = Workbook()
book.active.title = "星河航线"
book.active.append(["北极观测"])
book.create_sheet("南岸").append(["深蓝海港", 7854123])
book.save("04.xlsx")
for name, text, english in [("05.png", "春风明月", "Forest Valley"), ("06.jpg", "阳光大道", "Ocean Garden"), ("a.png", "蓝天白云", "Silver Lake"), ("b.png", "北京大学", "Winter Park")]:
    image = Image.new("RGB", (1500, 600), "white")
    draw = ImageDraw.Draw(image)
    for y, line in [(65, text), (315, english)]:
        draw.text((100, y), line, font=ImageFont.truetype(font, 120), fill="black")
    image.save(name)
for name, pages in [("07.pdf", ["青石小路", "金色麦田"]), ("08.pdf", ["a.png"]), ("09.pdf", ["白色雪山", "b.png"])]:
    c = Canvas(name)
    for page in pages:
        if page.endswith(".png"):
            c.drawImage(page, 30, 300, 530, 212)
        else:
            c.setFont("Heiti", 30)
            c.drawString(60, 450, page)
        c.showPage()
    c.save()
    assert [bool(p.extract_text().strip()) for p in PdfReader(name).pages] == [not p.endswith(".png") for p in pages]
writer = PdfWriter(clone_from="07.pdf")
writer.encrypt("demo")
writer.write("10.pdf")
open("11.docx", "wb").write(b"broken")
Image.new("RGB", (500, 500), "white").save("12.png")

from zipfile import ZipFile, ZIP_DEFLATED
with ZipFile("13.docx", "w", ZIP_DEFLATED) as z:
    z.writestr("word/document.xml", "x" * 16000001)
with ZipFile("14.docx", "w", ZIP_DEFLATED) as z:
    z.writestr("word/document.xml", '<!DOCTYPE doc [<!ENTITY a SYSTEM "file:///invalid">]><doc><p><t>&a;</t></p></doc>')

if len(sys.argv) > 2:
    from hashlib import sha256
    from pathlib import Path
    for src, name, digest in [
        ("cn-1.jpg", "15.jpg", "1b3978f3708bc31e3acfe603b052531a480db87ebaa1460559ee7d3eb1160593"),
        ("cn-12.jpg", "16.jpg", "3ac37804e4e292f68c8960d553485147516cdc2e4154afeec6ca742a70e71dca"),
        ("cn-11.jpg", "17.jpg", "2bb78629be3a6b29025d85db3677642c267d0ff176706ab963e8cb0c132df10b"),
        ("cdn-page.png", "18.png", "341a6f0a61557662b02734a9b6e56ec33a915b2c41886b97509dedf2a43b47a3"),
    ]:
        data = (Path(sys.argv[2]) / src).read_bytes()
        assert sha256(data).hexdigest() == digest
        Path(name).write_bytes(data)
    c = Canvas("19.pdf", pagesize=(384, 191))
    c.drawImage("18.png", 0, 0)
    c.showPage()
    c.save()
    assert PdfReader("19.pdf").pages[0].extract_text() == ""

    # 独立对照用不同字体和字距，避免只适配单张实拍图。
    image = Image.new("RGB", (480, 860), "#fdf6df")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype("/System/Library/Fonts/Hiragino Sans GB.ttc", 52)
    for x, line in [(165, "海洋科学技术协会"), (250, "东湖城市图书馆")]:
        for y, char in enumerate(line):
            draw.text((x, 104 + 73 * y), char, font=font, fill="#1d2530")
    image.save("20.png")
