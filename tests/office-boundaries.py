from zipfile import ZipFile, ZIP_DEFLATED
from pathlib import Path
from sys import argv

root = Path(argv[1])
root.mkdir()
doc = '<doc><p><t>重复词</t></p><p><t>重复词</t></p></doc>'.encode()
for d in (-1, 0, 1):
    for name, limit in [('entries', 3000), ('expanded', 64000000), ('single', 16000000), ('total', 32000000)]:
        n = limit+d
        with ZipFile(root / f'{name}-{n}.docx', 'w', ZIP_DEFLATED) as z:
            z.writestr("word/document.xml", doc.ljust(n) if name == 'single' else doc)
            if name == 'entries':
                for i in range(n-1):
                    z.writestr(f'bin/{i}', b'')
            if name == 'expanded':
                z.writestr("bin/blank", bytes(n-len(doc)))
            if name == 'total':
                # 未引用的白名单 XML 也会解压，避免将总量边界与正文长度混淆。
                z.writestr("xl/workbook.xml", b'<x/>'.ljust(16000000))
                z.writestr("xl/sharedStrings.xml", b'<x/>'.ljust(n-len(doc)-16000000))
    n = 256+d
    with ZipFile(root / f'sheets-{n}.xlsx', 'w', ZIP_DEFLATED) as z:
        z.writestr('xl/workbook.xml','<book>'+''.join(f'<sheet r:id="i{i}" name="表{i}"/>' for i in reversed(range(n)))+'</book>')
        z.writestr('xl/_rels/workbook.xml.rels','<rels>'+''.join(f'<Relationship Id="i{i}" Target="worksheets/{i}.xml"/>' for i in range(n))+'</rels>')
        for i in range(n):
            z.writestr(f'xl/worksheets/{i}.xml',f'<s><c r="A1"><v>{i}</v></c></s>')
