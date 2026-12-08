import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch, useGetTenant, useListRentCharges, useListContracts, useListReceiptVouchers, useListCheques, useListDocuments, useListAccountStatements, useCancelRentCharge } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { RentChargeGenerationDialog } from "@/components/RentChargeGenerationDialog";
import { TenantFormDialog, TenantDeleteDialog } from "@/components/TenantActionsDialog";
import { ChargeAdjustmentDialog } from "@/components/ChargeAdjustmentDialog";
import { PaymentPlanDialog } from "@/components/PaymentPlanDialog";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { formatAmount, formatDate } from "@/lib/format";
import { tenantPath } from "@/lib/tenant-context";

const tabs = [["overview","نظرة عامة"],["contracts","العقود"],["charges","الاستحقاقات"],["receipts","سندات القبض"],["cheques","الشيكات"],["statement","كشف الحساب"],["documents","المستندات"]] as const;
type Tab = typeof tabs[number][0];
type Charge = {id:number; tenantId:number; contractId:number; tenantName?:string; dueDate:string; periodStart:string; periodEnd:string; amountILS:number; allocatedILS:number; status:string; hasAdjustments?:boolean; paymentInstallmentId?:number|null; kind?:string};
type Adjustment = {id:number; effectiveDate:string; deltaILS:string; reason:string};
const status:Record<string,string>={open:"مفتوح",settled:"مسدد",cancelled:"ملغى",pending:"قيد التحصيل",cleared:"محصل",bounced:"مرتجع",active:"نشط",expired:"منتهٍ"};
const money=(v:unknown)=>formatAmount(Number(v),"ILS");
const cancelAllowed=(c:Charge)=>c.status!=="cancelled"&&Number(c.allocatedILS)===0&&!c.hasAdjustments&&!(c.paymentInstallmentId!=null&&c.kind==="rent");

function DataState({query,children,empty=false}:{query:{isLoading:boolean;isError:boolean;isFetching:boolean;refetch:()=>unknown};children:React.ReactNode;empty?:boolean}) {
  if(query.isError)return <div role="alert" className="space-y-2 text-sm text-destructive">تعذر تحميل البيانات. <Button variant="outline" size="sm" onClick={()=>void query.refetch()}>إعادة المحاولة</Button></div>;
  if(query.isLoading)return <p className="text-sm text-muted-foreground">جارٍ التحميل…</p>;
  return <>{query.isFetching&&<p className="text-xs text-muted-foreground">جارٍ تحديث البيانات…</p>}{empty?<p className="text-sm text-muted-foreground">لا توجد سجلات مرتبطة.</p>:children}</>;
}

function History({chargeId}:{chargeId:number}) {
  const path="/api/rent-charges/"+chargeId+"/adjustments";
  const query=useQuery({queryKey:[path],queryFn:()=>customFetch<Adjustment[]>(path)});
  return <DataState query={query} empty={!query.data?.length}><div className="space-y-1">{query.data?.map(e=><div key={e.id} className="rounded border p-2 text-xs">{formatDate(e.effectiveDate)} · {Number(e.deltaILS)<0?"خصم":"إضافة"} {money(Math.abs(Number(e.deltaILS)))} · {e.reason}</div>)}</div></DataState>;
}

