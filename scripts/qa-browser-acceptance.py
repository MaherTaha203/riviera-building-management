"""Isolated end-to-end browser acceptance against the actual built app and API."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
from threading import Thread
from urllib.parse import urlsplit
import tempfile

from openpyxl import load_workbook
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "artifacts/riviera-bms/dist/public"
FRONT = "http://127.0.0.1:4173"
API = "http://127.0.0.1:8099/api"
ROUTES = {
    "dashboard": "لوحة التحكم", "units": "الوحدات", "tenants": "المستأجرون",
    "contracts": "العقود", "receipt-vouchers": "سندات القبض",
    "payment-vouchers": "سندات الصرف", "cash-fund": "الصندوق النقدي",
    "bank-accounts": "الحسابات البنكية", "cheques": "الشيكات",
    "receivables": "الذمم والاستحقاقات", "arrears": "المتابعة والتحصيل",
    "transfers": "التحويلات بين الحسابات", "account-statements": "كشف الحساب",
    "documents": "المستندات", "reports": "التقارير", "financial-reports": "القوائم المالية",
    "audit-log": "سجل التدقيق", "ledger-audit": "تدقيق دفتر الأستاذ",
    "financial-periods": "الفترات المالية", "settings": "الإعدادات",
}

class SPAHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if not (DIST / urlsplit(self.path).path.lstrip("/")).is_file():
            self.path = "/index.html"
        super().do_GET()

def login(page, navigate=True, username="qa-browser-admin", password="local-only-browser-fixture"):
    if navigate:
        page.goto(FRONT + "/account-statements")
        expect(page).to_have_url(re.compile(r"/login$"))
    page.locator('input[name="username"]').fill(username)
    page.locator('input[name="password"]').fill(password)
    page.get_by_role("button", name="تسجيل الدخول", exact=True).click()
    expect(page).to_have_url(re.compile(r"/dashboard$"), timeout=30000)
    expect(page.locator("main h1")).to_have_text("لوحة التحكم", timeout=30000)

def api(page, method, path, body=None, status=200):
    token = page.evaluate("localStorage.getItem('riviera_token')")
    assert token, "browser session missing"
    kwargs = {"method": method, "headers": {"authorization": "Bearer " + token}}
    if body is not None:
        kwargs["data"] = body
    result = page.request.fetch(API + path, **kwargs)
    assert result.status == status, f"{method} {path}: HTTP {result.status} (expected {status}): {result.text()[:500]}"
    return result.json() if result.status != 204 else None

def expect_expired(page):
    expect(page).to_have_url(re.compile(r"/login\?session=expired$"), timeout=30000)
    expect(page.get_by_role("alert")).to_contain_text("انتهت صلاحية جلسة الدخول")
    assert page.evaluate("localStorage.getItem('riviera_token') === null && localStorage.getItem('riviera_user') === null")
    expect(page.locator("[data-permission-role]")).to_have_count(0)
    expect(page.get_by_role("main").get_by_role("button", name="تسجيل الدخول", exact=True)).to_be_visible()

def exercise_expired_sessions(page):
    # Reproduce the production screenshot: a stored user and legacy token
    # survive a deploy but the API refuses the old credential.
    page.goto(FRONT + "/login")
    page.evaluate("""() => {
        localStorage.setItem('riviera_token', 'legacy-token-without-session');
        localStorage.setItem('riviera_user', JSON.stringify({id:1,name:'Legacy',role:'manager'}));
    }""")
    page.goto(FRONT + "/dashboard")
    expect_expired(page)
    login(page, navigate=False)
    # Revoke a genuine isolated session on the server, then revisit a protected
    # page with the old browser storage still present.
    api(page, "POST", "/auth/logout")
    page.goto(FRONT + "/dashboard")
    expect_expired(page)
    login(page, navigate=False)
    assert api(page, "GET", "/auth/me")["role"] == "admin"
    print("PASS: legacy and revoked sessions redirect, clear storage, and allow fresh login")

def seed_from_browser(page):
    # Actually exercise the form and its save action for both master-data pages.
    page.goto(FRONT + "/units")
    expect(page.locator("main h1")).to_have_text("الوحدات")
    page.get_by_role("button", name="إضافة وحدة", exact=True).first.click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_role("button", name="إضافة", exact=True).click()
    expect(dialog.get_by_label("رقم الوحدة *")).to_be_focused()
    expect(dialog.get_by_label("رقم الوحدة *")).to_have_attribute("aria-invalid","true")
    dialog.get_by_label("رقم الوحدة *").fill("000042")
    dialog.get_by_label("الطابق *").fill("1")
    dialog.get_by_label("المساحة (م²) *").fill("52.5")
    dialog.get_by_text("الوصف والملاحظات",exact=True).click()
    dialog.get_by_label("الوصف").fill("QA-ISOLATED-UNIT")
    # Submit twice in the same JS turn; exactly one request may reach the API.
    posts=[]
    def track(request):
        if request.method=="POST" and request.url==API+"/units": posts.append(request.url)
    page.on("request",track)
    dialog.locator("form").evaluate("(f)=>{f.requestSubmit();f.requestSubmit()}")
    expect(dialog).not_to_be_visible(timeout=20000)
    page.remove_listener("request",track)
    assert len(posts)==1, posts
    expect(dialog).not_to_be_visible(timeout=20000)
    expect(page.locator("main")).to_contain_text("000042")
    unit = next(u for u in api(page, "GET", "/units") if u["unitNumber"] == "000042")
    page.goto(FRONT + "/tenants")
    page.get_by_role("button", name="إضافة مستأجر", exact=True).first.click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("الاسم *").fill("QA-ISOLATED-TENANT")
    dialog.get_by_label("رقم الهاتف *").fill("0000000000")
    dialog.get_by_role("button", name="إضافة", exact=True).click()
    expect(dialog).not_to_be_visible(timeout=20000)
    expect(page.locator("main")).to_contain_text("QA-ISOLATED-TENANT")
    tenant = next(t for t in api(page, "GET", "/tenants") if t["name"] == "QA-ISOLATED-TENANT")
    contract = api(page, "POST", "/contracts", {
        "tenantId": tenant["id"], "unitId": unit["id"], "startDate": "2026-01-01",
        "endDate": "2026-12-31", "rentAmount": 12000, "currency": "ILS",
        "exchangeRate": 1, "paymentFrequency": "monthly", "rentBasis": "annual",
        "paymentCount": 12,
    }, 201)
    # Generation is explicit, never automatic; only Jan and Feb should post.
    charges = api(page, "POST", "/rent-charges/generate", {
        "contractId": contract["id"], "upToDate": "2026-02-28"
    }, 201)
    assert len(charges) == 2
    assert [float(c["amountILS"]) for c in charges] == [1000, 1000]
    receipt = api(page, "POST", "/receipt-vouchers", {
        "date": "2026-02-15", "payerName": tenant["name"], "tenantId": tenant["id"],
        "contractId": contract["id"], "amount": 300, "currency": "ILS",
        "exchangeRate": 1, "amountILS": 300, "paymentMethod": "cash",
    }, 201)
    stmt = api(page, "GET", f"/account-statements?tenantId={tenant['id']}")
    assert (stmt["totalDebit"], stmt["totalCredit"], stmt["closingBalance"]) == (2000, 300, 1700)
    tb = api(page, "GET", "/reports/trial-balance")
    assert abs(float(tb["totalDebit"]) - float(tb["totalCredit"])) < .005
    print("PASS: UI unit/tenant creation, annual contract, manual 2-month generation, FIFO receipt and balanced ledger")
    return tenant, receipt


def inspect_table_geometry(page, route, selector="[data-rv-table]", require_tables=False):
    # Measure rendered geometry, not merely the presence of text in a row.
    # Tables may scroll horizontally within their own wrapper, never lose cells.
    result=page.evaluate("""(selector) => {
      const failures=[];
      let tables=0, cells=0, rows=0;
      for(const table of document.querySelectorAll(selector)){
        if(!table.getClientRects().length || table.getBoundingClientRect().width===0) continue;
        tables++;
        const heads=table.tHead?.rows[table.tHead.rows.length-1]?.cells;
        const simple=heads && [...heads].every(h=>h.colSpan===1 && h.rowSpan===1);
        const rects=simple?[...heads].map(h=>h.getBoundingClientRect()):[];
        for(const row of table.rows){
          if(!row.getClientRects().length) continue;
          rows++;
          let col=0;
          for(const cell of row.cells){
            cells++;
            const style=getComputedStyle(cell);
            if(style.display!=="table-cell") failures.push("display "+style.display+" for "+cell.textContent?.slice(0,35));
            if(simple && !table.tHead.contains(row)){
              const span=cell.colSpan, group=rects.slice(col,col+span);
              if(group.length!==span) failures.push("extra column "+col);
              else{
                const actual=cell.getBoundingClientRect();
                const left=Math.min(...group.map(r=>r.left)), right=Math.max(...group.map(r=>r.right));
                if(Math.abs(actual.left-left)>3 || Math.abs(actual.right-right)>3) failures.push("column "+col+" geometry "+cell.textContent?.slice(0,35));
                if(span===1 && cell.textContent?.trim() && heads[col].matches(".rv-money,.rv-center")){
                  const expected=heads[col].classList.contains("rv-money")?"left":"center";
                  if(style.textAlign!==expected) failures.push("column "+col+" alignment "+style.textAlign+" != "+expected+" "+cell.textContent.slice(0,35));
                }
              }
            }
            col+=cell.colSpan;
          }
          if(simple && !table.tHead.contains(row) && col!==heads.length) failures.push("column count "+col+" / "+heads.length);
        }
      }
      return {tables,cells,rows,failures};
    }""", selector)
    assert not result["failures"], f"{route}: {result}"
    if require_tables:
        assert result["tables"]>0 and result["cells"]>0, f"{route}: no rendered data tables"
    return result["cells"]


def inspect_visual_layout(page, route, widths):
    viewport=page.viewport_size
    checked=0
    for width in widths:
        page.set_viewport_size({"width":width,"height":viewport["height"]})
        page.evaluate("() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
        icon=page.locator("main h1 > svg")
        expect(icon).to_have_count(1)
        size=icon.bounding_box()
        assert size and abs(size["width"]-24)<1 and abs(size["height"]-24)<1, (route,width,size)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 2"), (route,width,"viewport overflow")
        checked+=inspect_table_geometry(page,f"{route}@{width}")
    page.set_viewport_size(viewport)
    return checked


def inspect_statement_outputs(page, tenant):
    statement=api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))
    table=page.locator("main [data-rv-table]").filter(has=page.get_by_role("columnheader",name="مدين (استحقاق)",exact=True))
    expect(table).to_have_count(1)
    expect(table.locator("tbody tr")).to_have_count(len(statement["entries"]))
    def money_text(value):
        return f"{float(value):,.2f}"
    for i, entry in enumerate(statement["entries"]):
        cells=table.locator("tbody tr").nth(i).locator("td")
        expect(cells).to_have_count(6)
        expect(cells.nth(2)).to_contain_text(entry["description"])
        for j,key in [(3,"debit"),(4,"credit"),(5,"balance")]:
            expect(cells.nth(j)).to_contain_text(money_text(entry[key]) if key=="balance" or entry[key]>0 else "—")
            assert cells.nth(j).evaluate("(el)=>getComputedStyle(el).textAlign")=="left"
    footer=table.locator("tfoot td")
    expect(footer).to_have_count(4)
    for i,key in [(1,"totalDebit"),(2,"totalCredit"),(3,"closingBalance")]:
        expect(footer.nth(i)).to_contain_text(money_text(statement[key]))
    inspect_table_geometry(page,"tenant statement",require_tables=True)
    assert table.evaluate("(el)=>getComputedStyle(el.parentElement.parentElement).paddingInlineStart")== "0px", "table card must remain flush on desktop"
    # Intercept the browser print dialog only, then inspect the real React
    # print portal with print media styles and compare its accounting totals.
    page.evaluate("window.__visPrints=0; window.print=()=>{window.__visPrints++}")
    page.locator("[data-print-export]").click()
    page.get_by_role("menuitem",name="طباعة الكشف",exact=True).click()
    page.wait_for_function("window.__visPrints === 1",timeout=15000)
    printed=page.get_by_test_id("printed-account-statement")
    expect(printed).to_have_count(1)
    expect(printed.locator("thead th")).to_have_count(7)
    expect(printed.locator("thead th").nth(4)).to_have_text("مدين (استحقاق)")
    page.emulate_media(media="print")
    try:
        expect(printed).to_be_visible(timeout=15000)
        expect(printed.locator("tbody tr")).to_have_count(len(statement["entries"]))
        totals=printed.locator("tfoot td")
        for i,key in [(1,"totalDebit"),(2,"totalCredit"),(3,"closingBalance")]:
            expect(totals.nth(i)).to_contain_text(money_text(statement[key]))
        inspect_table_geometry(page,"print statement","#print-root .print-table",require_tables=True)
    finally:
        page.emulate_media(media="screen")
        page.evaluate("window.dispatchEvent(new Event('afterprint'))")
    print("PASS VIS-05: actual statement rows, header geometry, screen and print footer totals match API")


def export_statement(page, tenant):
    page.goto(FRONT + "/account-statements")
    page.get_by_role("combobox").first.click()
    page.get_by_role("option", name=tenant["name"], exact=True).click()
    page.get_by_role("button", name="بحث", exact=True).click()
    expect(page.locator("main")).to_contain_text("1,700")
    button = page.locator("[data-print-export]")
    expect(button).to_be_enabled(timeout=30000)
    button.click()
    with page.expect_download() as download:
        page.get_by_role("menuitem", name="Excel (.xlsx)", exact=True).click()
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "statement.xlsx"
        download.value.save_as(path)
        book = load_workbook(path)
        try:
            sheet = book.active
            rows = list(sheet.values)
            totals = next(row for row in rows if row[1] == "الإجماليات والرصيد الختامي")
            assert totals[2:5] == (2000, 300, 1700), totals
        finally:
            book.close()
    inspect_statement_outputs(page,tenant)
    print("PASS: real tenant statement XLSX totals equal server ledger/statement")

def exercise_adjustment(page, tenant):
    # Real UI, real API, isolated PostgreSQL. The existing first charge has
    # 300 ILS allocated; a 100 ILS discount must not be a receipt or expense.
    before=api(page,"GET","/dashboard/summary")
    charges=api(page,"GET",f"/rent-charges?tenantId={tenant['id']}")
    charge=charges[0]
    assert charge["amountILS"]==1000 and charge["allocatedILS"]==300
    page.goto(FRONT+"/receivables")
    row=page.locator("tbody tr").filter(has_text=tenant["name"]).first
    row.get_by_role("button",name="عرض الاستحقاق",exact=True).click()
    center=page.get_by_test_id("tenant-center")
    center.get_by_text("التعديلات والإجراءات المحاسبية",exact=True).click()
    center.get_by_role("button",name="تعديل مالي",exact=True).click()
    dialog=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل مالي على المستأجر"))
    expect(dialog.get_by_role("heading",name="تعديل مالي على المستأجر")).to_be_visible()
    dialog.get_by_label("المبلغ بالشيكل").fill("100")
    dialog.get_by_label("سبب التعديل *").fill("QA browser discount")
    expect(dialog.get_by_role("button",name="مراجعة",exact=True)).to_be_enabled(timeout=30000)
    dialog.get_by_role("button",name="مراجعة",exact=True).click()
    confirm=dialog.get_by_role("button",name="تأكيد التنفيذ",exact=True)
    confirm.evaluate("(b)=>{b.click();b.click()}")
    expect(dialog).not_to_be_visible(timeout=30000)
    expect(center).to_be_visible()
    expect(center.get_by_test_id("tenant-charge-"+str(charge["id"]))).to_contain_text("900.00")
    center.get_by_text("التعديلات والإجراءات المحاسبية",exact=True).click()
    center.get_by_role("button",name="سجل التعديلات",exact=True).click()
    expect(center).to_contain_text("QA browser discount")
    events=api(page,"GET",f"/rent-charges/{charge['id']}/adjustments")
    assert len(events)==1 and float(events[0]["deltaILS"])==-100
    stmt=api(page,"GET",f"/account-statements?tenantId={tenant['id']}")
    assert (stmt["totalDebit"],stmt["totalCredit"],stmt["closingBalance"])==(2000,400,1600)
    assert len([e for e in stmt["entries"] if e["referenceType"]=="charge_adjustment" and e["credit"]==100])==1
    after=api(page,"GET","/dashboard/summary")
    for key in ("cashBalanceILS","totalBankBalanceILS","monthlyReceiptsILS","monthlyPaymentsILS"):
        assert before[key]==after[key],key
    assert after["activeContractNetTotalILS"]==before["activeContractNetTotalILS"]-100
    page.goto(FRONT+"/account-statements")
    page.get_by_role("combobox").first.click()
    page.get_by_role("option",name=tenant["name"],exact=True).click()
    page.get_by_role("button",name="بحث",exact=True).click()
    expect(page.locator("main")).to_contain_text("QA browser discount")
    expect(page.locator("main")).to_contain_text("1,600")
    button=page.locator("[data-print-export]")
    expect(button).to_be_enabled(timeout=30000)
    button.click()
    with page.expect_download() as download:
        page.get_by_role("menuitem",name="Excel (.xlsx)",exact=True).click()
    with tempfile.TemporaryDirectory() as folder:
        dest=Path(folder)/"adjusted-statement.xlsx"
        download.value.save_as(dest)
        book=load_workbook(dest)
        try:
            rows=list(book.active.values)
            assert any("QA browser discount" in str(row[1]) for row in rows if len(row)>1)
            totals=next(row for row in rows if row[1]=="الإجماليات والرصيد الختامي")
            assert totals[2:5]==(2000,400,1600)
        finally:
            book.close()
    print("PASS: real adjustment dialog, double-click guard, no cash effect, statement and XLSX parity")

def exercise_tenant_center(page, tenant):
    # Second tenant has its own distinct contract/charge/receipt. Scope must
    # survive deep links, exports, filter preferences and return navigation.
    other=api(page,"POST","/tenants",{"name":"QA-OTHER-TENANT","type":"individual","phone":"0000000001"},201)
    unit=api(page,"POST","/units",{"unitNumber":"QA-OTHER-UNIT","type":"office","floor":"1","area":30,"status":"vacant"},201)
    contract=api(page,"POST","/contracts",{"tenantId":other["id"],"unitId":unit["id"],"startDate":"2026-01-01","endDate":"2026-12-31","rentAmount":12000,"currency":"ILS","exchangeRate":1,"paymentFrequency":"monthly","rentBasis":"annual","paymentCount":12},201)
    api(page,"POST","/rent-charges/generate",{"contractId":contract["id"],"upToDate":"2026-01-31"},201)
    api(page,"POST","/receipt-vouchers",{"date":"2026-01-15","payerName":other["name"],"tenantId":other["id"],"contractId":contract["id"],"amount":10,"currency":"ILS","exchangeRate":1,"amountILS":10,"paymentMethod":"cash"},201)
    page.goto(FRONT+"/tenants")
    page.get_by_role("button",name=tenant["name"],exact=True).click()
    center=page.get_by_test_id("tenant-center")
    expect(center).to_contain_text(tenant["name"])
    expect(center).to_contain_text("1,600")
    center.get_by_text("إدارة بيانات المستأجر",exact=True).click()
    center.get_by_role("button",name="تعديل بيانات المستأجر",exact=True).click()
    editor=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل مستأجر",exact=True))
    editor.get_by_label("ملاحظات").fill("QA center edit")
    editor.get_by_role("button",name="حفظ التعديلات",exact=True).click()
    expect(editor).not_to_be_visible()
    expect(center).to_contain_text("QA center edit")
    assert api(page,"GET","/tenants/"+str(tenant["id"]))["notes"]=="QA center edit"
    center.get_by_role("tab",name="الاستحقاقات",exact=True).click()
    expect(center.locator("[data-testid^=tenant-charge-]")).to_have_count(2)
    expect(center.get_by_role("button",name="تعديل مالي",exact=True)).to_have_count(0)
    center.get_by_text("إدارة الاستحقاقات",exact=True).click()
    center.get_by_role("button",name="إنشاء الاستحقاقات",exact=True).click()
    gen=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="توليد استحقاقات الإيجار"))
    expect(gen.locator("#generation-from")).to_have_value("2026-01-01")
    gen.locator("#generation-from").fill("2026-03-01")
    gen.locator("#generation-to").fill("2026-03-31")
    gen.get_by_role("button",name="توليد",exact=True).click()
    expect(gen).not_to_be_visible(timeout=30000)
    expect(center.locator("[data-testid^=tenant-charge-]")).to_have_count(3)
    charges=api(page,"GET","/rent-charges?tenantId="+str(tenant["id"]))
    march=next(c for c in charges if c["dueDate"]=="2026-03-01")
    center.get_by_test_id("tenant-charge-"+str(march["id"])).click()
    center.get_by_text("التعديلات والإجراءات المحاسبية",exact=True).click()
    center.get_by_role("button",name="إلغاء الاستحقاق",exact=True).click()
    confirm=page.get_by_role("alertdialog")
    confirm.get_by_role("button",name="إلغاء الاستحقاق",exact=True).click()
    expect(confirm).not_to_be_visible(timeout=30000)
    expect(center.get_by_test_id("tenant-charge-"+str(march["id"]))).to_contain_text("ملغى")
    stmt=api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))
    assert stmt["closingBalance"]==1600,stmt["closingBalance"]
    assert api(page,"GET","/account-statements?tenantId="+str(other["id"]))["closingBalance"]==990
    # Related destinations are scoped, with an explicit return to the profile.
    for tab,label,route in [
        ("العقود","إدارة العقود المرتبطة","contracts"),
        ("سندات القبض","إدارة سندات القبض المرتبطة","receipt-vouchers"),
        ("الشيكات","إدارة الشيكات المرتبطة","cheques"),
        ("المستندات","إدارة مستندات المستأجر","documents"),
        ("كشف الحساب","كشف الحساب الكامل والطباعة والتصدير","account-statements"),
    ]:
        center.get_by_role("tab",name=tab,exact=True).click()
        center.get_by_role("button",name=label,exact=True).click()
        expect(page).to_have_url(FRONT+"/"+route+"?tenantId="+str(tenant["id"]))
        banner=page.get_by_test_id("tenant-context-banner")
        expect(banner).to_contain_text(tenant["name"])
        expect(page.locator("main tbody")).not_to_contain_text(other["name"]) if route in ("contracts","receipt-vouchers") else None
        if route=="account-statements":
            expect(page.locator("main")).to_contain_text("1,600")
        banner.get_by_role("button",name="ملف المستأجر",exact=True).click()
        expect(center).to_contain_text(tenant["name"])
    print("PASS UX-02: shared tenant profile, edit, generation, cancellation, scoped destinations and independent tenant balances")

def exercise_entity_centers(page, tenant):
    contracts=api(page,"GET","/contracts")
    contract=next(c for c in contracts if c["tenantId"]==tenant["id"])
    other=next(c for c in contracts if c["tenantId"]!=tenant["id"])
    unit=next(u for u in api(page,"GET","/units") if u["id"]==contract["unitId"])
    before=api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))["closingBalance"]
    page.goto(FRONT+"/contracts")
    row=page.locator("tbody tr").filter(has_text=contract["contractNumber"])
    expect(row.get_by_role("button",name="جدول الدفعات")).to_have_count(0)
    row.get_by_role("button",name=contract["contractNumber"],exact=True).click()
    center=page.get_by_test_id("contract-center")
    expect(center).to_contain_text(tenant["name"])
    expect(center).to_contain_text(unit["unitNumber"])
    expect(center).not_to_contain_text(other["contractNumber"])
    center.get_by_role("button",name="تعديل بيانات العقد",exact=True).click()
    editor=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل بيانات العقد",exact=True))
    editor.locator("#notes").fill("QA UX03 contract notes")
    editor.get_by_role("button",name="حفظ التعديلات",exact=True).click()
    expect(editor).not_to_be_visible(timeout=30000)
    expect(center).to_contain_text("QA UX03 contract notes")
    assert api(page,"GET","/contracts/"+str(contract["id"]))["notes"]=="QA UX03 contract notes"
    center.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
    plan=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name=re.compile("^اتفاق الدفعات")))
    expect(plan.get_by_text("إجمالي العقد",exact=False)).to_be_visible(timeout=30000)
    plan.get_by_role("button",name="إغلاق جدول الدفعات").click()
    expect(center).to_be_visible()
    center.get_by_text("إجراءات أخرى",exact=True).click()
    center.get_by_role("button",name="المرفقات",exact=True).click()
    attachments=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name=re.compile("^مرفقات العقد")))
    expect(attachments).to_contain_text("لا توجد مرفقات")
    attachments.get_by_role("button",name="إغلاق مرفقات العقد",exact=True).click()
    center.get_by_role("button",name=unit["unitNumber"],exact=True).click()
    unit_center=page.get_by_test_id("unit-center")
    expect(unit_center).to_contain_text(contract["contractNumber"])
    expect(unit_center).not_to_contain_text(other["contractNumber"])
    expect(unit_center.get_by_role("button",name="حذف الوحدة",exact=True)).to_be_disabled()
    unit_center.get_by_role("button",name="تعديل الوحدة",exact=True).click()
    editor=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل وحدة",exact=True))
    editor.get_by_text("الوصف والملاحظات",exact=True).click()
    editor.get_by_label("الوصف").fill("QA UX03 unit notes")
    editor.get_by_role("button",name="حفظ التعديلات",exact=True).click()
    expect(editor).not_to_be_visible(timeout=30000)
    expect(unit_center).to_contain_text("QA UX03 unit notes")
    unit_center.get_by_role("button",name="إدارة عقود الوحدة",exact=True).click()
    expect(page).to_have_url(FRONT+"/contracts?unitId="+str(unit["id"]))
    expect(page.locator("tbody")).to_contain_text(contract["contractNumber"])
    expect(page.locator("tbody")).not_to_contain_text(other["contractNumber"])
    page.get_by_role("button",name=contract["contractNumber"],exact=True).click()
    center.get_by_role("button",name=tenant["name"],exact=True).click()
    tenant_center=page.get_by_test_id("tenant-center")
    expect(tenant_center).to_contain_text(tenant["name"])
    tenant_center.get_by_role("tab",name="العقود",exact=True).click()
    tenant_center.get_by_role("button",name=contract["contractNumber"]+" · "+unit["unitNumber"],exact=True).click()
    expect(center).to_contain_text(contract["contractNumber"])
    expect(center).not_to_contain_text(other["contractNumber"])
    assert api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))["closingBalance"]==before
    # A mismatched contextual URL must not expose another contract's actions.
    page.goto(FRONT+"/contracts?tenantId="+str(tenant["id"])+"&contractId="+str(other["id"]))
    expect(center).to_contain_text("العقد غير متاح في هذا السياق")
    expect(center.locator("[data-permission=write]")).to_have_count(0)
    print("PASS UX-03: contract and unit profiles, existing editors/plan/attachments, scoped records, navigation and unchanged balance")

def exercise_financial_centers(page, tenant):
    contract=next(c for c in api(page,"GET","/contracts") if c["tenantId"]==tenant["id"])
    bank=api(page,"POST","/bank-accounts",{"bankName":"QA UX04 Bank","accountNumber":"QA04001","accountName":"QA UX04","currency":"ILS"},201)
    bank=api(page,"GET","/bank-accounts/"+str(bank["id"]))
    assert bank["ledgerAccountId"] is not None
    initial_cash=api(page,"GET","/cash-fund")["balanceILS"]
    initial_stmt=api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))["closingBalance"]
    receipt=api(page,"POST","/receipt-vouchers",{"date":"2026-04-01","payerName":tenant["name"],"tenantId":tenant["id"],"contractId":contract["id"],"amount":40,"currency":"ILS","exchangeRate":1,"amountILS":40,"paymentMethod":"cash"},201)
    payment=api(page,"POST","/payment-vouchers",{"date":"2026-04-01","beneficiaryName":"QA UX04 Payment","category":"صيانة","amount":5,"currency":"ILS","exchangeRate":1,"amountILS":5,"paymentMethod":"cash"},201)
    assert api(page,"GET","/cash-fund")["balanceILS"]==initial_cash+35
    page.goto(FRONT+"/cash-fund")
    row=page.locator("tbody tr").filter(has_text=receipt["voucherNumber"])
    row.get_by_role("button").click()
    center=page.get_by_test_id("receipt-center")
    expect(center).to_contain_text(receipt["voucherNumber"])
    expect(center.get_by_role("button",name="طباعة",exact=True)).to_be_enabled()
    center.get_by_role("button",name="إلغاء السند",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="حذف",exact=True).click()
    expect(center).to_have_count(0)
    assert api(page,"GET","/cash-fund")["balanceILS"]==initial_cash-5
    assert api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))["closingBalance"]==initial_stmt
    page.goto(FRONT+"/payment-vouchers?voucherId="+str(payment["id"]))
    center=page.get_by_test_id("payment-center")
    expect(center).to_contain_text("QA UX04 Payment")
    center.get_by_role("button",name="إلغاء السند",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="حذف",exact=True).click()
    expect(center).to_have_count(0)
    assert api(page,"GET","/cash-fund")["balanceILS"]==initial_cash
    receipt=api(page,"POST","/receipt-vouchers",{"date":"2026-04-01","payerName":tenant["name"],"tenantId":tenant["id"],"contractId":contract["id"],"amount":25,"currency":"ILS","exchangeRate":1,"amountILS":25,"paymentMethod":"cheque","bankAccountId":bank["id"],"chequeNumber":"QA-UX04-CHEQUE","bankName":bank["bankName"],"chequeDate":"2026-04-01","dueDate":"2026-04-02","accountHolderName":tenant["name"]},201)
    linked=api(page,"GET","/receipt-vouchers/"+str(receipt["id"]))
    assert linked["chequeId"] and linked["chequeStatus"]=="pending"
    assert api(page,"GET","/bank-accounts/"+str(bank["id"]))["balanceILS"]==0
    page.goto(FRONT+"/receipt-vouchers?voucherId="+str(receipt["id"]))
    page.get_by_test_id("receipt-center").get_by_role("button",name="QA-UX04-CHEQUE",exact=True).click()
    center=page.get_by_test_id("cheque-center")
    expect(center.get_by_role("button",name="حذف الشيك",exact=True)).to_be_disabled()
    center.get_by_role("button",name="محصل",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="تأكيد",exact=True).click()
    expect(center).to_be_visible(timeout=30000)
    expect(center.get_by_role("button",name="محصل",exact=True)).to_have_count(0)
    assert api(page,"GET","/bank-accounts/"+str(bank["id"]))["balanceILS"]==25
    assert api(page,"GET","/account-statements?tenantId="+str(tenant["id"]))["closingBalance"]==initial_stmt-25
    center.get_by_role("button",name=receipt["voucherNumber"],exact=True).click()
    expect(page.get_by_test_id("receipt-center").get_by_role("button",name="إلغاء السند",exact=True)).to_be_disabled()
    cash=next(a for a in api(page,"GET","/ledger/accounts") if a["kind"]=="cash")
    transfer=api(page,"POST","/transfers",{"fromAccountId":bank["ledgerAccountId"],"toAccountId":cash["id"],"amountILS":10,"txnDate":"2026-04-03","reference":"QA UX04 Transfer"},201)
    assert api(page,"GET","/cash-fund")["balanceILS"]==initial_cash+10
    page.goto(FRONT+"/transfers?transferId="+str(transfer["id"]))
    center=page.get_by_test_id("transfer-center")
    expect(center).to_contain_text("QA UX04 Transfer")
    center.get_by_role("button",name="إلغاء التحويل",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="حذف",exact=True).click()
    expect(center).to_have_count(0)
    assert api(page,"GET","/cash-fund")["balanceILS"]==initial_cash
    assert api(page,"GET","/bank-accounts/"+str(bank["id"]))["balanceILS"]==25
    page.goto(FRONT+"/bank-accounts?bankId="+str(bank["id"]))
    center=page.get_by_test_id("bank-center")
    expect(center).to_contain_text("QA UX04 Bank")
    center.get_by_role("button",name="كشف حساب دفتر الأستاذ",exact=True).click()
    expect(page).to_have_url(FRONT+"/financial-reports?accountId="+str(bank["ledgerAccountId"]))
    expect(page.get_by_role("tab",name="كشف حساب",exact=True)).to_have_attribute("aria-selected","true")
    expect(page.locator("main")).to_contain_text("QA UX04")
    assert abs(float(api(page,"GET","/reports/trial-balance")["totalDebit"])-float(api(page,"GET","/reports/trial-balance")["totalCredit"]))<.005
    print("PASS UX-04: source navigation, cash receipt/payment reversal, linked cheque clearing exactly once, transfer reversal, bank ledger and balance parity")

    # REL-F04 — all bank readers must agree, including live transfers. Exact
    # quarter-shekel amounts avoid floating-point ambiguity in these assertions.
    bank2=api(page,"POST","/bank-accounts",{"bankName":"QA UX04 Bank 2","accountNumber":"QA04002","accountName":"QA Settlement","currency":"ILS"},201)
    bank2=api(page,"GET","/bank-accounts/"+str(bank2["id"]))
    assert bank2["ledgerAccountId"] is not None

    def assert_bank_parity(expected1,expected2,expected_cash):
        banks=api(page,"GET","/bank-accounts")
        ledger={a["id"]:a["balanceILS"] for a in api(page,"GET","/ledger/accounts")}
        for b,expected in [(bank,expected1),(bank2,expected2)]:
            row=next(a for a in banks if a["id"]==b["id"])
            assert row["balanceILS"]==expected
            assert api(page,"GET","/bank-accounts/"+str(b["id"]))["balanceILS"]==expected
            assert ledger[b["ledgerAccountId"]]==expected
        summary=api(page,"GET","/dashboard/summary")
        assert abs(summary["totalBankBalanceILS"]-sum(b["balanceILS"] for b in banks))<.005
        assert summary["cashBalanceILS"]==expected_cash
        assert api(page,"GET","/cash-fund")["balanceILS"]==expected_cash
        reconciliation=api(page,"GET","/ledger/reconcile")["lines"]
        for b in (bank,bank2):
            line=next(a for a in reconciliation if a["accountId"]==b["ledgerAccountId"])
            assert line["match"] and abs(line["deltaILS"])<.005, line

    assert_bank_parity(25,0,initial_cash)
    inbound=api(page,"POST","/transfers",{"fromAccountId":cash["id"],"toAccountId":bank2["ledgerAccountId"],"amountILS":10.25,"txnDate":"2026-04-03"},201)
    assert_bank_parity(25,10.25,initial_cash-10.25)
    between=api(page,"POST","/transfers",{"fromAccountId":bank2["ledgerAccountId"],"toAccountId":bank["ledgerAccountId"],"amountILS":3.25,"txnDate":"2026-04-03"},201)
    assert_bank_parity(28.25,7,initial_cash-10.25)
    api(page,"DELETE","/bank-accounts/"+str(bank2["id"]),status=409)
    api(page,"DELETE","/transfers/"+str(between["id"]),status=204)
    assert_bank_parity(25,10.25,initial_cash-10.25)
    api(page,"DELETE","/transfers/"+str(inbound["id"]),status=204)
    assert_bank_parity(25,0,initial_cash)
    api(page,"DELETE","/bank-accounts/"+str(bank2["id"]),status=409)

    # A transport error must not be presented as zero or an empty bank register.
    bank_url=API+"/bank-accounts"
    def fail_bank(route):
        if route.request.method=="GET":
            route.abort()
        else:
            route.continue_()
    page.route(bank_url,fail_bank)
    try:
        page.goto(FRONT+"/bank-accounts")
        expect(page.get_by_role("alert").filter(has_text="تعذّر تحميل الأرصدة البنكية")).to_be_visible(timeout=30000)
        expect(page.get_by_text("إجمالي الأرصدة البنكية",exact=True)).to_have_count(0)
        expect(page.get_by_text("لا توجد حسابات بنكية",exact=True)).to_have_count(0)
    finally:
        page.unroute(bank_url,fail_bank)
    page.get_by_role("button",name="إعادة المحاولة",exact=True).click()
    expect(page.get_by_text("إجمالي الأرصدة البنكية",exact=True)).to_be_visible(timeout=30000)
    print("PASS REL-F04: bank/cash/dashboard/ledger parity, cross-bank transfers, reversals, history protection and failure recovery")

def exercise_standalone_cheque(page, tenant):
    bank=next(b for b in api(page,"GET","/bank-accounts") if b["accountNumber"]=="QA04001")
    tid=tenant["id"]
    stmt=lambda:api(page,"GET","/account-statements?tenantId="+str(tid))["closingBalance"]
    balance=lambda:api(page,"GET","/bank-accounts/"+str(bank["id"]))["balanceILS"]
    before=stmt()
    bank_before=balance()
    initial_receipts=len(api(page,"GET","/receipt-vouchers"))
    c=api(page,"POST","/cheques",{"chequeNumber":"QA-REL-F01","type":"incoming","amount":15,"currency":"ILS","exchangeRate":1,"amountILS":15,"bankName":bank["bankName"],"chequeDate":"2026-04-03","dueDate":"2026-04-04","drawerName":tenant["name"],"tenantId":tid,"bankAccountId":bank["id"]},201)
    path="/cheques/"+str(c["id"])
    api(page,"PATCH",path,{"status":"cleared"},409)
    assert stmt()==before and balance()==bank_before and api(page,"GET",path)["status"]=="pending"
    api(page,"POST","/receipt-vouchers",{"date":"2026-04-03","payerName":tenant["name"],"tenantId":tid,"amount":15,"currency":"ILS","exchangeRate":1,"amountILS":15,"paymentMethod":"cheque","bankAccountId":bank["id"],"chequeNumber":c["chequeNumber"],"bankName":bank["bankName"],"chequeDate":c["chequeDate"],"dueDate":c["dueDate"]},409)
    page.goto(FRONT+"/cheques?chequeId="+str(c["id"]))
    center=page.get_by_test_id("cheque-center")
    expect(center.get_by_role("button",name="محصل",exact=True)).to_have_count(0)
    center.get_by_role("button",name="إنشاء سند قبض",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="تأكيد",exact=True).click()
    expect(center.get_by_role("button",name="محصل",exact=True)).to_be_enabled(timeout=30000)
    linked=api(page,"GET",path)
    receipt_id=linked["receiptVoucherId"]
    assert linked["status"]=="pending" and receipt_id
    assert api(page,"POST",path+"/receipt",{"date":"2026-04-03"},200)["receiptVoucherId"]==receipt_id
    assert len(api(page,"GET","/receipt-vouchers"))==initial_receipts+1
    assert api(page,"GET","/receipt-vouchers/"+str(receipt_id))["chequeId"]==c["id"]
    assert stmt()==before and balance()==bank_before
    api(page,"PATCH",path,{"status":"cleared"})
    api(page,"PATCH",path,{"status":"cleared"})
    assert stmt()==before-15 and balance()==bank_before+15
    api(page,"PATCH",path,{"status":"bounced"})
    assert stmt()==before and balance()==bank_before
    api(page,"PATCH",path,{"status":"cleared"})
    assert stmt()==before-15 and balance()==bank_before+15
    api(page,"PATCH",path,{"status":"bounced"})
    assert stmt()==before and balance()==bank_before
    print("PASS REL-F01: standalone guard, duplicate receipt refusal, existing cheque link, idempotent clear and bounce parity")

def exercise_financial_periods(page):
    before=api(page,"GET","/reports/trial-balance?asOf=2026-04-30")
    audit=lambda:api(page,"GET","/reports/audit-trail?from=2026-04-01&to=2026-04-30&limit=1000")
    existing=audit()
    assert existing and all(m["periodId"] is None for m in existing)
    p=api(page,"POST","/financial-periods",{"label":"QA REL-F02 April","startDate":"2026-04-01","endDate":"2026-04-30"},201)
    path="/financial-periods/"+str(p["id"])
    assert api(page,"GET","/reports/trial-balance?asOf=2026-04-30")==before
    assert audit()==[{**m,"periodId":p["id"]} for m in existing], "Only period metadata may change"
    api(page,"POST","/financial-periods",{"label":"Overlap","startDate":"2026-04-20","endDate":"2026-05-02"},409)
    old=api(page,"GET",path+"/closing-preview")
    payment=api(page,"POST","/payment-vouchers",{"date":"2026-04-10","beneficiaryName":"QA REL-F02","category":"صيانة","amount":7,"currency":"ILS","exchangeRate":1,"amountILS":7,"paymentMethod":"cash"},201)
    assert all(m["periodId"]==p["id"] for m in audit())
    new=api(page,"GET",path+"/closing-preview")
    assert old["reviewToken"]!=new["reviewToken"]
    api(page,"POST",path+"/close",{"reviewToken":old["reviewToken"]},409)
    page.goto(FRONT+"/financial-periods")
    row=page.locator("tbody tr").filter(has_text="QA REL-F02 April")
    row.get_by_role("button",name="إقفال",exact=True).click()
    dialog=page.get_by_role("alertdialog")
    expect(dialog.get_by_role("button",name="إقفال",exact=True)).to_be_enabled(timeout=30000)
    dialog.get_by_role("button",name="إقفال",exact=True).click()
    expect(row).to_contain_text("مقفلة",timeout=30000)
    api(page,"DELETE","/payment-vouchers/"+str(payment["id"]),status=409)
    later=api(page,"POST","/financial-periods",{"label":"QA REL-F02 June","startDate":"2026-06-01","endDate":"2026-06-30"},201)
    laterpath="/financial-periods/"+str(later["id"])
    api(page,"POST",laterpath+"/close")
    api(page,"POST",path+"/reopen",status=409)
    page.reload()
    expect(row.get_by_role("button",name="إعادة فتح",exact=True)).to_be_disabled()
    june=page.locator("tbody tr").filter(has_text="QA REL-F02 June")
    june.get_by_role("button",name="إعادة فتح",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="إعادة فتح",exact=True).click()
    expect(june).to_contain_text("مفتوحة")
    row.get_by_role("button",name="إعادة فتح",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="إعادة فتح",exact=True).click()
    expect(row).to_contain_text("مفتوحة")
    api(page,"DELETE","/payment-vouchers/"+str(payment["id"]),status=204)
    end=api(page,"GET","/reports/trial-balance?asOf=2026-04-30")
    assert end==before
    assert all(m["periodId"]==p["id"] for m in audit())
    print("PASS REL-F02: period creation preserves balances, stale closing rejected, chronological reopening and protected reversal")

def exercise_contextual_reports(page, tenant):
    tenant_id=tenant["id"]
    contract=next(c for c in api(page,"GET","/contracts") if c["tenantId"]==tenant_id)
    other=next(t for t in api(page,"GET","/tenants") if t["id"]!=tenant_id)
    before=api(page,"GET","/account-statements?tenantId="+str(tenant_id))
    adjusted=next(e for e in before["entries"] if e["referenceType"]=="charge_adjustment")
    assert adjusted["chargeId"] in [c["id"] for c in api(page,"GET","/rent-charges?tenantId="+str(tenant_id))]
    page.goto(FRONT+"/account-statements?tenantId="+str(tenant_id))
    page.get_by_role("button",name=adjusted["description"],exact=True).click()
    center=page.get_by_test_id("tenant-center")
    expect(center.get_by_test_id("tenant-charge-"+str(adjusted["chargeId"]))).to_have_attribute("aria-pressed","true")
    expect(center).to_contain_text(tenant["name"])
    page.goto(FRONT+"/account-statements?tenantId="+str(tenant_id))
    page.locator("#account-statements-from").fill("01/02/2026")
    page.locator("#account-statements-to").fill("28/02/2026")
    page.get_by_role("button",name="بحث",exact=True).click()
    expect(page.get_by_text("الفترة المعروضة: 2026-02-01 — 2026-02-28",exact=True)).to_be_visible()
    expected=api(page,"GET",f"/account-statements?tenantId={tenant_id}&from=2026-02-01&to=2026-02-28")
    button=page.locator("[data-print-export]")
    expect(button).to_be_enabled(timeout=30000)
    button.click()
    with page.expect_download() as download:
        page.get_by_role("menuitem",name="Excel (.xlsx)",exact=True).click()
    with tempfile.TemporaryDirectory() as folder:
        dest=Path(folder)/"ux05-period.xlsx"
        download.value.save_as(dest)
        book=load_workbook(dest)
        try:
            rows=list(book.active.values)
            totals=next(row for row in rows if row[1]=="الإجماليات والرصيد الختامي")
            assert totals[2:5]==(expected["totalDebit"],expected["totalCredit"],expected["closingBalance"]),totals
            opening=next(row for row in rows if row[1]=="الرصيد الافتتاحي")
            assert opening[4]==expected["openingBalance"]
        finally:
            book.close()
    page.locator("#account-statements-from").fill("01/03/2026")
    page.locator("#account-statements-from").blur()
    expect(page.get_by_role("button",name="بحث",exact=True)).to_be_disabled()
    expect(page.get_by_role("alert")).to_contain_text("ترتيب الفترة")
    page.get_by_role("button",name="إعادة تعيين",exact=True).click()
    expect(page.get_by_text("الفترة المعروضة: البداية — النهاية",exact=True)).to_be_visible()
    page.goto(FRONT+"/receivables?contractId="+str(contract["id"]))
    expect(page.locator("main tbody")).to_contain_text(tenant["name"])
    expect(page.locator("main tbody")).not_to_contain_text(other["name"])
    page.goto(FRONT+"/receivables?tenantId="+str(other["id"])+"&chargeId="+str(adjusted["chargeId"]))
    expect(page.get_by_text("الاستحقاق غير متاح في هذا السياق.",exact=True)).to_be_visible()
    expect(page.get_by_test_id("tenant-center")).to_have_count(0)
    page.goto(FRONT+"/arrears?tenantId="+str(tenant_id))
    expect(page.get_by_test_id("tenant-context-banner")).to_contain_text(tenant["name"])
    page.get_by_role("textbox",name="بحث في المستأجرين والعقود").fill("NOT-A-REAL-TENANT")
    expect(page.get_by_text("0 نتيجة",exact=True)).to_be_visible()
    page.get_by_text("إدارة رسوم التأخير — إجراءات متقدمة",exact=True).click()
    expect(page.get_by_role("button",name="تطبيق رسوم التأخير",exact=True)).to_be_disabled()
    page.goto(FRONT+"/financial-reports")
    page.locator("#financial-asof").fill("28/02/2026")
    page.locator("#financial-asof").blur()
    tb=api(page,"GET","/reports/trial-balance?asOf=2026-02-28")
    line=next(l for l in tb["lines"] if l["debit"] or l["credit"])
    page.locator("main").get_by_role("button",name=line["name"],exact=True).first.click()
    expect(page).to_have_url(FRONT+"/financial-reports?to=2026-02-28&accountId="+str(line["accountId"]))
    expect(page.locator("#ledger-to")).to_have_value("28/02/2026")
    expect(page.get_by_role("tab",name="كشف حساب",exact=True)).to_have_attribute("aria-selected","true")
    page.goto(FRONT+"/dashboard")
    search=page.locator("[data-global-search]")
    search.fill(contract["contractNumber"])
    search.locator("..").get_by_role("button").filter(has_text=contract["contractNumber"]).first.click()
    expect(page.get_by_test_id("contract-center")).to_contain_text(contract["contractNumber"])
    assert api(page,"GET","/account-statements?tenantId="+str(tenant_id))==before
    print("PASS UX-05: exact adjustment/charge navigation, date validation, scoped filters, XLSX opening/closing parity, notices and search-to-profile")


def exercise_numeric_dashboard(page):
    from datetime import date, timedelta
    before=api(page,"GET","/dashboard/summary")
    today=date.fromisoformat(before["asOf"])
    first=today.replace(day=1)
    prev=(first-timedelta(days=1)).replace(day=1)
    accounts=api(page,"GET","/ledger/accounts")
    money_ids={a["id"] for a in accounts if a["kind"] in ("cash","bank")}
    # Real journal rows, independently recomputed using original direction for reversals.
    moves=api(page,"GET",f"/reports/audit-trail?from={prev}&to={today}&limit=1000")
    by_id={m["id"]:m for m in moves}
    def flow(current):
        received=paid=0
        for m in moves:
            if m["accountId"] not in money_ids or m["status"]!="posted" or (m["txnDate"]>=str(first))!=current: continue
            if m["sourceType"] not in ("receipt","payment","cheque"): continue
            sign=1 if m["direction"]=="credit" else -1
            original=by_id.get(m["reversesId"],m)
            if m["sourceType"]=="receipt" or (m["sourceType"]=="cheque" and original["direction"]=="credit"):
                received+=sign*m["amountILS"]
            else:
                paid-=sign*m["amountILS"]
        return round(received,2),round(paid,2)
    assert (before["monthlyReceiptsILS"],before["monthlyPaymentsILS"])==flow(True)
    assert (before["previousMonthReceiptsILS"],before["previousMonthPaymentsILS"])==flow(False)
    # Add a genuine current-period payment in isolated test DB; cancellation must
    # subtract the payment, never inflate receipts. This does not touch production.
    v=api(page,"POST","/payment-vouchers",{"date":str(today),"beneficiaryName":"QA DASH","category":"صيانة","amount":17,"currency":"ILS","exchangeRate":1,"amountILS":17,"paymentMethod":"cash"},201)
    posted=api(page,"GET","/dashboard/summary")
    assert posted["monthlyPaymentsILS"]==round(before["monthlyPaymentsILS"]+17,2)
    assert posted["monthlyReceiptsILS"]==before["monthlyReceiptsILS"]
    api(page,"DELETE","/payment-vouchers/"+str(v["id"]),status=204)
    after=api(page,"GET","/dashboard/summary")
    for k in ("cashBalanceILS","totalBankBalanceILS","monthlyReceiptsILS","monthlyPaymentsILS"):
        assert after[k]==before[k],k
    aging=api(page,"GET","/reports/aging")
    assert after["totalReceivableILS"]==aging["totals"]["total"]
    assert after["currentReceivableILS"]==aging["totals"]["current"]
    charges=api(page,"GET","/rent-charges")
    def remaining(days):
        return round(sum(c["amountILS"]-c["allocatedILS"] for c in charges if c["kind"]=="rent" and c["status"]!="cancelled" and str(today)<c["dueDate"]<=str(today+timedelta(days=days))),2)
    assert after["dueNext7ILS"]==remaining(7)
    assert after["dueNext30ILS"]==remaining(30)
    page.goto(FRONT+"/dashboard")
    root=page.get_by_test_id("numeric-dashboard")
    expect(root).to_be_visible()
    expect(page.get_by_test_id("dash-liquidity")).to_contain_text(f'{after["cashBalanceILS"]+after["totalBankBalanceILS"]:,.2f}')
    expect(root.locator("canvas,[role=progressbar],svg.recharts-surface")).to_have_count(0)
    root.get_by_role("button",name="عرض أعمار الذمم",exact=True).click()
    expect(root.get_by_text("1–30 يوماً",exact=True)).to_be_visible()
    root.locator("[data-print-export]").click()
    with page.expect_download() as download:
        page.get_by_role("menuitem",name="Excel (.xlsx)",exact=True).click()
    with tempfile.TemporaryDirectory() as folder:
        path=Path(folder)/"dashboard.xlsx"
        download.value.save_as(path)
        book=load_workbook(path)
        try:
            rows={r[0]:r[1] for r in book.active.values if len(r)>1}
            assert rows["السيولة الفعلية"]==round(after["cashBalanceILS"]+after["totalBankBalanceILS"],2)
            assert rows["إجمالي الذمم المسجلة"]==after["totalReceivableILS"]
            assert rows["مقبوضات الشهر حسب الترحيل"]==after["monthlyReceiptsILS"]
        finally:
            book.close()
    root.get_by_role("button",name="عقد جديد",exact=True).click()
    expect(page).to_have_url(FRONT+"/contracts")
    expect(page.get_by_role("dialog")).to_be_visible()
    page.get_by_role("dialog").get_by_role("button",name="إغلاق",exact=True).click()
    print("PASS DASH: ledger period flow, reversal category, aging, future rent, no charts, numeric XLSX and permission-guarded shortcut")


def exercise_flexible_payment_draft(page):
    unit=api(page,"POST","/units",{"unitNumber":"QA-FLEX-01","floor":"1","type":"office","area":20,"status":"vacant"},201)
    tenant=api(page,"POST","/tenants",{"name":"QA-FLEX-01","type":"individual","phone":"0000000000"},201)
    contract=api(page,"POST","/contracts",{"tenantId":tenant["id"],"unitId":unit["id"],"startDate":"2026-04-01","endDate":"2026-04-30","rentAmount":1200,"currency":"ILS","exchangeRate":1,"paymentFrequency":"monthly","rentBasis":"annual","paymentCount":1},201)
    cid=contract["id"]
    path=f"/contracts/{cid}/payment-plans"
    before=api(page,"GET",f"/account-statements?tenantId={tenant['id']}")
    rows=[{"dueDate":"2026-04-01","amount":"400.00"},{"dueDate":"2026-04-15","amount":"800.00"}]
    api(page,"POST",path+"/draft",{"expectedRevision":0,"rows":rows},201)
    api(page,"POST",path+"/approve",{"expectedRevision":1})
    revised=[{"dueDate":"2026-04-05","amount":"500.00"},{"dueDate":"2026-04-20","amount":"700.00"}]
    api(page,"POST",path+"/draft",{"expectedRevision":1,"rows":revised},201)
    draft=api(page,"GET",path)
    assert draft["active"]["revision"]==1 and draft["latest"]["revision"]==2
    api(page,"POST",path+"/draft",{"expectedRevision":1,"rows":revised},409)
    api(page,"POST",path+"/approve",{"expectedRevision":2})
    approved=api(page,"GET",path)
    assert approved["active"]["revision"]==2 and approved["revisions"][1]["status"]=="superseded"
    assert api(page,"GET",f"/account-statements?tenantId={tenant['id']}")==before
    charges=api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":"2026-04-10"},201)
    assert len(charges)==1 and float(charges[0]["amountILS"])==500
    posted=api(page,"GET",f"/account-statements?tenantId={tenant['id']}")
    assert posted["totalDebit"]==500
    api(page,"POST",path+"/draft",{"expectedRevision":2,"rows":rows},409)
    assert api(page,"GET",path)["active"]["revision"]==2
    assert api(page,"GET",f"/account-statements?tenantId={tenant['id']}")==posted
    print("PASS CTR-FLEX-01: immutable approved revisions, stale guard, exact generation and refusal after financial history")



def exercise_prospective_rescheduling(page):
    unit=api(page,"POST","/units",{"unitNumber":"QA-FLEX-03","floor":"1","type":"office","area":25,"status":"vacant"},201)
    tenant=api(page,"POST","/tenants",{"name":"QA-FLEX-03","type":"individual","phone":"0000000000"},201)
    cid=api(page,"POST","/contracts",{"tenantId":tenant["id"],"unitId":unit["id"],"startDate":"2098-01-01","endDate":"2098-04-30","rentAmount":4000,"currency":"ILS","exchangeRate":1,"paymentFrequency":"monthly","rentBasis":"annual","paymentCount":4},201)["id"]
    path=f"/contracts/{cid}/payment-plans/reschedule"
    issued=api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":"2098-01-01"},201)
    assert len(issued)==1 and issued[0]["amountILS"]==1000
    api(page,"POST","/receipt-vouchers",{"date":"2098-01-15","payerName":tenant["name"],"tenantId":tenant["id"],"contractId":cid,"amount":400,"currency":"ILS","exchangeRate":1,"amountILS":400,"paymentMethod":"cash"},201)
    before=api(page,"GET",f"/rent-charges?contractId={cid}")
    stmt=lambda:api(page,"GET",f"/account-statements?tenantId={tenant['id']}")
    old_statement=stmt()
    trial=api(page,"GET","/reports/trial-balance?asOf=2098-04-30")
    context=api(page,"GET",path)
    assert context["remaining"]=="3000.00" and len(context["locked"])==1
    rows=[{"dueDate":"2098-02-15","amount":"1500","paymentMethod":"cheque"},{"dueDate":"2098-04-15","amount":"1500","paymentMethod":"bank_transfer"}]
    body={"expectedRevision":context["revision"],"reason":"QA prospective split","rows":rows}
    api(page,"POST",path+"/preview",{**body,"rows":[{"dueDate":"2098-02-15","amount":"2999"}]},400)
    review=api(page,"POST",path+"/preview",body)
    assert review["lockedCount"]==1
    api(page,"POST",path+"/apply",{**body,"reviewToken":"0"*64},409)
    assert api(page,"GET",f"/rent-charges?contractId={cid}")==before
    api(page,"POST",path+"/apply",{**body,"reviewToken":review["reviewToken"]})
    assert api(page,"GET",f"/rent-charges?contractId={cid}")==before
    assert api(page,"GET","/reports/trial-balance?asOf=2098-04-30")==trial
    for key in ("entries","totalDebit","totalCredit","closingBalance"):
        assert stmt()[key]==old_statement[key],key
    approved=api(page,"GET",f"/contracts/{cid}/payment-plans")
    assert approved["installments"][0]["carriedChargeId"]==issued[0]["id"]
    assert approved["installments"][1]["paymentMethod"]=="cheque"
    assert approved["active"]["revision"]==1
    # No legacy period can be reissued or rewritten once carried into a plan.
    api(page,"PATCH",f"/rent-charges/{issued[0]['id']}",{"dueDate":"2098-01-02"},409)
    api(page,"POST",path+"/apply",{**body,"reviewToken":review["reviewToken"]},409)
    created=api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":"2098-02-15"},201)
    assert len(created)==1 and created[0]["amountILS"]==1500
    # Second revision carries both existing charges; the final unissued tail changes.
    context=api(page,"GET",path)
    body2={"expectedRevision":context["revision"],"reason":"QA second revision","rows":[{"dueDate":"2098-04-20","amount":"750","paymentMethod":"cash"},{"dueDate":"2098-04-25","amount":"750","paymentMethod":"cheque"}]}
    review2=api(page,"POST",path+"/preview",body2)
    assert review2["lockedCount"]==2
    api(page,"POST",path+"/apply",{**body2,"reviewToken":review2["reviewToken"]})
    final=api(page,"POST","/rent-charges/generate",{"contractId":cid},201)
    assert len(final)==2 and sum(c["amountILS"] for c in final)==1500
    assert not api(page,"POST","/rent-charges/generate",{"contractId":cid},201)
    assert stmt()["totalDebit"]==4000 and stmt()["totalCredit"]==400 and stmt()["closingBalance"]==3600
    assert api(page,"GET","/reports/trial-balance?asOf=2098-04-30")["balanced"]
    api(page,"GET",path,status=409)
    print("PASS CTR-FLEX-03: legacy and approved revisions, original charge/ledger/allocations unchanged, stale review, exact repeat generation")

    # The fully issued contract may be extended without touching its old term.
    amend=f"/contracts/{cid}/payment-plans/amendment"
    before_charges=api(page,"GET",f"/rent-charges?contractId={cid}")
    before_statement=stmt()
    before_summary=api(page,"GET","/dashboard/summary")
    before_trial=api(page,"GET","/reports/trial-balance?asOf=2098-06-30")
    ac=api(page,"GET",amend)
    assert ac["remaining"]=="0.00" and len(ac["locked"])==4
    request={"expectedRevision":ac["revision"],"effectiveDate":"2098-05-01","newEndDate":"2098-06-30","remainingAmount":"2000.00","reason":"QA extension","rows":[{"dueDate":"2098-05-15","amount":"1000","paymentMethod":"cash"},{"dueDate":"2098-06-15","amount":"1000","paymentMethod":"cheque"}]}
    api(page,"POST",amend+"/preview",{**request,"newEndDate":"2098-03-31"},400)
    review=api(page,"POST",amend+"/preview",request)
    assert review["previousTotal"]=="4000.00" and review["newTotal"]=="6000.00"
    assert len(review["recognitionAfter"])==6
    api(page,"POST",amend+"/apply",{**request,"reviewToken":review["reviewToken"]})
    assert api(page,"GET",f"/rent-charges?contractId={cid}")==before_charges
    assert api(page,"GET","/reports/trial-balance?asOf=2098-06-30")==before_trial
    for key in ("entries","totalDebit","totalCredit","closingBalance"):
        assert stmt()[key]==before_statement[key],key
    current=api(page,"GET",f"/contracts/{cid}")
    assert current["endDate"]=="2098-06-30" and current["displaySchedule"]["totalILS"]==6000
    assert current["manualPaymentSchedule"]["totalILS"]==6000
    assert api(page,"GET","/dashboard/summary")["activeContractTotalILS"]==before_summary["activeContractTotalILS"]+2000
    # Real UI: revise the extension's unissued amount, then export the approved plan.
    page.goto(FRONT+"/contracts?contractId="+str(cid))
    center=page.get_by_test_id("contract-center")
    center.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
    dialog=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name=re.compile("^اتفاق الدفعات")))
    dialog.get_by_text("تغيير الاتفاق المالي",exact=True).click()
    dialog.get_by_role("button",name="تعديل قيمة العقد أو مدته",exact=True).click()
    form=dialog.get_by_test_id("prospective-reschedule")
    expect(form).to_be_visible(timeout=30000)
    form.get_by_label("قيمة الدفعات غير المولدة الجديدة (₪)",exact=True).fill("2400")
    form.get_by_label("تاريخ السريان",exact=True).fill("2098-05-01")
    form.get_by_label("مبلغ الدفعة الجديدة 1",exact=True).fill("1200")
    form.get_by_label("مبلغ الدفعة الجديدة 2",exact=True).fill("1200")
    form.get_by_label("سبب التعديل",exact=True).fill("QA amendment via UI")
    dialog.get_by_role("button",name="معاينة التعديل",exact=True).click()
    expect(dialog.get_by_test_id("reschedule-review")).to_contain_text("6400.00",timeout=30000)
    dialog.get_by_role("button",name="تأكيد اعتماد الملحق",exact=True).click()
    expect(dialog).to_have_count(0,timeout=30000)
    assert api(page,"GET",f"/rent-charges?contractId={cid}")==before_charges
    assert api(page,"GET",f"/contracts/{cid}")["displaySchedule"]["totalILS"]==6400
    assert api(page,"GET","/dashboard/summary")["activeContractTotalILS"]==before_summary["activeContractTotalILS"]+2400
    center.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
    expect(dialog.get_by_text("6,400.00",exact=True).first).to_be_visible(timeout=30000)
    dialog.locator("[data-print-export]").click()
    with page.expect_download() as download:
        page.get_by_role("menuitem",name="Excel (.xlsx)",exact=True).click()
    with tempfile.TemporaryDirectory() as folder:
        file=Path(folder)/"approved-plan.xlsx"
        download.value.save_as(file)
        book=load_workbook(file)
        try:
            output=list(book.active.values)
            assert any(row[0]=="الإجمالي" and row[1]==6400 for row in output)
            assert any(row[2]=="شيك" for row in output if len(row)>2)
        finally:
            book.close()
    dialog.get_by_role("button",name="إغلاق جدول الدفعات",exact=True).click()
    extra=api(page,"POST","/rent-charges/generate",{"contractId":cid},201)
    assert len(extra)==2 and sum(c["amountILS"] for c in extra)==2400
    assert not api(page,"POST","/rent-charges/generate",{"contractId":cid},201)
    assert stmt()["totalDebit"]==6400 and stmt()["totalCredit"]==400 and stmt()["closingBalance"]==6000
    assert api(page,"GET","/reports/trial-balance?asOf=2098-06-30")["balanced"]
    print("PASS CTR-FLEX-04–07: extension, prospective revaluation, real review UI, approved plan XLSX, exact reporting and generation")



def exercise_unified_contract(page):
    unit=api(page,"POST","/units",{"unitNumber":"QA-SIM-02","floor":"1","type":"office","area":25,"status":"vacant"},201)
    tenant=api(page,"POST","/tenants",{"name":"QA-SIM-02","type":"individual","phone":"0000000000"},201)
    body={"tenantId":tenant["id"],"unitId":unit["id"],"startDate":"2097-01-01","endDate":"2097-12-31","rentAmount":48000,"currency":"ILS","exchangeRate":1,"paymentFrequency":"monthly","rentBasis":"annual","paymentCount":None}
    invalid={**body,"initialPaymentRows":[{"dueDate":"2097-01-01","amount":"47999"}]}
    before=api(page,"GET","/contracts")
    receipts_before=api(page,"GET","/receipt-vouchers")
    cheques_before=api(page,"GET","/cheques")
    api(page,"POST","/contracts/with-payment-plan",invalid,400)
    assert len(api(page,"GET","/contracts"))==len(before)
    api(page,"POST","/contracts/with-payment-plan",body,400)
    bad_split={**body,"initialPaymentRows":[{"dueDate":"2097-01-01","amount":"48000","paymentDetails":{"parts":[{"method":"cash","amount":"1000"},{"method":"cheque","amount":"2000"}]}}]}
    api(page,"POST","/contracts/with-payment-plan",bad_split,400)
    assert api(page,"GET","/contracts")==before
    page.goto(FRONT+"/contracts")
    page.get_by_role("button",name="إضافة عقد",exact=True).first.click()
    dlg=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="إضافة عقد جديد"))
    dlg.locator("#tenantId").click()
    page.get_by_role("option",name=tenant["name"],exact=True).click()
    dlg.locator("#unitId").click()
    page.get_by_role("option",name="وحدة QA-SIM-02",exact=True).click()
    # SmartDateInput accepts its ISO value through the native date input.
    dlg.locator("#startDate").fill("01/01/2097")
    dlg.locator("#endDate").fill("31/12/2097")
    dlg.locator("#rentAmount").fill("48000")
    builder=dlg.get_by_test_id("initial-payment-schedule")
    expect(builder.get_by_role("button",name="تلقائي",exact=True)).to_have_attribute("aria-pressed","false")
    builder.get_by_role("button",name="تلقائي",exact=True).click()
    builder.get_by_label("أول موعد للدفع",exact=True).fill("2097-01-01")
    builder.get_by_label("دورية التقسيم",exact=True).select_option("6")
    builder.get_by_role("button",name="توليد الدفعات",exact=True).click()
    expect(builder.get_by_test_id("initial-payment-row")).to_have_count(2)
    expect(builder.get_by_label("مبلغ الدفعة 1",exact=True)).to_have_value("24000.00")
    builder.get_by_label("وسيلة دفع الدفعة 1",exact=True).select_option("cheque")
    expect(builder.get_by_label("ملاحظة الدفعة 1",exact=True)).to_have_value("")
    builder.get_by_label("وسيلة دفع الدفعة 2",exact=True).select_option("mixed")
    second=builder.get_by_test_id("initial-payment-row").nth(1)
    second.get_by_label("مبلغ الوسيلة 1 للدفعة 2",exact=True).fill("4000")
    second.get_by_label("مبلغ الوسيلة 2 للدفعة 2",exact=True).fill("19999")
    expect(dlg.get_by_role("button",name="مراجعة وحفظ العقد",exact=True)).to_be_disabled()
    second.get_by_label("مبلغ الوسيلة 2 للدفعة 2",exact=True).fill("20000")
    second.get_by_label("ملاحظة الوسيلة 2 للدفعة 2",exact=True).fill("شيك متوقع فقط")
    second.get_by_label("ملاحظة الدفعة 2",exact=True).fill("اتفاق مختلط")
    dlg.get_by_role("button",name="مراجعة وحفظ العقد",exact=True).click()
    expect(dlg.get_by_test_id("initial-contract-review")).to_be_visible()
    assert len(api(page,"GET","/contracts"))==len(before)
    dlg.get_by_role("button",name="تأكيد حفظ العقد",exact=True).click()
    expect(dlg).to_have_count(0,timeout=30000)
    created=next(c for c in api(page,"GET","/contracts") if c["tenantId"]==tenant["id"])
    cid=created["id"]
    plan=api(page,"GET",f"/contracts/{cid}/payment-plans")
    assert plan["active"]["revision"]==1 and plan["latest"]["status"]=="approved"
    assert [(r["dueDate"],r["amount"],r["paymentMethod"]) for r in plan["installments"]]==[("2097-01-01","24000.00","cheque"),("2097-07-01","24000.00",None)]
    assert plan["installments"][0]["paymentDetails"] is None
    details=plan["installments"][1]["paymentDetails"]
    assert details["note"]=="اتفاق مختلط" and details["parts"]==[{"method":"cash","amount":"4000.00"},{"method":"cheque","amount":"20000.00","note":"شيك متوقع فقط"}]
    assert not api(page,"GET",f"/rent-charges?contractId={cid}")
    assert api(page,"GET","/receipt-vouchers")==receipts_before
    assert api(page,"GET","/cheques")==cheques_before
    rows=[{"dueDate":r["dueDate"],"amount":r["amount"],"paymentMethod":r["paymentMethod"],"paymentDetails":r["paymentDetails"]} for r in plan["installments"]]
    rows[0]["paymentDetails"]={"note":"رقم الشيك يمكن استكماله لاحقاً"}
    api(page,"POST",f"/contracts/{cid}/payment-plans/draft",{"expectedRevision":1,"rows":rows},201)
    api(page,"POST",f"/contracts/{cid}/payment-plans/approve",{"expectedRevision":2})
    revised=api(page,"GET",f"/contracts/{cid}/payment-plans")
    assert revised["installments"][0]["paymentDetails"]==rows[0]["paymentDetails"]
    assert revised["installments"][1]["paymentDetails"]==details
    assert api(page,"GET","/receipt-vouchers")==receipts_before and api(page,"GET","/cheques")==cheques_before
    issued=api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":"2097-01-01"},201)
    assert len(issued)==1 and issued[0]["amountILS"]==24000
    path=f"/contracts/{cid}/payment-plans/reschedule"
    context=api(page,"GET",path)
    assert context["locked"][0]["paymentDetails"]==rows[0]["paymentDetails"]
    revised_tail={"dueDate":"2097-08-01","amount":"24000","paymentDetails":details}
    request={"expectedRevision":2,"reason":"QA optional notes carried forward","rows":[revised_tail]}
    review=api(page,"POST",path+"/preview",request)
    api(page,"POST",path+"/apply",{**request,"reviewToken":review["reviewToken"]})
    latest=api(page,"GET",f"/contracts/{cid}/payment-plans")
    assert latest["installments"][0]["paymentDetails"]==rows[0]["paymentDetails"]
    assert latest["installments"][1]["paymentDetails"]==details
    issued+=api(page,"POST","/rent-charges/generate",{"contractId":cid},201)
    assert len(issued)==2 and sum(c["amountILS"] for c in issued)==48000
    assert not api(page,"POST","/rent-charges/generate",{"contractId":cid},201)
    print("PASS SIM-02B: blank cheque details, exact split amounts, optional notes, immutable revision carry, no cheque or receipt side effects")
    print("PASS SIM-02A: one-step contract and semiannual schedule, independent payment methods, invalid total rollback, no accidental receipts, exact generation")


def exercise_sim_integrated_workflow(page):
    # Real writes only in the isolated CI database; exact reconciliation across modules.
    unit=api(page,"POST","/units",{"unitNumber":"QA-SIM08","floor":"1","type":"office","area":25,"status":"vacant"},201)
    tenant=api(page,"POST","/tenants",{"name":"QA-SIM08","type":"individual","phone":"0000000000"},201)
    tid=tenant["id"]
    contract=api(page,"POST","/contracts/with-payment-plan",{
        "tenantId":tid,"unitId":unit["id"],"startDate":"2026-04-01","endDate":"2026-05-31",
        "rentAmount":2000,"currency":"ILS","exchangeRate":1,"paymentFrequency":"monthly","rentBasis":"annual","paymentCount":None,
        "initialPaymentRows":[{"dueDate":"2026-04-01","amount":"1000","paymentMethod":"cash"},{"dueDate":"2026-05-01","amount":"1000","paymentMethod":"cheque"}]},201)
    cid=contract["id"]
    planpath=f"/contracts/{cid}/payment-plans"
    initial=api(page,"GET",planpath)
    receipts=api(page,"GET","/receipt-vouchers")
    cheques=api(page,"GET","/cheques")
    api(page,"POST",planpath+"/replace",{"expectedRevision":1,"rows":[{"dueDate":"2026-04-01","amount":"999"}]},400)
    assert api(page,"GET",planpath)["active"]["revision"]==initial["active"]["revision"]
    page.goto(FRONT+"/contracts")
    row=page.locator("tbody tr").filter(has_text=tenant["name"])
    row.get_by_role("button",name="عرض العقد",exact=True).click()
    contract_center=page.get_by_test_id("contract-center")
    contract_center.get_by_role("button",name="تعديل بيانات العقد",exact=True).click()
    dlg=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل بيانات العقد",exact=True))
    dlg.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
    builder=dlg.get_by_test_id("initial-payment-schedule")
    expect(builder.get_by_test_id("initial-payment-row")).to_have_count(2)
    builder.get_by_label("مبلغ الدفعة 1",exact=True).fill("800")
    expect(dlg.get_by_role("button",name="مراجعة وحفظ الجدول",exact=True)).to_be_disabled()
    builder.get_by_label("مبلغ الدفعة 2",exact=True).fill("1200")
    expect(builder.get_by_label("ملاحظة الدفعة 2",exact=True)).to_have_value("")
    dlg.get_by_role("button",name="مراجعة وحفظ الجدول",exact=True).click()
    expect(dlg.get_by_test_id("agreement-review")).to_be_visible()
    assert api(page,"GET",planpath)["active"]["revision"]==1
    dlg.get_by_role("button",name="تأكيد حفظ الجدول",exact=True).evaluate("(b)=>{b.click();b.click()}")
    expect(dlg).to_have_count(0,timeout=30000)
    expect(contract_center).to_be_visible()
    plan=api(page,"GET",planpath)
    assert plan["active"]["revision"]==2
    assert [r["amount"] for r in plan["installments"]]==["800.00","1200.00"]
    assert api(page,"GET","/receipt-vouchers")==receipts and api(page,"GET","/cheques")==cheques
    assert api(page,"GET",f"/rent-charges?contractId={cid}")==[]
    rows=[{k:r[k] for k in ("dueDate","amount","paymentMethod","paymentDetails")} for r in plan["installments"]]
    api(page,"POST",planpath+"/replace",{"expectedRevision":1,"rows":rows},409)
    issued=api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":"2026-04-01"},201)
    assert len(issued)==1 and issued[0]["amountILS"]==800
    api(page,"POST",planpath+"/replace",{"expectedRevision":2,"rows":rows},409)
    api(page,"PATCH",f"/contracts/{cid}",{"rentAmount":2100},409)
    assert next(c for c in api(page,"GET","/contracts") if c["id"]==cid)["hasFinancialHistory"] is True
    # Direct receipt uses the same guarded form, with tenant and contract locked.
    cash=lambda:api(page,"GET","/cash-fund")["balanceILS"]
    statement=lambda:api(page,"GET",f"/account-statements?tenantId={tid}")["closingBalance"]
    before_cash=cash()
    before_due=statement()
    page.goto(FRONT+f"/receivables?tenantId={tid}")
    row=page.locator("tbody tr").filter(has_text=tenant["name"])
    row.get_by_role("button",name="عرض الاستحقاق",exact=True).click()
    center=page.get_by_test_id("tenant-center")
    center.get_by_role("button",name="تسجيل دفعة",exact=True).click()
    dlg=page.get_by_role("dialog").filter(has=page.locator("#amount"))
    expect(dlg.locator("#tenantId")).to_be_disabled()
    expect(dlg.locator("#contractId")).to_be_disabled()
    expect(dlg.locator("#amount")).to_have_value("800")
    dlg.locator("#date").fill("15/04/2026")
    dlg.locator("#amount").fill("100")
    dlg.get_by_role("button",name="مراجعة السند",exact=True).click()
    expect(dlg.get_by_test_id("voucher-review")).to_be_visible()
    assert cash()==before_cash and statement()==before_due
    dlg.get_by_role("button",name="تأكيد السند",exact=True).evaluate("(b)=>{b.click();b.click()}")
    expect(dlg).to_have_count(0,timeout=30000)
    expect(center).to_be_visible()
    assert cash()==before_cash+100 and statement()==before_due-100
    assert len(api(page,"GET","/receipt-vouchers"))==len(receipts)+1
    assert api(page,"GET",f"/rent-charges?contractId={cid}")[0]["allocatedILS"]==100
    # Payment in place, no route change and one accounting effect.
    page.goto(FRONT+"/cash-fund")
    page.get_by_role("button",name="صرف نقدي",exact=True).click()
    dlg=page.get_by_role("dialog")
    expect(dlg.locator("#paymentMethod")).to_be_disabled()
    dlg.locator("#date").fill("16/04/2026")
    dlg.locator("#beneficiaryName").fill("QA SIM08 Expense")
    dlg.locator("#category").click()
    page.get_by_role("option",name="صيانة",exact=True).click()
    dlg.locator("#amount").fill("20")
    dlg.get_by_role("button",name="مراجعة السند",exact=True).click()
    assert cash()==before_cash+100
    dlg.get_by_role("button",name="تأكيد السند",exact=True).click()
    expect(dlg).to_have_count(0,timeout=30000)
    expect(page).to_have_url(FRONT+"/cash-fund")
    assert cash()==before_cash+80 and statement()==before_due-100
    # Direct transfer from cash, with locked origin. Transfer is not income/expense.
    bank=api(page,"POST","/bank-accounts",{"bankName":"QA SIM08 Bank","accountNumber":"SIM08001","accountName":"QA SIM08 Bank","currency":"ILS"},201)
    bank_balance=lambda:api(page,"GET",f"/bank-accounts/{bank['id']}")["balanceILS"]
    page.reload()
    page.get_by_role("button",name="إيداع في البنك",exact=True).click()
    dlg=page.get_by_role("dialog")
    expect(dlg.locator("#transfer-from")).to_be_disabled()
    dlg.locator("#transfer-to").click()
    page.get_by_role("option",name=re.compile("QA SIM08 Bank")).first.click()
    dlg.locator("#transfer-date").fill("17/04/2026")
    dlg.locator("#transfer-amount").fill("30")
    dlg.locator("#transfer-reference").fill("QA SIM08 transfer")
    dlg.get_by_role("button",name="مراجعة التحويل",exact=True).click()
    expect(dlg.get_by_test_id("transfer-review")).to_be_visible()
    assert cash()==before_cash+80 and bank_balance()==0
    dlg.get_by_role("button",name="تأكيد التحويل",exact=True).click()
    expect(dlg).to_have_count(0,timeout=30000)
    assert cash()==before_cash+50 and bank_balance()==30 and statement()==before_due-100
    # Direct bank card receipt is scoped to that bank and preserves cash.
    page.goto(FRONT+"/bank-accounts")
    card=page.get_by_test_id("bank-account-"+str(bank["id"]))
    card.get_by_role("button",name="قبض",exact=True).click()
    dlg=page.get_by_role("dialog")
    expect(dlg.locator("#bankAccountId")).to_be_disabled()
    expect(dlg.locator("#paymentMethod")).to_be_disabled()
    dlg.locator("#date").fill("18/04/2026")
    dlg.locator("#payerName").fill("QA SIM08 Bank receipt")
    dlg.locator("#amount").fill("10")
    dlg.get_by_role("button",name="مراجعة السند",exact=True).click()
    dlg.get_by_role("button",name="تأكيد السند",exact=True).click()
    expect(dlg).to_have_count(0,timeout=30000)
    assert bank_balance()==40 and cash()==before_cash+50
    # Direct cheque settlement from its row, never a second receipt.
    receipt=api(page,"POST","/receipt-vouchers",{"date":"2026-04-19","payerName":tenant["name"],"tenantId":tid,"contractId":cid,"amount":15,"currency":"ILS","exchangeRate":1,"amountILS":15,"paymentMethod":"cheque","bankAccountId":bank["id"],"chequeNumber":"QA-SIM08-CHEQUE","bankName":bank["bankName"],"chequeDate":"2026-04-19","dueDate":"2026-04-20","accountHolderName":tenant["name"]},201)
    assert bank_balance()==40 and statement()==before_due-100
    receipt_count=len(api(page,"GET","/receipt-vouchers"))
    page.goto(FRONT+f"/cheques?tenantId={tid}")
    row=page.locator("tbody tr").filter(has_text="QA-SIM08-CHEQUE")
    row.get_by_role("button",name="محصل",exact=True).click()
    page.get_by_role("alertdialog").get_by_role("button",name="تأكيد",exact=True).click()
    expect(row.locator("td").nth(7)).to_have_text("محصل",timeout=30000)
    expect(row.get_by_role("button",name="محصل",exact=True)).to_have_count(0,timeout=30000)
    observed=(bank_balance(),statement())
    assert observed==(55,before_due-115), f"settled cheque balance mismatch: observed={observed}, expected={(55,before_due-115)}"
    assert len(api(page,"GET","/receipt-vouchers"))==receipt_count
    ledger=api(page,"GET","/reports/trial-balance")
    assert abs(float(ledger["totalDebit"])-float(ledger["totalCredit"]))<.005
    print("PASS SIM-02C–08: shared contract edit, stale and historical guards, reviewed direct receipt/payment/transfer, bank scope and cheque settlement, exact cross-module balances")



def exercise_receipt_attribution(page):
    # Isolated synthetic fixtures: contract-only PATCH must preserve the original
    # financial state even when existing FIFO allocations already settle rent.
    def contract_for(tenant, suffix):
        unit=api(page,"POST","/units",{"unitNumber":"QA-REC-"+suffix,"floor":"1","type":"office","area":25,"status":"vacant"},201)
        return api(page,"POST","/contracts",{"tenantId":tenant["id"],"unitId":unit["id"],"startDate":"2096-01-01","endDate":"2096-02-29","rentAmount":1000,"currency":"ILS","exchangeRate":1,"paymentFrequency":"monthly","rentBasis":"annual","paymentCount":2},201)
    tenant=api(page,"POST","/tenants",{"name":"QA-REC-tenant","type":"individual","phone":"0000000000"},201)
    other=api(page,"POST","/tenants",{"name":"QA-REC-other","type":"individual","phone":"0000000000"},201)
    c=contract_for(tenant,"A")
    wrong=contract_for(other,"B")
    other_contract=contract_for(tenant,"C")
    api(page,"POST","/rent-charges/generate",{"contractId":c["id"],"upToDate":"2096-02-29"},201)
    v=api(page,"POST","/receipt-vouchers",{"date":"2096-01-01","payerName":tenant["name"],"tenantId":tenant["id"],"amount":300,"currency":"ILS","exchangeRate":1,"amountILS":300,"paymentMethod":"cash"},201)
    path="/receipt-vouchers/"+str(v["id"])
    def state():
        return (api(page,"GET","/rent-charges"),api(page,"GET","/ledger/reconcile")["lines"],api(page,"GET","/reports/trial-balance"),api(page,"GET","/tenants"),api(page,"GET","/cheques"))
    before=state()
    api(page,"PATCH",path,{"contractId":wrong["id"]},400)
    api(page,"PATCH",path,{"contractId":other_contract["id"]},409)
    assert state()==before
    linked=api(page,"PATCH",path,{"contractId":c["id"]})
    assert linked["contractId"]==c["id"]
    assert linked["amountILS"]==300 and linked["date"]==v["date"] and linked["voucherNumber"]==v["voucherNumber"]
    assert state()==before
    assert api(page,"PATCH",path,{"contractId":c["id"]})["contractId"]==c["id"]
    api(page,"PATCH",path,{"contractId":other_contract["id"]},409)
    assert state()==before
    print("PASS REC-01: same-tenant contract attribution, wrong tenant/allocation rejection, idempotence and unchanged money/charges/ledger")
    # REC-02: fix a legacy over-accrual rather than grant a contractual discount.
    charge=next(r for r in api(page,"GET","/rent-charges") if r["contractId"]==c["id"] and r["dueDate"]=="2096-01-01")
    charge_path="/rent-charges/"+str(charge["id"])
    assert charge["allocatedILS"]==300 and charge["amountILS"]==500
    api(page,"PATCH",charge_path,{"amountILS":635})
    assert api(page,"GET",path)["amountILS"]==300
    before_cash=api(page,"GET","/ledger/reconcile")["lines"]
    corrected=api(page,"PATCH",charge_path,{"amountILS":500,"notes":"QA historical accrual correction; no contract discount"})
    assert corrected["amountILS"]==500 and corrected["allocatedILS"]==300
    assert api(page,"GET",charge_path+"/adjustments")==[]
    assert api(page,"GET","/ledger/reconcile")["lines"]==before_cash
    contract_now=next(row for row in api(page,"GET","/contracts") if row["id"]==c["id"])
    assert contract_now["contractualBalance"]["netILS"]==1000
    assert contract_now["contractualBalance"]["remainingContractILS"]==700
    assert contract_now["contractualBalance"]["postedRentRemainingILS"]==700
    assert api(page,"POST","/rent-charges/generate",{"contractId":c["id"],"upToDate":"2096-02-29"},201)==[]
    print("PASS REC-02: historical correction preserves receipts, contract net and exact allocated amount; generation stays idempotent")

def exercise_rec_int_collection(page):
    # Isolated end-to-end UI: link an existing instrument, confirm actual
    # collection, return and re-present without changing the original receipt.
    today=page.evaluate("new Date().toISOString().slice(0,10)")
    end=str(int(today[:4])+1)+today[4:7]+"-28"
    if end <= today:
        end=str(int(today[:4])+1)+"-12-31"
    tenant=api(page,"POST","/tenants",{"name":"QA-REC-INT-08","type":"individual","phone":"0000000000"},201)
    unit=api(page,"POST","/units",{"unitNumber":"QA-REC-INT-08","floor":"1","type":"office","area":25,"status":"vacant"},201)
    c=api(page,"POST","/contracts/with-payment-plan",{"tenantId":tenant["id"],"unitId":unit["id"],"startDate":today,"endDate":end,"rentAmount":100,"rentBasis":"annual","currency":"USD","exchangeRate":3.6,"paymentFrequency":"monthly","paymentCount":None,"initialPaymentRows":[{"dueDate":today,"amount":"100","paymentMethod":"cheque"}]},201)
    cid=c["id"]
    bank=api(page,"POST","/bank-accounts",{"bankName":"QA REC INT 08","accountName":"QA","accountNumber":"QA-REC-INT-08","currency":"ILS"},201)
    v=api(page,"POST","/receipt-vouchers",{"date":today,"payerName":tenant["name"],"tenantId":tenant["id"],"amount":100,"currency":"USD","exchangeRate":3.7,"amountILS":370,"paymentMethod":"cheque","chequeNumber":"QA-REC-INT-08","bankName":"QA","chequeDate":today,"dueDate":today},201)
    cheque=next(ch for ch in api(page,"GET","/cheques") if ch["receiptVoucherId"]==v["id"])
    planpath=f"/contracts/{cid}/payment-plans"
    installment=api(page,"GET",planpath)["activeInstallments"][0]
    page.goto(FRONT+f"/contracts?contractId={cid}")
    page.get_by_test_id("contract-center").get_by_role("button",name="تعديل بيانات العقد",exact=True).click()
    dialog=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل بيانات العقد",exact=True))
    dialog.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
    panel=dialog.get_by_test_id("installment-cheque-panel")
    panel.get_by_text("ربط شيك وسند موجودين",exact=True).click()
    panel.get_by_label("الدفعة للربط").select_option(str(installment["id"]))
    panel.get_by_label("الشيك للربط").select_option(str(cheque["id"]))
    panel.get_by_label("سبب الربط").fill("QA explicit association")
    panel.get_by_role("button",name="مراجعة الربط",exact=True).click()
    assert api(page,"GET",planpath)["linkedCheques"]==[]
    panel.get_by_role("button",name="تأكيد الربط",exact=True).evaluate("(b)=>{b.click();b.click()}")
    expect(dialog.get_by_text("جدول الدفعات محمي",exact=True)).to_be_visible(timeout=30000)
    assert len(api(page,"GET",planpath)["linkedCheques"])==1
    issued=api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":today},201)
    assert len(issued)==1 and issued[0]["amountILS"]==360
    page.goto(FRONT+f"/cheques?chequeId={cheque['id']}")
    events_path=f"/cheques/{cheque['id']}/collection-events"
    panel=page.get_by_test_id("cheque-collection-panel")
    expect(panel).to_be_visible(timeout=30000)
    balance=lambda:api(page,"GET",f"/bank-accounts/{bank['id']}")["balanceILS"]
    due=lambda:api(page,"GET",f"/account-statements?tenantId={tenant['id']}")["closingBalance"]
    def event(action,expected_count,actual=None):
        expect(panel.get_by_label("إجراء التحصيل")).to_be_enabled(timeout=30000)
        panel.get_by_label("إجراء التحصيل").select_option(action)
        expect(panel.get_by_label("إجراء التحصيل")).to_have_value(action)
        panel.get_by_label("تاريخ الإجراء").fill(today)
        if action=="presented":
            panel.get_by_label("حساب التسوية البنكي").select_option(str(bank["id"]))
        if actual is not None:
            panel.get_by_label("المبلغ الفعلي المحصل بالشيكل").fill(str(actual))
        panel.get_by_label("سبب الإجراء").fill("QA "+action)
        panel.get_by_role("button",name="مراجعة الإجراء",exact=True).click()
        assert len(api(page,"GET",events_path)["events"])==expected_count-1
        panel.get_by_role("button",name="تأكيد الإجراء",exact=True).evaluate("(b)=>{b.click();b.click()}")
        expect(panel.get_by_label("إجراء التحصيل")).to_have_value("",timeout=30000)
        assert len(api(page,"GET",events_path)["events"])==expected_count
    event("presented",1)
    assert balance()==0 and due()==360
    event("cleared",2,370)
    assert balance()==370 and due()==0
    event("returned",3)
    assert balance()==0 and due()==360
    event("requested",4)
    assert balance()==0 and due()==360
    event("presented",5)
    event("cleared",6,375)
    assert balance()==375 and due()==0
    history=api(page,"GET",events_path)
    assert len(history["events"])==6 and history["settlement"]["bookedAppliedILS"]=="375.00"
    original=api(page,"GET",f"/receipt-vouchers/{v['id']}")
    assert original["amountILS"]==370 and original["contractId"]==cid
    assert all(e["originalDueDate"]==today for e in history["events"])
    print("PASS REC-INT-08: browser link review and double-click guard, collection, return, same-cheque retry with different actual ILS")


def exercise_rec_int_direct(page):
    today=page.evaluate("new Date().toISOString().slice(0,10)")
    end=str(int(today[:4])+1)+today[4:7]+"-28"
    tenant=api(page,"POST","/tenants",{"name":"QA-REC-DIRECT","type":"individual","phone":"0000000000"},201)
    unit=api(page,"POST","/units",{"unitNumber":"QA-REC-DIRECT","floor":"1","type":"office","area":25,"status":"vacant"},201)
    c=api(page,"POST","/contracts/with-payment-plan",{"tenantId":tenant["id"],"unitId":unit["id"],"startDate":today,"endDate":end,"rentAmount":100,"rentBasis":"annual","currency":"USD","exchangeRate":3.6,"paymentFrequency":"monthly","paymentCount":None,"initialPaymentRows":[{"dueDate":today,"amount":"100","paymentMethod":"cash"}]},201)
    cid=c["id"]
    planpath=f"/contracts/{cid}/payment-plans"
    row=api(page,"GET",planpath)["activeInstallments"][0]
    api(page,"POST","/rent-charges/generate",{"contractId":cid,"upToDate":today},201)
    bank=api(page,"POST","/bank-accounts",{"bankName":"QA REC DIRECT","accountName":"QA","accountNumber":"QA-REC-DIRECT","currency":"ILS"},201)
    cash=lambda:api(page,"GET","/cash-fund")["balanceILS"]
    due=lambda:api(page,"GET",f"/account-statements?tenantId={tenant['id']}")["closingBalance"]
    before_cash=cash()
    def open_panel():
        page.goto(FRONT+f"/contracts?contractId={cid}")
        page.get_by_test_id("contract-center").get_by_role("button",name="تعديل بيانات العقد",exact=True).click()
        dialog=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name="تعديل بيانات العقد",exact=True))
        dialog.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
        panel=dialog.get_by_test_id("direct-receipt-panel")
        panel.get_by_text("تسجيل دفعة مباشرة (نقد أو حوالة)",exact=True).click()
        return panel
    def collect(method,nominal,booked):
        panel=open_panel()
        panel.get_by_label("الدفعة للتحصيل المباشر").select_option(str(row["id"]))
        panel.get_by_label("المبلغ المباشر بعملة العقد").fill(str(nominal))
        panel.get_by_label("المبلغ المباشر بالشيكل").fill(str(booked))
        panel.get_by_label("طريقة الدفع المباشر").select_option(method)
        if method=="bank_transfer":
            panel.get_by_label("الحساب للدفعة المباشرة").select_option(str(bank["id"]))
        panel.get_by_label("سبب القبض المباشر").fill("QA scoped "+method)
        receipt_count=len(api(page,"GET","/receipt-vouchers"))
        panel.get_by_role("button",name="مراجعة القبض المباشر",exact=True).click()
        assert len(api(page,"GET","/receipt-vouchers"))==receipt_count
        panel.get_by_role("button",name="تأكيد القبض المباشر",exact=True).evaluate("(b)=>{b.click();b.click()}")
        expect(page.get_by_text(re.compile("^تم تسجيل سند القبض #\\d+$"))).to_be_visible(timeout=30000)
        assert len(api(page,"GET","/receipt-vouchers"))==receipt_count+1
    collect("cash",40,152)
    assert cash()==before_cash+152 and due()==216
    collect("bank_transfer",60,210)
    assert cash()==before_cash+152 and api(page,"GET",f"/bank-accounts/{bank['id']}")["balanceILS"]==210 and due()==0
    assert api(page,"GET",f"/rent-charges?contractId={cid}")[0]["allocatedILS"]==360
    print("PASS REC-INT-08 direct receipt UI: reviewed cash and bank allocation, double-click prevention and exact FX balances")


WRITE_ROUTES = {"dashboard","cash-fund","units","tenants","contracts","receipt-vouchers","payment-vouchers","bank-accounts","cheques","receivables","arrears","transfers","documents","financial-periods","settings"}

def inspect_routes(page, role="admin", visual=False):
    visual_cells=0
    for route, heading in ROUTES.items():
        page.goto(FRONT + "/" + route, wait_until="domcontentloaded")
        expect(page.locator("main h1")).to_have_text(heading, timeout=30000)
        expect(page.locator("[data-permission-role]")).to_have_attribute("data-permission-role",role,timeout=30000)
        page.wait_for_load_state("networkidle", timeout=20000)
        writes=page.locator("main [data-permission=write]")
        if role=="viewer":
            expect(writes).to_have_count(0)
        elif route in WRITE_ROUTES:
            if route=="arrears":
                page.get_by_text("إدارة رسوم التأخير — إجراءات متقدمة",exact=True).click()
            expect(writes.first).to_be_visible(timeout=30000)
        if role!="admin":
            expect(page.locator("[data-permission=users]")).to_have_count(0)
        elif route=="settings":
            expect(page.locator("[data-permission=users]").first).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 2"), route + " overflows viewport"
        if visual:
            visual_cells+=inspect_visual_layout(page,route,[360,390,768,1024,1280,1920])
        else:
            inspect_table_geometry(page,route)
    page.goto(FRONT + "/financial-reports")
    for label in ["ميزان المراجعة", "قائمة الدخل", "الميزانية العمومية", "أعمار الذمم", "كشف حساب"]:
        page.get_by_role("tab", name=label, exact=True).click()
        expect(page.get_by_role("tab", name=label, exact=True)).to_have_attribute("aria-selected","true")
        page.wait_for_load_state("networkidle", timeout=20000)
        if visual:
            visual_cells+=inspect_visual_layout(page,"financial-reports/"+label,[360,390,768,1024,1280,1920])
        else:
            inspect_table_geometry(page,"financial-reports/"+label)
    if visual:
        assert visual_cells>0
        print(f"PASS VIS-06: {len(ROUTES)} real routes + 5 reports, 6 viewport widths, {visual_cells} rendered cells checked")
    print(f"PASS: {role}: {len(ROUTES)} real routes, mutation visibility and 5 financial report tabs")

def exercise_roles(admin, browser, viewport):
    # Each role uses an independent browser context and genuine server session.
    password="local-only-browser-role-fixture"
    accounts={}
    for role in ("manager","viewer"):
        accounts[role]=api(admin,"POST","/settings/users",{
            "username":"qa-e02b-"+role,"name":"E02B "+role,"password":password,"role":role
        },201)
    contexts=[]
    try:
        for role in ("manager","viewer"):
            ctx=browser.new_context(viewport=viewport,accept_downloads=True)
            contexts.append(ctx)
            ctx.route("**/*",lambda r: r.continue_() if urlsplit(r.request.url).netloc in ("127.0.0.1:4173","127.0.0.1:8099") or urlsplit(r.request.url).scheme not in ("http","https") else r.abort())
            page=ctx.new_page()
            errors=[]
            page.on("pageerror",lambda e: errors.append(str(e)))
            login(page,username=accounts[role]["username"],password=password)
            inspect_routes(page,role)
            page.goto(FRONT+"/settings")
            expect(page.locator("[data-permission-role]")).to_have_attribute("data-permission-role",role)
            field=page.locator("#settings-buildingName")
            if role=="viewer":
                expect(field).to_be_disabled()
            else:
                expect(field).to_be_enabled()
            api(page,"POST","/settings/users",{},403)
            page.goto(FRONT+"/tenants")
            expect(page.locator("[data-permission-role]")).to_have_attribute("data-permission-role",role)
            if role=="manager":
                page.keyboard.press("F2")
                expect(page).to_have_url(re.compile(r"/receipt-vouchers$"))
                expect(page.get_by_role("dialog")).to_be_visible()
                page.keyboard.press("Escape")
                page.goto(FRONT+"/tenants")
                page.get_by_role("button",name="إضافة مستأجر",exact=True).first.click()
                expect(page.get_by_role("dialog")).to_be_visible()
                # Downgrade on server while an edit dialog is open. Local
                # storage still claims manager; polling must close the dialog.
                api(admin,"PATCH","/settings/users/"+str(accounts[role]["id"]),{"role":"viewer"})
                expect(page.locator("[data-permission-role]")).to_have_attribute("data-permission-role","viewer",timeout=35000)
                expect(page.get_by_role("dialog")).to_have_count(0)
            # A forged local role must not grant writes. The API is authoritative.
            page.evaluate("localStorage.setItem('riviera_user', JSON.stringify({id:1,name:'forged',role:'admin'}))")
            page.reload()
            expect(page.locator("[data-permission-role]")).to_have_attribute("data-permission-role","viewer",timeout=30000)
            expect(page.locator("main [data-permission=write]")).to_have_count(0)
            for key in ("F2","F3","F4","Control+s"):
                page.keyboard.press(key)
                expect(page).to_have_url(re.compile(r"/tenants$"))
                expect(page.get_by_role("dialog")).to_have_count(0)
            page.evaluate("window.dispatchEvent(new CustomEvent('riviera:new'))")
            expect(page.get_by_role("dialog")).to_have_count(0)
            api(page,"POST","/tenants",{},403)
            api(page,"POST","/rent-charges/1/adjustments",{},403)
            api(page,"POST","/contracts/1/payment-plans/replace",{},403)
            expect(page.locator("[data-print-export]")).to_be_visible()
            page.get_by_role("button",name="QA-ISOLATED-TENANT",exact=True).click()
            center=page.get_by_test_id("tenant-center")
            expect(center).to_contain_text("للاطلاع فقط")
            expect(center.locator("[data-permission=write]")).to_have_count(0)
            center.get_by_role("tab",name="الاستحقاقات",exact=True).click()
            center.locator("[data-testid^=tenant-charge-]").first.click()
            expect(center.get_by_role("button",name="تعديل مالي",exact=True)).to_have_count(0)
            center.get_by_text("التعديلات والإجراءات المحاسبية",exact=True).click()
            expect(center.get_by_role("button",name="سجل التعديلات",exact=True)).to_be_visible()
            page.goto(FRONT+"/contracts")
            record=api(page,"GET","/contracts")[0]
            page.get_by_role("button",name=record["contractNumber"],exact=True).click()
            contract_center=page.get_by_test_id("contract-center")
            expect(contract_center.locator("[data-permission=write]")).to_have_count(0)
            contract_center.get_by_role("button",name="اتفاق الدفعات",exact=True).click()
            dialog=page.get_by_role("dialog").filter(has=page.get_by_role("heading",name=re.compile("^اتفاق الدفعات")))
            expect(dialog.get_by_text("إجمالي العقد",exact=False)).to_be_visible(timeout=30000)
            for label in ("إضافة دفعة","حفظ مسودة","اعتماد الجدول","تعديل قيمة العقد أو مدته","تعديل الدفعات القادمة"):
                expect(dialog.get_by_role("button",name=label,exact=True)).to_have_count(0)
            expect(dialog.get_by_role("button",name="إغلاق جدول الدفعات")).to_be_enabled()
            page.goto(FRONT+"/units?unitId="+str(record["unitId"]))
            unit_center=page.get_by_test_id("unit-center")
            expect(unit_center).to_contain_text("للاطلاع فقط")
            expect(unit_center.locator("[data-permission=write]")).to_have_count(0)
            for route,key,testid,api_path in [("receipt-vouchers","voucherId","receipt-center","/receipt-vouchers"),("cheques","chequeId","cheque-center","/cheques"),("bank-accounts","bankId","bank-center","/bank-accounts")]:
                record=api(page,"GET",api_path)[0]
                page.goto(FRONT+"/"+route+"?"+key+"="+str(record["id"]))
                profile=page.get_by_test_id(testid)
                expect(profile).to_contain_text("للاطلاع فقط")
                expect(profile.locator("[data-permission=write]")).to_have_count(0)
            assert not errors,errors
        print("PASS E02-B: 60 role/route cases, read-only plan, admin-only users, forged local role, live downgrade and shortcut guards")
    finally:
        for ctx in contexts: ctx.close()
        for account in accounts.values():
            api(admin,"DELETE","/settings/users/"+str(account["id"]),status=204)

def main():
    assert (DIST / "index.html").is_file()
    server = ThreadingHTTPServer(("127.0.0.1",4173),partial(SPAHandler,directory=str(DIST)))
    Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as pw:
            for engine, viewport in [(pw.chromium,{"width":1280,"height":900}),(pw.firefox,{"width":390,"height":844})]:
                browser = engine.launch(headless=True)
                context = browser.new_context(viewport=viewport, accept_downloads=True)
                def route_request(route):
                    u = urlsplit(route.request.url)
                    if u.scheme in ("http","https") and u.netloc not in ("127.0.0.1:4173","127.0.0.1:8099"):
                        route.abort()
                    else:
                        route.continue_()
                context.route("**/*",route_request)
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("response",lambda r: errors.append(f"HTTP {r.status} {urlsplit(r.url).path}") if r.url.startswith(API) and r.status>=500 else None)
                exercise_expired_sessions(page)
                # From here on no protected request should fail authentication.
                page.on("response", lambda r: errors.append(f"HTTP {r.status} {urlsplit(r.url).path}") if r.url.startswith(API) and r.status in (401,403) else None)
                if engine == pw.chromium:
                    tenant, _ = seed_from_browser(page)
                    export_statement(page,tenant)
                    exercise_adjustment(page,tenant)
                    exercise_tenant_center(page,tenant)
                    exercise_entity_centers(page,tenant)
                    exercise_financial_centers(page,tenant)
                    exercise_contextual_reports(page,tenant)
                    exercise_standalone_cheque(page,tenant)
                    exercise_financial_periods(page)
                    exercise_numeric_dashboard(page)
                    exercise_flexible_payment_draft(page)
                    exercise_unified_contract(page)
                    exercise_prospective_rescheduling(page)
                    exercise_sim_integrated_workflow(page)
                    exercise_receipt_attribution(page)
                    exercise_rec_int_collection(page)
                    exercise_rec_int_direct(page)
                inspect_routes(page,visual=(engine == pw.chromium))
                if engine == pw.chromium:
                    exercise_roles(page,browser,viewport)
                assert not errors, f"{engine.name} browser/API errors: {errors}"
                print(f"PASS: {engine.name} viewport {viewport['width']}x{viewport['height']}, no uncaught errors or API 5xx")
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

if __name__ == "__main__":
    main()
