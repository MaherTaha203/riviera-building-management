import {ReceiptVoucherForm,type ReceiptContext} from "@/components/ReceiptVoucherForm";
import { StatementSource } from "@/components/FinancialProfile";
import { ContractBalancePanel } from "@/components/ContractBalancePanel";
import { ProfileFields, ProfileLink } from "@/components/EntityProfile";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useGetTenant, useListRentCharges, useListContracts, useListReceiptVouchers, useListCheques, useListDocuments, useListAccountStatements, useCancelRentCharge } from "@workspace/api-client-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { RentChargeGenerationDialog } from "@/components/RentChargeGenerationDialog";
import { TenantFormDialog, TenantDeleteDialog } from "@/components/TenantActionsDialog";
import { ChargeAdjustmentDialog, ChargeAdjustmentHistory, useChargeAdjustmentHistory } from "@/components/ChargeAdjustmentDialog";
import { PaymentPlanDialog } from "@/components/PaymentPlanDialog";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { formatAmount, formatDate } from "@/lib/format";
import { tenantPath, entityPath } from "@/lib/tenant-context";

const tabs = [["overview","نظرة عامة"],["contracts","العقود"],["charges","الاستحقاقات"],["receipts","سندات القبض"],["cheques","الشيكات"],["statement","كشف الحساب"],["documents","المستندات"]] as const;
type Tab = typeof tabs[number][0];
type Charge = {id:number; tenantId:number; contractId:number; tenantName?:string; dueDate:string; periodStart:string; periodEnd:string; amountILS:number; allocatedILS:number; status:string; hasAdjustments?:boolean; paymentInstallmentId?:number|null; kind?:string};
const status:Record<string,string>={open:"مفتوح",settled:"مسدد",cancelled:"ملغى",pending:"قيد التحصيل",cleared:"محصل",bounced:"مرتجع",active:"نشط",expired:"منتهٍ"};
const money=(v:unknown)=>formatAmount(Number(v),"ILS");
const forTenant=<T extends {tenantId?:number|null},>(rows:T[]|undefined,id:number)=>(rows??[]).filter(row=>row.tenantId===id);
const cancelAllowed=(c:Charge)=>c.status!=="cancelled"&&Number(c.allocatedILS)===0&&!c.hasAdjustments&&!(c.paymentInstallmentId!=null&&c.kind==="rent");

function DataState({query,children,empty=false}:{query:{isLoading:boolean;isError:boolean;isFetching:boolean;refetch:()=>unknown};children:React.ReactNode;empty?:boolean}) {
  if(query.isError)return <div role="alert" className="space-y-2 text-sm text-destructive">تعذر تحميل البيانات. <Button variant="outline" size="sm" onClick={()=>void query.refetch()}>إعادة المحاولة</Button></div>;
  if(query.isLoading)return <p className="text-sm text-muted-foreground">جارٍ التحميل…</p>;
  return <>{query.isFetching&&<p className="text-xs text-muted-foreground">جارٍ تحديث البيانات…</p>}{empty?<p className="text-sm text-muted-foreground">لا توجد سجلات مرتبطة.</p>:children}</>;
}

function SummaryRows({rows}:{rows:RelatedRow[]}) {
  return <div className="space-y-1">{rows.map(({id,title,detail,right})=><div key={id} className="rounded border p-2 text-sm flex flex-wrap justify-between gap-2"><div><strong>{title}</strong>{detail&&<p className="text-xs">{detail}</p>}</div>{right}</div>)}</div>;
}

type RelatedRow = {id:number;title:React.ReactNode;detail?:React.ReactNode;right?:React.ReactNode};
type RelatedQuery = Parameters<typeof DataState>[0]["query"];
const destinations = {
  contracts: ["/contracts","إدارة العقود المرتبطة"],
  receipts: ["/receipt-vouchers","إدارة سندات القبض المرتبطة"],
  cheques: ["/cheques","إدارة الشيكات المرتبطة"],
  documents: ["/documents","إدارة مستندات المستأجر"],
  statement: ["/account-statements","كشف الحساب الكامل والطباعة والتصدير"],
} as const;
function RelatedPanel({query,rows,tab,go}:{query:RelatedQuery;rows:RelatedRow[];tab:keyof typeof destinations;go:(path:string)=>void}) {
  const [path,label]=destinations[tab];
  return <><DataState query={query} empty={!rows.length}><SummaryRows rows={rows}/></DataState><Button variant="outline" onClick={()=>go(path)}>{label}</Button></>;
}