export function TenantCenter({tenantId,initialChargeId,initialTab="overview",onClose}:{tenantId:number;initialChargeId?:number;initialTab?:Tab;onClose:()=>void}) {
  const [tab,setTab]=useState<Tab>(initialTab);
  const [chargeId,setChargeId]=useState<number|null>(initialChargeId??null);
  const [history,setHistory]=useState(false);
  const [adjust,setAdjust]=useState<Charge|null>(null);
  const [cancelId,setCancelId]=useState<number|null>(null);
  const [generate,setGenerate]=useState(false);
  const [edit,setEdit]=useState(false);
  const [remove,setRemove]=useState(false);
  const [plan,setPlan]=useState<{id:number;contractNumber:string}|null>(null);
  const {canWrite}=usePermissions();
  useEffect(()=>{if(!canWrite){setAdjust(null);setCancelId(null);setEdit(false);setRemove(false);setGenerate(false);}},[canWrite]);
  const [,navigate]=useLocation();
  const qc=useQueryClient(),{toast}=useToast();
  const cancel=useCancelRentCharge(),cancelLock=useRef(false);
  const tenant=useGetTenant(tenantId);
  const charges=useListRentCharges({tenantId},{query:{enabled:tab==="charges"} as any});
  const contracts=useListContracts({query:{enabled:tab==="contracts"} as any});
  const receipts=useListReceiptVouchers({query:{enabled:tab==="receipts"} as any});
  const cheques=useListCheques(undefined,{query:{enabled:tab==="cheques"} as any});
  const docs=useListDocuments({entityType:"tenant",entityId:tenantId},{query:{enabled:tab==="documents"} as any});
  const statement=useListAccountStatements({tenantId},{query:{enabled:tab==="overview"||tab==="statement"} as any});
  const person=tenant.data;
  const chargeRows=(charges.data??[]).filter(c=>c.tenantId===tenantId) as Charge[];
  const selected=chargeRows.find(c=>c.id===chargeId);
  const contractRows=(contracts.data??[]).filter(c=>c.tenantId===tenantId);
  const receiptRows=(receipts.data??[]).filter(c=>c.tenantId===tenantId);
  const chequeRows=(cheques.data??[]).filter(c=>c.tenantId===tenantId);
  const documentRows=(docs.data??[]).filter(d=>d.entityType==="tenant"&&d.entityId===tenantId);
  const fresh=!!person&&!tenant.isError&&!tenant.isFetching;
  const chargeReady=fresh&&!charges.isError&&!charges.isFetching;
  const go=(path:string)=>{onClose();navigate(tenantPath(path,tenantId));};
  const doCancel=async()=>{
    if(!canWrite||!chargeReady||cancelLock.current||!selected||selected.id!==cancelId||!cancelAllowed(selected))return;
    cancelLock.current=true;
    try{await cancel.mutateAsync({id:selected.id});toast({title:"تم إلغاء الاستحقاق"});await invalidateFinancial(qc);}
    catch(e:unknown){toast({title:"تعذر الإلغاء",description:e instanceof Error?e.message:"راجع الاستحقاق",variant:"destructive"});}
    finally{cancelLock.current=false;setCancelId(null);}
  };
  return <>
    <Dialog open onOpenChange={o=>{if(!o&&!adjust&&!cancelId&&!plan&&!edit&&!remove&&!generate)onClose();}}>
      <DialogContent dir="rtl" className="sm:max-w-[850px] max-h-[calc(100dvh-1.5rem)] flex flex-col overflow-hidden" data-testid="tenant-center">
        <DialogHeader className="shrink-0 border-b pb-2 pe-7">
          <DialogTitle>ملف المستأجر — {person?.name??"جاري التحميل"}</DialogTitle>
          <DialogDescription>{person?.phone??""}{!canWrite?" · للاطلاع فقط":""}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-1 shrink-0" role="tablist" aria-label="أقسام ملف المستأجر">
          {tabs.map(([id,label])=><Button key={id} role="tab" aria-selected={tab===id} size="sm" variant={tab===id?"default":"outline"} onClick={()=>setTab(id)}>{label}</Button>)}
        </div>
        <div className="min-h-0 overflow-y-auto space-y-3 p-1" role="tabpanel">
          {tenant.isError?<DataState query={tenant}>{null}</DataState>:null}
          {tab==="overview"&&<>
            <DataState query={tenant}>
              {person&&<div className="grid grid-cols-2 gap-2 text-sm"><div>الاسم: {person.name}</div><div>النوع: {person.type==="company"?"شركة":"فرد"}</div><div>الهاتف: {person.phone}</div><div>البريد: {person.email||"—"}</div><div>الهوية: {person.idNumber||"—"}</div><div>العنوان: {person.address||"—"}</div><div className="col-span-2">ملاحظات: {person.notes||"—"}</div></div>}
            </DataState>
            <DataState query={statement}>{statement.data&&<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">{[["إجمالي الاستحقاقات",statement.data.totalDebit],["السداد والخصومات",statement.data.totalCredit],[Number(statement.data.closingBalance)<0?"رصيد لصالح المستأجر":"المستحق على المستأجر",Math.abs(Number(statement.data.closingBalance))]].map(([label,value])=><div key={String(label)} className="rounded border p-2 text-sm"><p className="text-muted-foreground">{label}</p><strong>{money(value)}</strong></div>)}</div>}</DataState>
            <div className="flex flex-wrap gap-2">
              <PermissionButton disabled={!fresh} onClick={()=>setEdit(true)}>تعديل بيانات المستأجر</PermissionButton>
              <PermissionButton disabled={!fresh} variant="destructive" onClick={()=>setRemove(true)}>حذف المستأجر</PermissionButton>
              <Button variant="outline" onClick={()=>setTab("statement")}>كشف الحساب</Button>
            </div>
          </>}
          {tab==="charges"&&<>
            <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-sm text-muted-foreground">اختر استحقاقاً محدداً لإظهار إجراءاته.</p><PermissionButton size="sm" disabled={!fresh} onClick={()=>setGenerate(true)}>توليد استحقاقات</PermissionButton></div>
            <DataState query={charges} empty={!chargeRows.length}>
              <div className="space-y-1">{chargeRows.map(c=><button type="button" key={c.id} data-testid={"tenant-charge-"+c.id} aria-pressed={c.id===chargeId} onClick={()=>{setChargeId(c.id);setHistory(false);}} className={"w-full rounded border p-2 text-start text-sm "+(c.id===chargeId?"border-primary bg-primary/5":"")}><div className="flex items-center justify-between gap-2"><strong>{formatDate(c.dueDate)} · عقد #{c.contractId}</strong><Badge variant="outline">{status[c.status]??c.status}</Badge></div><div className="mt-1 grid grid-cols-3 gap-1 text-xs"><span>المبلغ {money(c.amountILS)}</span><span>المخصص {money(c.allocatedILS)}</span><span>المتبقي {money(c.status==="cancelled"?0:Number(c.amountILS)-Number(c.allocatedILS))}</span></div></button>)}</div>
              {selected&&<div className="rounded border p-3 space-y-2"><strong className="text-sm">إجراءات استحقاق {formatDate(selected.dueDate)}</strong><div className="flex flex-wrap gap-2">
                {selected.status!=="cancelled"&&<PermissionButton size="sm" disabled={!chargeReady} onClick={()=>setAdjust(selected)}>تعديل مالي</PermissionButton>}
                <Button variant="outline" size="sm" onClick={()=>setHistory(v=>!v)}>سجل التعديلات</Button>
                {cancelAllowed(selected)&&<PermissionButton size="sm" variant="destructive" disabled={!chargeReady} onClick={()=>setCancelId(selected.id)}>إلغاء الاستحقاق</PermissionButton>}
                <PermissionButton size="sm" variant="outline" disabled={!fresh} onClick={()=>go("/receipt-vouchers")}>تسجيل دفعة</PermissionButton>
              </div>{!cancelAllowed(selected)&&<p className="text-xs text-muted-foreground">الإلغاء غير متاح لهذا الاستحقاق وفق حالته أو ارتباطاته.</p>}{history&&<History key={selected.id} chargeId={selected.id}/>}</div>}
            </DataState>
          </>}
          {tab==="contracts"&&<><DataState query={contracts} empty={!contractRows.length}>{contractRows.map(c=><div key={c.id} className="rounded border p-2 text-sm flex flex-wrap justify-between gap-2"><div><strong>{c.contractNumber} · {c.unitNumber}</strong><p className="text-xs">{formatDate(c.startDate)} — {formatDate(c.endDate)}</p></div><Button size="sm" variant="outline" onClick={()=>setPlan({id:c.id,contractNumber:c.contractNumber})}>جدول الدفعات</Button></div>)}</DataState><Button variant="outline" onClick={()=>go("/contracts")}>إدارة العقود المرتبطة</Button></>}
          {tab==="receipts"&&<><DataState query={receipts} empty={!receiptRows.length}>{receiptRows.map(v=><div key={v.id} className="rounded border p-2 text-sm flex justify-between gap-2"><span>{v.voucherNumber} · {formatDate(v.date)}</span><strong>{money(v.amountILS)}</strong></div>)}</DataState><Button variant="outline" onClick={()=>go("/receipt-vouchers")}>إدارة سندات القبض المرتبطة</Button></>}
          {tab==="cheques"&&<><DataState query={cheques} empty={!chequeRows.length}>{chequeRows.map(c=><div key={c.id} className="rounded border p-2 text-sm"><div className="flex justify-between"><strong>{c.chequeNumber} · {c.bankName}</strong><Badge variant="outline">{status[c.status]??c.status}</Badge></div><p>{money(c.amountILS)} · {formatDate(c.dueDate)}</p></div>)}</DataState><Button variant="outline" onClick={()=>go("/cheques")}>إدارة الشيكات المرتبطة</Button></>}
          {tab==="statement"&&<><DataState query={statement} empty={!statement.data?.entries?.length}>{statement.data?.entries?.map(e=><div key={e.id} className="rounded border p-2 text-xs"><strong>{formatDate(e.date)} · {e.description}</strong><div className="grid grid-cols-3 gap-1 mt-1"><span>مدين {money(e.debit)}</span><span>دائن {money(e.credit)}</span><span>الرصيد {money(e.balance)}</span></div></div>)}</DataState><Button variant="outline" onClick={()=>go("/account-statements")}>كشف الحساب الكامل والطباعة والتصدير</Button></>}
          {tab==="documents"&&<><DataState query={docs} empty={!documentRows.length}>{documentRows.map(d=><div key={d.id} className="rounded border p-2 text-sm">{d.name} · {d.fileType}</div>)}</DataState><Button variant="outline" onClick={()=>go("/documents")}>إدارة مستندات المستأجر</Button></>}
        </div>
      </DialogContent>
    </Dialog>
    {canWrite&&generate&&<RentChargeGenerationDialog lockedTenantId={tenantId} onClose={()=>setGenerate(false)}/>}
    {canWrite&&edit&&person&&<TenantFormDialog tenant={person} onClose={()=>setEdit(false)}/>}
    {canWrite&&remove&&person&&<TenantDeleteDialog tenant={person} onClose={()=>setRemove(false)} onDeleted={onClose}/>}
    {canWrite&&adjust&&<ChargeAdjustmentDialog key={adjust.id} charge={adjust} onClose={()=>setAdjust(null)}/>}
    <PaymentPlanDialog contract={plan} onClose={()=>setPlan(null)}/>
    <AlertDialog open={canWrite&&cancelId!==null} onOpenChange={o=>{if(!o&&!cancelLock.current)setCancelId(null);}}>
      <AlertDialogContent dir="rtl"><AlertDialogHeader><AlertDialogTitle>إلغاء الاستحقاق</AlertDialogTitle><AlertDialogDescription>سيُوسم الاستحقاق كملغى ويُعكس قيده. لا يُسمح بالإلغاء عند وجود تخصيصات أو تعديل مالي أو جدول دفعات معتمد.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>تراجع</AlertDialogCancel><AlertDialogAction disabled={cancel.isPending||!chargeReady} onClick={doCancel}>إلغاء الاستحقاق</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
    </AlertDialog>
  </>;
}
