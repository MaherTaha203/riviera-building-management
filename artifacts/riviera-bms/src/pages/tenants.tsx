import { Users as PageIcon } from "lucide-react";
import { useEffect } from "react";
import { useLocation } from "wouter";
import { TenantCenter } from "@/components/TenantCenter";
import { TenantFormDialog } from "@/components/TenantActionsDialog";
import { useTenantContext } from "@/lib/tenant-context";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { useState } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useOpenNewSignal } from "@/lib/shortcuts";
import { useListTenants } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { usePersistedView } from "@/lib/usePersistedView";
import { Plus, Users, Phone, Mail, CreditCard, Coins } from "lucide-react";
import { usePrint, fmtMoney } from "@/lib/print";
import { ReportTable } from "@/lib/print/documents";
import { formatAmount } from "@/lib/format";


export default function Tenants() {
  const { canWrite } = usePermissions();
  const contextId=useTenantContext();
  const [,navigate]=useLocation();
  const [centerId,setCenterId]=useState<number|null>(contextId);
  useEffect(()=>{setCenterId(contextId);},[contextId]);
  useEffect(()=>{if(!canWrite)setOpen(false);},[canWrite]);
  const closeCenter=()=>{setCenterId(null);if(contextId!==null)navigate("/tenants");};
  const { data: tenants = [], isLoading, isError, isFetching } = useListTenants();
  const [open,setOpen]=useState(false);
  const [view, setView, resetView] = usePersistedView("tenants", "filters", { search: "" });
  const { search } = view;

  const openNew = () => {if(canWrite)setOpen(true);};
  useOpenNewSignal("/tenants",openNew);

  const filtered = (tenants as any[]).filter((t: any) =>
    !search || t.name.includes(search) || t.phone.includes(search)
  );

  const print = usePrint();
  // "balance" is a cumulative total of every receipt ever recorded for the
  // tenant (it only ever increases) — NOT what they currently owe. That is
  // amountDueILS, derived from their rent charges. Keeping the two on separate
  // columns/reports (and never under the ambiguous word "الرصيد" alone) avoids
  // the exact confusion that made a tenant look "settled" while still owing rent.
  const tenantColumns = [
    { label: "الاسم", render: (t: any) => t.name },
    { label: "النوع", render: (t: any) => (t.type === "company" ? "شركة" : "فرد") },
    { label: "الهاتف", render: (t: any) => <span className="ltr-nums">{t.phone}</span> },
    { label: "إجمالي المقبوضات (شيكل)", render: (t: any) => <span className="ltr-nums">{fmtMoney(t.balance, "ILS")}</span> },
  ];
  const dueColumns = [
    { label: "الاسم", render: (t: any) => t.name },
    { label: "النوع", render: (t: any) => (t.type === "company" ? "شركة" : "فرد") },
    { label: "الهاتف", render: (t: any) => <span className="ltr-nums">{t.phone}</span> },
    { label: "المستحق عليه (شيكل)", render: (t: any) => <span className="ltr-nums">{fmtMoney(t.amountDueILS ?? 0, "ILS")}</span> },
  ];
  const printList = () => print(
    <ReportTable columns={tenantColumns} rows={filtered} />,
    { title: "قائمة المستأجرين" },
  );
  const printOutstanding = () => {
    // Outstanding = amountDueILS (unsettled rent charges), never `balance`
    // (historical receipts) — a report titled "outstanding dues" must show
    // what is still owed, not what has already been paid.
    const owing = (tenants as any[]).filter((t: any) => Number(t.amountDueILS ?? 0) > 0);
    print(
      <ReportTable columns={dueColumns} rows={owing} emptyText="لا توجد مبالغ مستحقة"
        footer={<tr><td colSpan={4}>الإجمالي: {fmtMoney(owing.reduce((s, t) => s + Number(t.amountDueILS ?? 0), 0), "ILS")}</td></tr>} />,
      { title: "تقرير الأرصدة المستحقة" },
    );
  };

  if (isLoading) return <div className="p-8 text-center text-muted-foreground animate-pulse">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />المستأجرون</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">إدارة بيانات المستأجرين</p>
        </div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError}
            prints={[
              { label: "طباعة القائمة", onClick: printList },
              { label: "الأرصدة المستحقة", onClick: printOutstanding },
            ]}
            exportSpec={{ label: "قائمة المستأجرين", filename: "tenants", headers: ["الاسم","النوع","الهاتف","البريد","رقم الهوية","إجمالي المقبوضات (شيكل)","المستحق عليه (شيكل)"],
              getRows: () => filtered.map((t: any) => [t.name, t.type === "company" ? "شركة" : "فرد", t.phone ?? "", t.email ?? "", t.idNumber ?? "", Number(t.balance), Number(t.amountDueILS ?? 0)]) }}
            exportSpecs={[{ label: "الأرصدة المستحقة", filename: "tenant-outstanding", headers: ["الاسم","النوع","الهاتف","المستحق عليه (شيكل)"], getRows: () => {
              const owing = (tenants as any[]).filter(t => Number(t.amountDueILS ?? 0) > 0);
              return [...owing.map(t => [t.name, t.type === "company" ? "شركة" : "فرد", t.phone ?? "", Number(t.amountDueILS ?? 0)]), ["الإجمالي", null, null, owing.reduce((sum,t)=>sum+Number(t.amountDueILS ?? 0),0)]];
            }}]}
          />
          <PermissionButton onClick={openNew} className="flex items-center gap-2"><Plus size={16} />إضافة مستأجر</PermissionButton>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <Input placeholder="بحث بالاسم أو الهاتف..." value={search} onChange={e => setView({ search: e.target.value })} className="max-w-sm" />
        {search !== "" && <Button variant="outline" size="sm" onClick={resetView}>إعادة تعيين</Button>}
      </div>

      {(tenants as any[]).length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-16 gap-4">
            <div className="p-4 bg-muted rounded-full"><Users size={32} className="text-muted-foreground" /></div>
            <div className="text-center">
              <p className="font-medium">لا يوجد مستأجرون حالياً</p>
              <p className="text-sm text-muted-foreground mt-1">ابدأ بإضافة المستأجرين في النظام</p>
            </div>
            <PermissionButton onClick={openNew} className="flex items-center gap-2">
              <Plus size={16} />إضافة مستأجر
            </PermissionButton>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filtered.map((t: any) => (
            <Card key={t.id} className=" ">
              <CardHeader className="pb-2 flex flex-row items-start justify-between">
                <div className="flex items-center gap-2">
                  <div className="p-2 bg-primary/10 rounded-md text-primary"><Users size={18} /></div>
                  <div>
                    <CardTitle className="text-base"><button type="button" className="text-primary underline-offset-2 hover:underline text-start" onClick={()=>setCenterId(t.id)}>{t.name}</button></CardTitle>
                    <Badge variant="outline" className="text-xs mt-0.5">{t.type === "company" ? "شركة" : "فرد"}</Badge>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-1.5">
                <div className="flex items-center gap-2 text-sm text-muted-foreground"><Phone size={14} /><span className="ltr-nums">{t.phone}</span></div>
                {t.email && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Mail size={14} /><span>{t.email}</span></div>}
                <div className="flex items-center gap-2 text-sm"><CreditCard size={14} />
                  <span className="text-muted-foreground">إجمالي المقبوضات:</span>
                  <span className="font-medium ltr-nums">
                    {formatAmount(Number(t.balance), "ILS")}
                  </span>
                </div>
                {Number(t.amountDueILS ?? 0) > 0 && (
                  <div className="flex items-center gap-2 text-sm">
                    <Coins size={14} />
                    <span className="text-muted-foreground">مستحق عليه:</span>
                    <span className="font-medium ltr-nums text-rose-600">{formatAmount(Number(t.amountDueILS), "ILS")}</span>
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
          {filtered.length === 0 && search && (
            <div className="col-span-3 text-center py-12 text-muted-foreground">لا توجد نتائج للبحث</div>
          )}
        </div>
      )}

      {canWrite&&open&&<TenantFormDialog tenant={null} onClose={()=>setOpen(false)}/>}
      {centerId!==null&&<TenantCenter key={centerId} tenantId={centerId} onClose={closeCenter}/>}
    </div>
  );
}
