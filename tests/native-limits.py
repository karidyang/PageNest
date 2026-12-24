from pathlib import Path
from sys import argv
from struct import pack
from zlib import compress, crc32
from reportlab.pdfgen.canvas import Canvas
from PIL import Image

root = Path(argv[1])
root.mkdir()
def chunk(key, body):
    return pack('>I', len(body)) + key + body + pack('>I', crc32(key + body))

# 下界为素数，直接写单行位图，避免图形库先拒绝该长边而丢失边界证据。
for w,h in [(59999999,1),(7500,8000),(151,397351),(7501,8000)]:
    data = b'\x89PNG\r\n\x1a\n'
    data += chunk(b'IHDR', pack('>IIBBBBB',w,h,1,0,0,0,0))
    data += chunk(b'IDAT', compress((b'\x00'+b'\xff'*((w+7)//8))*h))
    (root/f'{w*h}.png').write_bytes(data+chunk(b'IEND',b''))
blank = root/'blank.png'
Image.new('RGB',(150,75),'white').save(blank)
c=Canvas(str(root/'missing.pdf'),pagesize=(400,200),invariant=1)
c.drawString(20,125,"Verified heading")
c.showPage()
c.drawImage(str(blank),20,20,150,75)
c.showPage()
c.save()
# 左栏保留可核文字，右栏是一块无可读内容的嵌入图，不能误判整页完整。
c=Canvas(str(root/'column.pdf'),pagesize=(420,220),invariant=1)
c.setFont("Helvetica",16)
c.drawString(20,145,"Verified heading")
c.drawImage(str(blank),225,80,170,95)
c.showPage()
c.save()
