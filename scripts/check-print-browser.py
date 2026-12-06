"""Actual built frontend, isolated mock API, no production network or database."""
import csv
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import tempfile
from threading import Thread
from urllib.parse import urlsplit

import fitz
from openpyxl import load_workbook
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "artifacts/riviera-bms/dist/public"
BASE = "http://127.0.0.1:4173"
MATCHED = [f"{i:06}" for i in range(1, 101)]
EXCLUDED = [f"{i:06}" for i in range(900001, 900011)]
UNITS = [
    {"id": i, "unitNumber": ref, "floor": "1", "type": "office",
     "area": 12.5, "status": "vacant",
     "description": "GROUP-A" if ref in MATCHED else "GROUP-B"}
    for i, ref in enumerate(MATCHED + EXCLUDED, 1)
]

class SPAHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if not (DIST / urlsplit(self.path).path.lstrip("/")).is_file():
            self.path = "/index.html"
        super().do_GET()

def main():
    assert (DIST / "index.html").is_file(), "build the actual frontend first"
    server = ThreadingHTTPServer(("127.0.0.1", 4173), partial(SPAHandler, directory=str(DIST)))
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    fail_units = False
    writes = []
    try:
        with tempfile.TemporaryDirectory() as directory, sync_playwright() as playwright:
            out = Path(directory)
            browser = playwright.chromium.launch(headless=True)
            context = browser.new_context(accept_downloads=True, viewport={"width": 1280, "height": 900})
            context.add_init_script("""
                localStorage.setItem('riviera_token', 'isolated-qa-fixture');
                localStorage.setItem('riviera_user', JSON.stringify({id:1,username:'qa-fixture',name:'QA-FIXTURE-OPERATOR',role:'admin'}));
                window.__qaPrints = 0;
                window.print = () => { window.__qaPrints++; };
            """)
            def route_request(route):
                request = route.request
                url = urlsplit(request.url)
                if url.netloc != "127.0.0.1:4173":
                    route.abort()
                    return
                if not url.path.startswith("/api/"):
                    route.continue_()
                    return
                if request.method != "GET":
                    writes.append((request.method, url.path))
                    route.fulfill(status=405, json={"error": "isolated fixture is read-only"})
                    return
                if url.path == "/api/units" and fail_units:
                    route.fulfill(status=503, json={"error": "injected test failure"})
                    return
                payload = {
                    "/api/units": UNITS,
                    "/api/settings": {"buildingName": "RIVIERA-QA-FIXTURE"},
                    "/api/settings/exchange-rates": {"usdToILS": 3.5, "jodToILS": 4.9},
                    "/api/dashboard/notices": [],
                }.get(url.path, [])
                route.fulfill(status=200, json=payload)
            context.route("**/*", route_request)
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(BASE + "/units", wait_until="domcontentloaded")
            button = page.locator("[data-print-export]")
            expect(button).to_be_enabled(timeout=30000)
            page.get_by_placeholder("بحث برقم الوحدة أو الطابق...").fill("GROUP-A")
            expect(page.locator("main")).to_contain_text(MATCHED[0])
            expect(page.locator("main")).not_to_contain_text(EXCLUDED[0])
            button.click()
            with page.expect_download() as pending:
                page.get_by_role("menuitem", name="Excel (.xlsx)", exact=True).click()
            pending.value.save_as(out / "units.xlsx")
            book = load_workbook(out / "units.xlsx")
            try:
                sheet = book.active
                assert sheet.sheet_view.rightToLeft is True
                assert sheet.max_row == 101
                assert [sheet.cell(i, 1).value for i in range(2, 102)] == MATCHED
                assert sheet["A2"].data_type == "s"
                assert sheet["D2"].value == 12.5 and sheet["D2"].data_type == "n"
            finally:
                book.close()
            button.click()
            with page.expect_download() as pending:
                page.get_by_role("menuitem", name="CSV (.csv)", exact=True).click()
            pending.value.save_as(out / "units.csv")
            with (out / "units.csv").open(encoding="utf-8-sig", newline="") as file:
                rows = list(csv.reader(file))
            assert [row[0] for row in rows[1:]] == MATCHED
            button.click()
            page.get_by_role("menuitem", name="طباعة القائمة", exact=True).click()
            page.wait_for_function("window.__qaPrints === 1")
            expect(page.locator("#print-root .print-table tbody tr")).to_have_count(100)
            page.emulate_media(media="print")
            page.pdf(path=str(out / "units.pdf"), prefer_css_page_size=True, print_background=False)
            with fitz.open(out / "units.pdf") as pdf:
                assert len(pdf) > 1, "fixture must exercise pagination"
                texts = []
                for number, pdf_page in enumerate(pdf, 1):
                    assert abs(pdf_page.rect.width - 595.3) < 2
                    assert abs(pdf_page.rect.height - 841.9) < 2
                    content = pdf_page.get_text()
                    assert "#" in content, f"missing repeated table header on page {number}"
                    assert re.search(rf"\b{number}\s*/\s*{len(pdf)}\b", content), f"missing page number on page {number}: {content[-300:]!r}"
                    texts.append(content)
                assert sum(t.count("QA-FIXTURE-OPERATOR") for t in texts) == 1, "document footer must occur once"
                assert "QA-FIXTURE-OPERATOR" in texts[-1], "footer must follow the final table rows"
                footer = pdf[-1].search_for("QA-FIXTURE-OPERATOR")
                last_row = pdf[-1].search_for(MATCHED[-1])
                assert footer and (not last_row or footer[0].y0 >= max(r.y1 for r in last_row)), "footer overlaps final row"
                references = re.findall(r"(?<!\d)\d{6}(?!\d)", "\n".join(texts))
                assert sorted(references) == MATCHED, "printed rows differ from selected rows"
                print(f"PASS: A4 PDF {len(pdf)} pages, repeated headers, footer, page numbers, exact 100 references")
            page.emulate_media(media="screen")
            fail_units = True
            page.reload(wait_until="domcontentloaded")
            expect(page.locator("[data-print-export]")).to_be_disabled(timeout=30000)
            assert not writes, f"unexpected writes: {writes}"
            assert not errors, f"browser errors: {errors}"
            browser.close()
            print("PASS: actual browser XLSX/CSV/print filter parity and failed-query output guard")
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)

if __name__ == "__main__":
    main()
