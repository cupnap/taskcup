#!/bin/sh
# Rebuilds the password-protected Office and PDF samples with the tools Office and Acrobat interoperate with:
# msoffcrypto-tool (ECMA-376 Agile encryption, as "Protect with password" in Office) and qpdf (AES-256).
# Run from this directory: docker run --rm -v "$PWD":/out -w /out debian:trixie-slim sh make.sh
set -eu
apt-get update -qq >/dev/null
apt-get install -y -qq python3-pip qpdf >/dev/null
pip install --quiet --break-system-packages msoffcrypto-tool==5.4.2
python3 - <<'PY'
import zipfile
token = 'ghp_' + 'E' * 36
def package(name, parts):
    with zipfile.ZipFile(name, 'w', zipfile.ZIP_DEFLATED) as z:
        for path, data in parts.items():
            z.writestr(path, data)
ct = ('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      '<Default Extension="xml" ContentType="application/xml"/>{}</Types>')
rels = ('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="{}"/></Relationships>')
package('plain.docx', {
    '[Content_Types].xml': ct.format('<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'),
    '_rels/.rels': rels.format('word/document.xml'),
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Ключ выкладки ' + token + '</w:t></w:r></w:p></w:body></w:document>',
})
package('plain.xlsx', {
    '[Content_Types].xml': ct.format('<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'),
    '_rels/.rels': rels.format('xl/workbook.xml'),
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Ключи" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>' + token + '</t></is></c></row></sheetData></worksheet>',
})
body = b'BT /F1 12 Tf 72 720 Td (Access key ' + token.encode() + b') Tj ET'
objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    b'<< /Length ' + str(len(body)).encode() + b' >>\nstream\n' + body + b'\nendstream',
    b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
out = bytearray(b'%PDF-1.7\n')
offsets = []
for index, obj in enumerate(objects, 1):
    offsets.append(len(out))
    out += str(index).encode() + b' 0 obj\n' + obj + b'\nendobj\n'
xref = len(out)
out += b'xref\n0 ' + str(len(objects) + 1).encode() + b'\n0000000000 65535 f \n' + b''.join(b'%010d 00000 n \n' % o for o in offsets)
out += b'trailer\n<< /Size ' + str(len(objects) + 1).encode() + b' /Root 1 0 R >>\nstartxref\n' + str(xref).encode() + b'\n%%EOF\n'
open('plain.pdf', 'wb').write(bytes(out))
PY
msoffcrypto-tool -e -p 'Пароль 2026' plain.docx protected.docx
msoffcrypto-tool -e -p 'Пароль 2026' plain.xlsx protected.xlsx
qpdf --encrypt 'Пароль 2026' 'Владелец 2026' 256 -- plain.pdf protected.pdf
rm plain.docx plain.xlsx plain.pdf
