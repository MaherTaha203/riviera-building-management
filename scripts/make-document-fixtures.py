"""Generate small OOXML ZIP fixtures; no production data."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import tempfile
p=Path(tempfile.gettempdir())/"riviera-document-fixtures"
p.mkdir(exist_ok=True)
for ext, main, ct in [
    ("docx","word/document.xml","application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"),
    ("xlsx","xl/workbook.xml","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"),
]:
    for variant in ["valid","traversal","macro","entity","wrong-part","bad-crc"]:
        path=p/f"{ext}-{variant}.{ext}"
        with ZipFile(path,"w",ZIP_DEFLATED) as z:
            z.writestr("[Content_Types].xml",f'<Types><Override PartName="/{main}" ContentType="{ct}"/></Types>')
            z.writestr("_rels/.rels",'<Relationships/>')
            z.writestr("wrong.xml" if variant=="wrong-part" else main,'<!DOCTYPE x [<!ENTITY y SYSTEM "file:///test">]><x/>' if variant=="entity" else "<document/>")
            if variant=="traversal": z.writestr("../unsafe","x")
            if variant=="macro": z.writestr("word/vbaProject.bin","x")
        if variant=="bad-crc":
            data=bytearray(path.read_bytes())
            data[14]^=1
            path.write_bytes(data)
