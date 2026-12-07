"""Read files produced by the real TypeScript exporter with independent readers.
Run from the repository root: python scripts/check-export.py
Requires openpyxl==3.1.5 and Node 22 (no application or database connection).
"""
import csv
import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
NODE = r"""
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildXlsx, downloadCsv } from './artifacts/riviera-bms/src/lib/export.ts';
const dir = process.env.EXPORT_TEST_DIR;
const headers = ['المرجع', 'المستأجر', 'المبلغ', 'الملاحظات'];
const rows = [
  ['000123', 'أحمد & سارة <نص>', 1250.75, '=1+1'],
  ['000007', 'اسم "مقتبس"', -25.5, '+SUM(A1:A2)'],
  ['000009', 'سطر\nجديد', 0, '-1+2'],
  ['000010', null, null, '@SUM(A1:A2)'],
  ['000011', '', 0.01, ' \t=2+2'],
  ['000012', 'سردا', 100, '  عادي  '],
];
writeFileSync(join(dir, 'report.xlsx'), buildXlsx(headers, rows));
writeFileSync(join(dir, 'empty.xlsx'), buildXlsx(headers, []));
assert.throws(() => buildXlsx(['x'], [['a'.repeat(32768)]]));
assert.throws(() => buildXlsx(new Array(16385).fill('x'), []));
let captured;
let filename;
const anchor = { click() { filename = this.download; }, remove() {} };
globalThis.document = { createElement: () => anchor, body: { appendChild() {} } };
URL.createObjectURL = blob => { captured = blob; return 'blob:test'; };
URL.revokeObjectURL = () => {};
downloadCsv('report', headers, rows);
assert.equal(filename, 'report.csv');
writeFileSync(join(dir, 'report.csv'), new Uint8Array(await captured.arrayBuffer()));
const extra = ['＝1+1','＋1','－1','＠SUM(A1:A2)','\ttext','\rtext','\ntext',' \uFEFF=1'];
downloadCsv('formula-prefixes', ['value'], extra.map(v=>[v]));
writeFileSync(join(dir, 'formula-prefixes.csv'), new Uint8Array(await captured.arrayBuffer()));
writeFileSync(join(dir, 'formula-prefixes.xlsx'), buildXlsx(['value'], extra.map(v=>[v])));
downloadCsv('plain', headers, rows, { bom: false });
writeFileSync(join(dir, 'plain.csv'), new Uint8Array(await captured.arrayBuffer()));
"""

def main():
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory)
        subprocess.run(
            ["node", "--experimental-strip-types", "--input-type=module", "-e", NODE],
            cwd=ROOT, env={**os.environ, "EXPORT_TEST_DIR": directory}, check=True,
        )
        with zipfile.ZipFile(path / "report.xlsx") as archive:
            assert archive.testzip() is None
            assert not any("externalLinks" in name for name in archive.namelist())
        book = load_workbook(path / "report.xlsx")
        try:
            sheet = book.active
            assert sheet.sheet_view.rightToLeft is True
            assert sheet.freeze_panes == "A2"
            assert list(sheet.values)[0] == ("المرجع", "المستأجر", "المبلغ", "الملاحظات")
            assert sheet.max_row == 7 and sheet.max_column == 4
            assert sheet["A2"].value == "000123" and sheet["A2"].data_type == "s"
            assert sheet["A3"].value == "000007"
            assert sheet["B2"].value == "أحمد & سارة <نص>"
            assert sheet["B3"].value == 'اسم "مقتبس"'
            assert sheet["B4"].value == "سطر\nجديد"
            for index, amount in [(2, 1250.75), (3, -25.5), (4, 0), (6, 0.01), (7, 100)]:
                assert sheet.cell(index, 3).value == amount
                assert sheet.cell(index, 3).data_type == "n"
            assert sheet["C5"].value is None
            for index, value in enumerate(["=1+1", "+SUM(A1:A2)", "-1+2", "@SUM(A1:A2)", " \t=2+2", "  عادي  "], 2):
                assert sheet.cell(index, 4).value == value
                assert sheet.cell(index, 4).data_type == "s"
            assert not any(cell.data_type == "f" for row in sheet for cell in row)
        finally:
            book.close()
        empty = load_workbook(path / "empty.xlsx")
        try:
            assert empty.active.max_row == 1
            assert empty.active.max_column == 4
        finally:
            empty.close()
        raw = (path / "report.csv").read_bytes()
        assert raw.startswith(b"\xef\xbb\xbf")
        assert not (path / "plain.csv").read_bytes().startswith(b"\xef\xbb\xbf")
        with (path / "report.csv").open(encoding="utf-8-sig", newline="") as file:
            rows = list(csv.reader(file))
        assert len(rows) == 7
        assert rows[1][:3] == ["000123", "أحمد & سارة <نص>", "1250.75"]
        assert rows[2][1:3] == ['اسم "مقتبس"', "-25.5"]
        assert rows[3][1] == "سطر\nجديد"
        for row in rows[1:6]:
            assert row[3].startswith("'")
        assert rows[6][3] == "  عادي  "
        extra = ["＝1+1", "＋1", "－1", "＠SUM(A1:A2)", "\ttext", "\rtext", "\ntext", " \ufeff=1"]
        with (path / "formula-prefixes.csv").open(encoding="utf-8-sig", newline="") as file:
            assert list(csv.reader(file))[1:] == [["'" + value] for value in extra]
        extra_book = load_workbook(path / "formula-prefixes.xlsx")
        try:
            # XML parsers normalize literal CR to LF; formula text must never become executable.
            for index, value in enumerate(extra, 2):
                cell = extra_book.active.cell(index, 1)
                assert cell.data_type == "s"
                assert cell.value == value.replace("\r", "\n")
        finally:
            extra_book.close()
    print("PASS: independent XLSX/CSV validation (RTL, types, references, formulas, encoding, limits)")

if __name__ == "__main__":
    main()
