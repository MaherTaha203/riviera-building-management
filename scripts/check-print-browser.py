"""Actual built frontend, isolated mock API, no production network or database."""
import csv
import json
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

def main():
    assert (DIST / "index.html").is_file(), "build the actual frontend first"
    fail_units = False
    writes = []
    draft_requests = []
    malformed_documents = False
    agreement = {"total": "268000.00", "totalILS": "268000.00", "currency": "ILS", "startDate": "2026-04-11", "endDate": "2027-04-10"}
    plan = {"agreement": agreement, "latest": None, "installments": [], "revisions": []}
    contract = {"id": 42, "contractNumber": "CTR-QA-42", "tenantId": 1, "tenantName": "QA Tenant",
                "unitId": 1, "unitNumber": "000001", "startDate": agreement["startDate"],
                "endDate": agreement["endDate"], "rentAmount": 268000, "rentAmountILS": 268000,
                "currency": "ILS", "exchangeRate": 1, "paymentFrequency": "monthly",
                "rentBasis": "annual", "status": "active", "paymentCount": 12,
                "displaySchedule": {"count": 12, "firstILS": 22333.33, "lastILS": 22333.37, "totalILS": 268000}}
    # Serve the fixtures over HTTP rather than intercepting API requests in
    # Playwright's event loop. This mirrors the real JSON wire format even for
    # empty arrays and avoids races between navigation and route callbacks.
    class FixtureHandler(SimpleHTTPRequestHandler):
        def send_json(self, status, payload):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = urlsplit(self.path).path
            if not path.startswith("/api/"):
                if not (DIST / path.lstrip("/")).is_file():
                    self.path = "/index.html"
                return super().do_GET()
            if path == "/api/units" and fail_units:
                return self.send_json(503, {"error": "injected test failure"})
            if path == "/api/documents" and malformed_documents:
                return self.send_json(200, {"unexpected": "not a list"})
            payloads = {
                "/api/units": UNITS,
                "/api/contracts": [contract],
                "/api/documents": [],
                "/api/auth/me": {"id": 1, "username": "qa-fixture", "name": "QA-FIXTURE-OPERATOR", "role": "admin"},
                "/api/contracts/42/payment-plans": plan,
                "/api/settings": {"buildingName": "RIVIERA-QA-FIXTURE"},
                "/api/settings/exchange-rates": {"usdToILS": 3.5, "jodToILS": 4.9},
                "/api/dashboard/notices": [],
                "/api/tenants": [],
            }
            if path not in payloads:
                return self.send_json(404, {"error": "unregistered fixture route"})
            return self.send_json(200, payloads[path])

        def do_POST(self):
            path = urlsplit(self.path).path
            if path != "/api/contracts/42/payment-plans/draft":
                writes.append(("POST", path))
                return self.send_json(405, {"error": "isolated fixture is read-only"})
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            draft_requests.append(body)
            if body["expectedRevision"] != (plan["latest"]["revision"] if plan["latest"] else 0):
                return self.send_json(409, {"error": "stale revision"})
            revision = body["expectedRevision"] + 1
            saved = {"id": revision, "revision": revision, "status": "draft", "total": agreement["total"], "currency": "ILS"}
            plan["latest"] = saved
            plan["revisions"].insert(0, saved)
            plan["installments"] = [{"id": i + 1, **row} for i, row in enumerate(body["rows"])]
            return self.send_json(201, plan)

        def reject_write(self):
            writes.append((self.command, urlsplit(self.path).path))
            return self.send_json(405, {"error": "isolated fixture is read-only"})

        do_PATCH = do_PUT = do_DELETE = reject_write

    server = ThreadingHTTPServer(("127.0.0.1", 4173), partial(FixtureHandler, directory=str(DIST)))
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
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
            # Local HTTP requests do not require browser routing at all.
            # Block external requests with an allowlist at the browser level.
            external_http = re.compile(r"^https?://(?!127\.0\.0\.1:4173(?:/|$))")
            # The allowlist must not match our own HTTP origin. Test the
            # actual rule before opening Chromium, including lookalike hosts.
            assert not external_http.search(BASE + "/units")
            assert not external_http.search(BASE + "/api/contracts")
            assert external_http.search("https://example.invalid/")
            assert external_http.search("http://127.0.0.1:41730/units")
            assert external_http.search("http://127.0.0.1:4173.example.invalid/")
            context.route(external_http, lambda route: route.abort())
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: (errors.append(str(error)), print("BROWSER ERROR:", error, flush=True)))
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
            # CTR-04: exercise the real contract payment draft editor. All
            # requests are served locally; only the draft route may write.
            fail_units = False
            # Isolate the contract editor from the previous print lifecycle/reload.
            page.close()
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(BASE + "/contracts", wait_until="domcontentloaded")
            try:
                expect(page.get_by_text("CTR-QA-42", exact=True)).to_be_visible(timeout=30000)
            except AssertionError:
                print("CONTRACT FIXTURE URL:", page.url, "BODY:", page.locator("body").inner_text()[:1800], "ERRORS:", errors, flush=True)
                raise
            expect(page.locator("[data-print-export]")).to_be_enabled(timeout=30000)
            page.get_by_role("button", name="CTR-QA-42", exact=True).click()
            center=page.get_by_test_id("contract-center")
            center.get_by_role("button", name="اتفاق الدفعات", exact=True).click(timeout=30000)
            dialog = page.get_by_role("dialog").filter(has=page.get_by_role("heading",name=re.compile("^اتفاق الدفعات")))
            expect(dialog).to_contain_text("268,000.00")
            dialog.get_by_role("button", name="إضافة دفعة", exact=True).click()
            dialog.get_by_label("مبلغ الدفعة 1", exact=True).fill("50000")
            dialog.get_by_label("وسيلة دفع الدفعة 1",exact=True).select_option("cheque")
            dialog.get_by_role("button",name="تقسيم المتبقي تلقائياً",exact=True).click()
            dialog.get_by_label("عدد الدفعات التلقائية",exact=True).fill("2")
            dialog.get_by_label("تاريخ أول دفعة تلقائية",exact=True).fill("2026-05-31")
            dialog.get_by_label("وسيلة دفع الدفعات التلقائية",exact=True).select_option("cash")
            dialog.get_by_role("button",name="إضافة الدفعات التلقائية",exact=True).click()
            expect(dialog.get_by_label("وسيلة دفع الدفعة 1",exact=True)).to_have_value("cheque")
            expect(dialog.get_by_label("وسيلة دفع الدفعة 2",exact=True)).to_have_value("cash")
            expect(dialog.get_by_label("مبلغ الدفعة 1",exact=True)).to_have_value("50000")
            expect(dialog.get_by_label("مبلغ الدفعة 2",exact=True)).to_have_value("109000.00")
            expect(dialog.get_by_label("تاريخ الدفعة 3",exact=True)).to_have_value("2026-06-30")
            dialog.get_by_role("button",name="حذف الدفعة 3",exact=True).click()
            dialog.get_by_label("تاريخ الدفعة 2",exact=True).fill("2026-04-11")
            dialog.get_by_label("مبلغ الدفعة 2", exact=True).fill("218001")
            expect(dialog.get_by_role("button", name="حفظ مسودة", exact=True)).to_be_disabled()
            dialog.get_by_label("مبلغ الدفعة 2", exact=True).fill("218000")
            expect(dialog.get_by_role("button", name="حفظ مسودة", exact=True)).to_be_enabled()
            dialog.get_by_role("button", name="حفظ مسودة", exact=True).click()
            expect(dialog).to_have_count(0, timeout=30000)
            assert draft_requests == [{"expectedRevision": 0, "rows": [{"dueDate": "2026-04-11", "amount": "50000","paymentMethod":"cheque"}, {"dueDate": "2026-04-11", "amount": "218000","paymentMethod":"cash"}]}]
            center.get_by_role("button", name="اتفاق الدفعات", exact=True).click()
            expect(dialog.get_by_label("مبلغ الدفعة 2", exact=True)).to_have_value("218000")
            expect(dialog.get_by_label("وسيلة دفع الدفعة 2",exact=True)).to_have_value("cash")
            dialog.get_by_role("button", name="إغلاق جدول الدفعات", exact=True).click()
            expect(dialog).to_have_count(0, timeout=30000)
            expect(center).to_be_visible()
            print("PASS: actual contract draft UI, unequal same-date rows, over-total guard, save and reload")
            malformed_documents = True
            page.reload(wait_until="domcontentloaded")
            expect(page.get_by_text("CTR-QA-42", exact=True)).to_be_visible(timeout=30000)
            expect(page.get_by_text("تعذر تحميل مرفقات العقود", exact=True)).to_be_visible(timeout=30000)
            expect(page.locator("[data-print-export]")).to_be_disabled()
            center.get_by_text("إجراءات أخرى", exact=True).click()
            expect(center.get_by_role("button", name="طباعة", exact=True)).to_be_disabled()
            print("PASS: malformed document response keeps contracts visible and blocks incomplete print/export")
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
