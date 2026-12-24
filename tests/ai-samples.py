import os, sys
from PIL import Image, ImageDraw, ImageFont
from docx import Document
from openpyxl import Workbook
from reportlab.pdfgen.canvas import Canvas
from pypdf import PdfReader

os.chdir(sys.argv[1])
doc = Document()
doc.add_paragraph("候选人已通过简历初筛，安排进入后端工程师岗位的技术复试。")
doc.add_table(rows=1, cols=1).cell(0, 0).text = "周四下午三点，面试时长 47 分钟，重点考核数据库事务。"
doc.save("01.docx")

font = ImageFont.truetype("/System/Library/Fonts/STHeiti Medium.ttc", 68)
for name, lines in [
    ("02.png", ["外地出差费用申请", "高铁票金额 386 元", "酒店住宿两晚 640 元", "发票已附，请财务审核付款"]),
    ("scan.png", ["生产数据库连接池耗尽", "接口服务中断 23 分钟", "扩容后恢复，补充监控告警", "记录故障原因和预防措施"])
]:
    image = Image.new("RGB", (1300, 600), "white")
    draw = ImageDraw.Draw(image)
    for i, line in enumerate(lines):
        draw.text((60, 50 + 120*i), line, font=font, fill="black")
    image.save(name)
c = Canvas("03.pdf", pagesize=(650, 300))
c.drawImage("scan.png", 0, 0, 650, 300)
c.showPage()
c.save()
assert not PdfReader("03.pdf").pages[0].extract_text().strip()

with open("04.txt", "w", encoding="utf8") as out:
    out.write("附页一，具体数据详见附页二。")
book = Workbook()
sheet = book.active
sheet.title = "入库检查"
sheet.append(["供应商交付物", "实收数量", "抽检不合格数量", "处理方式"])
sheet.append(["工业轴承", 732, 19, "拒收不合格品并要求供货商换货"])
book.save("05.xlsx")
with open("06.md", "w", encoding="utf8") as out:
    out.write("# 蜂蜜小面包\n将面团发酵后分成八份，刷蜂蜜，放进烤箱 175 度烘烤 16 分钟。")