export function TenantCenter({tenantId,initialChargeId,initialTab="overview",onClose}:{tenantId:number;initialChargeId?:number;initialTab?:Tab;onClose:()=>void}) {
  const [receipt,setReceipt]=useState<ReceiptContext|null>(null);
  const [tab,setTab]=useState<Tab>(initialTab);
  const [chargeId,setChargeId]=useState<number|null>(initialChargeId??null);
  const [history,setHistory]=useState(false);
  const [showCancelled,setShowCancelled]=useState(false);
  const [adjust,setAdjust]=useState<Charge|null>(null);
  const [cancelId,setCancelId]=useState<number|null>(null);
  const [generate,setGenerate]=useState(false);
  const [edit,setEdit]=useState(false);
  const [remove,setRemove]=useState(false);
  const [plan,setPlan]=useState<{id:number;contractNumber:string}|null>(null);
  const {canWrite}=usePermissions();
  useEffect(()=>{if(!canWrite){setAdjust(null);setCancelId(null);setEdit(false);setRemove(false);setGenerate(false);setReceipt(null);}},[canWrite]);
  const [,navigate]=useLocation();
  const qc=useQueryClient(),{toast}=useToast();
  const cancel=useCancelRentCharge(),cancelLock=useRef(false);
  const tenant=useGetTenant(tenantId);
  const charges=useListRentCharges({tenantId},{query:{enabled:tab==="charges"} as any});
  const contracts=useListContracts({query:{enabled:tab==="contracts"||tab==="overview"||tab==="charges"} as any});
  const receipts=useListReceiptVouchers({query:{enabled:tab==="receipts"} as any});
  const cheques=useListCheques(undefined,{query:{enabled:tab==="cheques"} as any});
  const docs=useListDocuments({entityType:"tenant",entityId:tenantId},{query:{enabled:tab==="documents"} as any});
  const statement=useListAccountStatements({tenantId},{query:{enabled:tab==="overview"||tab==="statement"} as any});
  const person=tenant.data;
  const chargeRows=forTenant(charges.data,tenantId) as Charge[];
  const selected=chargeRows.find(c=>c.id===chargeId);
  const events=useChargeAdjustmentHistory(history&&tab==="charges"?selected?.id:undefined);
  const contractRows=forTenant(contracts.data,tenantId);
  const receiptRows=forTenant(receipts.data,tenantId);
  const chequeRows=forTenant(cheques.data,tenantId);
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
    <Dialog open={!adjust&&!cancelId&&!plan&&!edit&&!remove&&!generate&&!receipt} onOpenChange={o=>{if(!o&&!adjust&&!cancelId&&!plan&&!edit&&!remove&&!generate&&!receipt)onClose();}}>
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
            <DataState query={contracts}><ContractBalancePanel contracts={contractRows.filter(c=>c.status==="active")} scope="العقود النشطة للمستأجر"/></DataState>
            <DataState query={tenant}>
              {person&&<ProfileFields fields={[["الاسم",person.name],["النوع",person.type==="company"?"شركة":"فرد"],["الهاتف",person.phone],["البريد",person.email],["الهوية",person.idNumber],["العنوان",person.address],["ملاحظات",person.notes]]}/>}
            </DataState>
            <DataState query={statement}>{statement.data&&<div className="grid grid-cols-1 sm:grid-cols-3 gap-2">{[["إجمالي الاستحقاقات",statement.data.totalDebit],["السداد والخصومات",statement.data.totalCredit],[Number(statement.data.closingBalance)<0?"رصيد لصالح المستأجر":"الرصيد المحاسبي المستحق",Math.abs(Number(statement.data.closingBalance))]].map(([label,value])=><div key={String(label)} className="rounded border p-2 text-sm"><p className="text-muted-foreground">{label}</p><strong>{money(value)}</strong></div>)}</div>}</DataState>
            <div className="flex flex-wrap gap-2">
              <PermissionButton disabled={!fresh} onClick={()=>setReceipt({tenantId,tenantName:person?.name})}>تسجيل قبض</PermissionButton>
              <Button variant="outline" onClick={()=>setTab("statement")}>كشف الحساب</Button>
              {canWrite&&<details className="w-full border rounded p-2"><summary className="cursor-pointer text-sm font-medium">إدارة بيانات المستأجر</summary><div className="flex flex-wrap gap-2 pt-2"><PermissionButton variant="outline" disabled={!fresh} onClick={()=>setEdit(true)}>تعديل بيانات المستأجر</PermissionButton><PermissionButton disabled={!fresh} variant="destructive" onClick={()=>setRemove(true)}>حذف المستأجر</PermissionButton></div></details>}
            </div>
          </>}
          {tab==="charges"&&<>
            <DataState query={contracts}><ContractBalancePanel contracts={contractRows.filter(c=>c.status==="active")} scope="العقود النشطة للمستأجر"/></DataState>
            <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-sm text-muted-foreground">اختر استحقاقاً ثم نفّذ الإجراء من اللوحة أعلاه.</p>{canWrite&&<details><summary className="cursor-pointer text-sm font-medium">إدارة الاستحقاقات</summary><div className="pt-2"><PermissionButton size="sm" variant="outline" disabled={!fresh} onClick={()=>setGenerate(true)}>إنشاء الاستحقاقات</PermissionButton><p className="text-xs text-muted-foreground mt-1">إنشاء قيود مستحقة من العقود، وليس تسجيل قبض.</p></div></details>}</div>
            <DataState query={charges} empty={!chargeRows.length}>
              {selected&&<div key={selected.id} className="rounded border p-3 space-y-2" data-testid="charge-action-panel">
                <div className="flex justify-between gap-2 items-center"><strong className="text-sm">استحقاق {formatDate(selected.dueDate)}</strong><span className="text-xs text-muted-foreground">المتبقي {money(selected.status==="cancelled"?0:Number(selected.amountILS)-Number(selected.allocatedILS))}</span></div>
                {canWrite&&selected.status!=="cancelled"&&Number(selected.amountILS)>Number(selected.allocatedILS)&&<PermissionButton size="sm" disabled={!chargeReady} onClick={()=>setReceipt({tenantId,tenantName:person?.name,contractId:selected.contractId??undefined,amount:Number(selected.amountILS)-Number(selected.allocatedILS)})}>تسجيل دفعة</PermissionButton>}
                <details className="border-t pt-2">
                  <summary className="cursor-pointer text-sm font-medium">التعديلات والإجراءات المحاسبية</summary>
                  <div className="space-y-2 pt-2">
                    {canWrite&&selected.status!=="cancelled"&&<div><PermissionButton size="sm" variant="outline" disabled={!chargeReady} onClick={()=>setAdjust(selected)}>تعديل مالي</PermissionButton><p className="text-xs text-muted-foreground">تصحيح قيمة الاستحقاق بقيد موثق؛ لا يسجل قبضاً.</p></div>}
                    <Button variant="outline" size="sm" onClick={()=>setHistory(v=>!v)}>{history?"إخفاء سجل التعديلات":"سجل التعديلات"}</Button>
                    {canWrite&&cancelAllowed(selected)&&<div><PermissionButton size="sm" variant="destructive" disabled={!chargeReady} onClick={()=>setCancelId(selected.id)}>إلغاء الاستحقاق</PermissionButton><p className="text-xs text-muted-foreground">عكس القيد فقط إذا كان الإلغاء مسموحاً.</p></div>}
                    {canWrite&&!cancelAllowed(selected)&&<p className="text-xs text-muted-foreground">الإلغاء غير متاح لهذا الاستحقاق وفق حالته أو ارتباطاته.</p>}
                    {history&&<DataState query={events} empty={!events.data?.length}><ChargeAdjustmentHistory events={events.data}/></DataState>}
                  </div>
                </details>
              </div>}
              {chargeRows.some(c=>c.status==="cancelled")&&<Button size="sm" variant="ghost" aria-expanded={showCancelled} onClick={()=>setShowCancelled(v=>!v)}>{showCancelled?"إخفاء الملغاة":"عرض الملغاة ("+chargeRows.filter(c=>c.status==="cancelled").length+")"}</Button>}
              <div className="space-y-1">{chargeRows.filter(c=>showCancelled||c.status!=="cancelled"||c.id===chargeId).map(c=><button type="button" key={c.id} data-testid={"tenant-charge-"+c.id} aria-pressed={c.id===chargeId} onClick={()=>{setChargeId(c.id);setHistory(false);}} className={"w-full rounded border p-2 text-start text-sm "+(c.id===chargeId?"border-primary bg-primary/5":"")}><div className="flex items-center justify-between gap-2"><strong>{formatDate(c.dueDate)} · عقد #{c.contractId}</strong><Badge variant="outline">{status[c.status]??c.status}</Badge></div><div className="mt-1 grid grid-cols-3 gap-1 text-xs"><span>المبلغ {money(c.amountILS)}</span><span>المخصص {money(c.allocatedILS)}</span><span>المتبقي {money(c.status==="cancelled"?0:Number(c.amountILS)-Number(c.allocatedILS))}</span></div></button>)}</div>
            </DataState>
          </>}
          {tab==="contracts"&&<RelatedPanel tab={tab} query={contracts} go={go} rows={contractRows.map(c=>({id:c.id,title:<ProfileLink onClick={()=>{onClose();navigate(entityPath(tenantPath("/contracts",tenantId),"contractId",c.id));}}>{c.contractNumber} · {c.unitNumber}</ProfileLink>,detail:formatDate(c.startDate)+" — "+formatDate(c.endDate),right:<Button size="sm" variant="outline" onClick={()=>setPlan({id:c.id,contractNumber:c.contractNumber})}>جدول الدفعات</Button>}))}/>}
          {tab==="receipts"&&<RelatedPanel tab={tab} query={receipts} go={go} rows={receiptRows.map(v=>({id:v.id,title:<ProfileLink onClick={()=>{onClose();navigate(entityPath(tenantPath("/receipt-vouchers",tenantId),"voucherId",v.id));}}>{v.voucherNumber} · {formatDate(v.date)}</ProfileLink>,right:money(v.amountILS)}))}/>}
          {tab==="cheques"&&<RelatedPanel tab={tab} query={cheques} go={go} rows={chequeRows.map(c=>({id:c.id,title:<ProfileLink onClick={()=>{onClose();navigate(entityPath(tenantPath("/cheques",tenantId),"chequeId",c.id));}}>{c.chequeNumber} · {c.bankName}</ProfileLink>,detail:money(c.amountILS)+" · "+formatDate(c.dueDate),right:<Badge variant="outline">{status[c.status]??c.status}</Badge>}))}/>}
          {tab==="statement"&&<RelatedPanel tab={tab} query={statement} go={go} rows={(statement.data?.entries??[]).map(e=>({id:e.id,title:<StatementSource entry={e}>{formatDate(e.date)} · {e.description}</StatementSource>,detail:<span className="grid grid-cols-3 gap-1"><span>مدين {money(e.debit)}</span><span>دائن {money(e.credit)}</span><span>الرصيد {money(e.balance)}</span></span>}))}/>}
          {tab==="documents"&&<RelatedPanel tab={tab} query={docs} go={go} rows={documentRows.map(d=>({id:d.id,title:d.name+" · "+d.fileType}))}/>}
        </div>
      </DialogContent>
    </Dialog>
    {canWrite&&receipt&&<ReceiptVoucherForm context={receipt} onClose={()=>setReceipt(null)}/>}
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
