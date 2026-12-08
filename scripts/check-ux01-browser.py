"""Exercise the actual shared components, never a production API."""
from pathlib import Path
import os
import subprocess
import time
import urllib.request
from playwright.sync_api import sync_playwright, expect

ROOT=Path(__file__).resolve().parents[1]
URL="http://127.0.0.1:4176/ux01-fixture.html"
env={**os.environ,"PORT":"4176","BASE_PATH":"/","VITE_API_URL":"http://127.0.0.1:4176"}
with open("/tmp/ux01-vite.log","w+") as log:
    proc=subprocess.Popen(["pnpm","--filter","@workspace/riviera-bms","exec","vite","--host","127.0.0.1","--port","4176","--strictPort"],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
    try:
        for _ in range(100):
            try:
                with urllib.request.urlopen(URL,timeout=1) as r:
                    if r.status==200: break
            except OSError: time.sleep(.3)
        else: raise RuntimeError("local Vite fixture unavailable")
        with sync_playwright() as pw:
            browser=pw.chromium.launch()
            for width in (360,390,1280):
                page=browser.new_page(viewport={"width":width,"height":900})
                page.route("**/*",lambda route: route.continue_() if route.request.url.startswith("http://127.0.0.1:4176/") else route.abort())
                errors=[]
                page.on("pageerror",lambda e: errors.append(str(e)))
                page.goto(URL)
                for size,max_width in (("small",480),("medium",690),("wide",990)):
                    page.get_by_role("button",name=size,exact=True).click()
                    d=page.get_by_role("dialog")
                    expect(d).to_be_visible()
                    assert d.evaluate("(e)=>e.getBoundingClientRect().width")<=min(max_width,width)+1
                    assert d.evaluate("(e)=>e.scrollWidth<=e.clientWidth+2")
                    if size!="wide":
                        d.get_by_role("button",name="إلغاء",exact=True).click()
                date=d.get_by_label("التاريخ",exact=True)
                date.fill("31/02/2026")
                expect(page.locator("#fixture-date")).to_have_text("empty")
                date.press("Tab")
                expect(date).to_have_attribute("aria-invalid","true")
                expect(date).to_have_value("31/02/2026")
                date.fill("٠٧/١٢/٢٠٢٦")
                date.press("Tab")
                expect(page.locator("#fixture-date")).to_have_text("2026-12-07")
                expect(date).to_have_value("07/12/2026")
                # Calendar must preserve selection, month navigation and keyboard dates.
                d.get_by_role("button",name="اختر من التقويم").click()
                grid=page.get_by_role("grid")
                expect(grid).to_be_visible()
                selected=grid.get_by_role("button",name="2026-12-07",exact=True)
                expect(selected.locator("..")).to_have_attribute("aria-selected","true")
                page.get_by_role("button",name="الشهر التالي").click()
                expect(grid.get_by_role("button",name="2027-01-07",exact=True)).to_be_visible()
                page.get_by_role("button",name="الشهر السابق").click()
                selected.focus()
                selected.press("ArrowRight")
                expect(grid.get_by_role("button",name="2026-12-08",exact=True)).to_be_focused()
                grid.get_by_role("button",name="2026-12-08",exact=True).press("Enter")
                expect(page.locator("#fixture-date")).to_have_text("2026-12-08")
                expect(date).to_have_value("08/12/2026")
                date.fill("07/12/2026")
                date.press("Tab")
                expect(page.locator("#fixture-date")).to_have_text("2026-12-07")
                d.get_by_label("المبلغ *").fill("١٬٢٥٠٫٢٥")
                expect(d.locator("[data-money-preview]")).to_have_text("1250.25 ₪")
                d.get_by_label("المستأجر",exact=True).click()
                page.get_by_placeholder("بحث…").fill("T-018")
                page.get_by_role("option",name="شركة الأمل").click()
                expect(page.locator("#fixture-contract")).to_have_text("empty")
                d.get_by_label("العقد",exact=True).click()
                page.get_by_role("option",name="العقد الثاني").click()
                expect(page.locator("#fixture-contract")).to_have_text("000043")
                d.get_by_role("button",name="مراجعة",exact=True).click()
                expect(d.get_by_role("button",name="تأكيد التنفيذ")).to_be_enabled()
                d.get_by_label("المبلغ *").fill("1300")
                expect(d.get_by_role("button",name="تأكيد التنفيذ")).to_be_disabled()
                d.get_by_role("button",name="تعديل",exact=True).click()
                d.get_by_role("button",name="مراجعة",exact=True).click()
                confirm=d.get_by_role("button",name="تأكيد التنفيذ")
                confirm.evaluate("(b)=>{b.click();b.click()}")
                expect(page.locator("#fixture-count")).to_have_text("1")
                expect(d.get_by_role("button",name="إلغاء",exact=True)).to_be_enabled()
                d.get_by_role("button",name="إلغاء",exact=True).click()
                page.locator("#fixture-response").select_option("500")
                page.get_by_role("button",name="medium",exact=True).click()
                d.get_by_role("button",name="مراجعة",exact=True).click()
                d.get_by_role("button",name="تأكيد التنفيذ").click()
                expect(d.get_by_role("alert")).to_contain_text("نتيجة الحفظ غير مؤكدة")
                expect(d.get_by_label("المبلغ *")).to_have_value("1300")
                expect(d.get_by_role("button",name="مراجعة",exact=True)).to_be_disabled()
                assert not errors, errors
                page.close()
            browser.close()
        print("PASS: shared form sizes, strict dates, money, dependent search, stale review, synchronous duplicate lock and uncertain outcome at 360/390/1280px")
    finally:
        import signal
        os.killpg(proc.pid,signal.SIGTERM)
        proc.wait(timeout=10)
