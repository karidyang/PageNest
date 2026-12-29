from pathlib import Path
from sys import argv
from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from PIL import Image, ImageFont, ImageDraw
from pypdf import PdfReader, PdfWriter
from pypdf.generic import RectangleObject

root = Path(argv[1])
font = "/System/Library/Fonts/STHeiti Medium.ttc"
pdfmetrics.registerFont(TTFont("Heiti", font))
image = Image.new("RGB", (800, 250), "white")
ImageDraw.Draw(image).text((40, 40), "江南春雨", fill="black", font=ImageFont.truetype(font, 140))
image.save(root / "scan.png")
c = Canvas(str(root / "matrix.pdf"), pagesize=(680, 880))
for i in range(4):
    c.setFont("Heiti", 36)
    c.drawCentredString(340, 730, "山河风景记录")
    c.drawImage(str(root / "scan.png"), 65, 500, 250, 78)
    c.drawImage(str(root / "scan.png"), 365, 500, 250, 78)
    c.setFont("Heiti", 18)
    c.setFillGray(.75)
    c.drawString(100, 200, "样本水印")
    c.drawString(330, 60, str(i + 1))
    c.showPage()
c.save()
writer = PdfWriter()
for n, page in enumerate(PdfReader(root / "matrix.pdf").pages):
    page.cropbox = RectangleObject([40, 40, 640, 840])
    writer.add_page(page.rotate(n * 90))
writer.write(root / "mixed.pdf")
