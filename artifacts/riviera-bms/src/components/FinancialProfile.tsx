import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogAction, AlertDialogCancel } from "@/components/ui/alert-dialog";
import { ReportTable } from "@/lib/print/documents";
import { usePrint, fmtDate, fmtMoney } from "@/lib/print";
import { useLocation, useSearch } from "wouter";
import { useEntityContext, entityPath } from "@/lib/tenant-context";
import { EntityProfile, ProfileFields, ProfileLink } from "@/components/EntityProfile";
import { usePermissions, PermissionButton } from "@/lib/permissions";
import { Button } from "@/components/ui/button";
import { formatAmount, formatDate } from "@/lib/format";
import type { ReactNode } from "react";
import {ScopedReceiptReversalPanel} from "./ScopedReceiptReversalPanel";

export const payMethodLabels:Record<string,string>={cash:"نقداً",bank_transfer:"حوالة بنكية",cheque:"شيك",other:"أخرى"};
export const chequeStatusColors:Record<string,"default"|"secondary"|"destructive"|"outline">={pending:"secondary",deposited:"secondary",cleared:"default",bounced:"destructive",cancelled:"outline"};
const commonStatus={bounced:"مرتجع",cancelled:"ملغى"};
export const receiptChequeLabels:Record<string,string>={...commonStatus,pending:"قيد التحصيل",deposited:"قيد التحصيل",cleared:"محصّل"};
export const paymentChequeLabels:Record<string,string>={...commonStatus,pending:"قيد الصرف",deposited:"قيد الصرف",cleared:"مصروف"};
export const chequeLabels:Record<string,string>={...commonStatus,pending:"معلق",deposited:"مودع",cleared:"محصل"};

export function useFinancialProfile(key:string) {
  const id=useEntityContext(key),query=useSearch(),[path,navigate]=useLocation();
  const params=new URLSearchParams(query);params.delete(key);
  const list=path+(params.size?"?"+params.toString():"");
  const close=()=>navigate(list);
  return {id,show:(id:number)=>navigate(entityPath(list,key,id)),close,
    details:(record:unknown,isLoading:boolean,isFetching:boolean,isError:boolean,modalOpen:unknown)=>({id:modalOpen?null:id,record,busy:isLoading||isFetching,blocked:isError,onClose:()=>{if(!modalOpen)close();}})};
}
export function SourceLink({path,idKey,id,children}:{path:string;idKey:string;id?:number|null;children:ReactNode}){
  const [,navigate]=useLocation();
  return id!=null&&id>0?<ProfileLink onClick={()=>navigate(entityPath(path,idKey,id))}>{children}</ProfileLink>:<>{children}</>;
}
export function FinancialProfile({id,title,testId,record,fields,busy,blocked,onClose,children}:{id:number|null;title:string;testId:string;record:unknown;fields:[string,ReactNode][];busy:boolean;blocked:boolean;onClose:()=>void;children:ReactNode}){
  const {canWrite}=usePermissions();
  if(id===null)return null;
  return <EntityProfile title={title} description={canWrite?"بيانات العملية وإجراءاتها":"للاطلاع فقط"} testId={testId} onClose={onClose}>
    {record&&!blocked?<><ProfileFields fields={fields}/><div className="flex flex-wrap gap-2">{children}</div></>:<p role="status">{busy?"جاري التحميل...":"السجل غير متاح في هذا السياق"}</p>}
  </EntityProfile>;
}
export const ils=(v:number)=>formatAmount(Number(v),"ILS");
export function VoucherProfile({id,record,receipt,busy,blocked,onClose,onEdit,onDelete,onPrint}:{id:number|null;record:any;receipt:boolean;busy:boolean;blocked:boolean;onClose:()=>void;onEdit:()=>void;onDelete:()=>void;onPrint:()=>void}){
  const v=record;
  const locked=!!v?.installmentProtected||(v?.chequeStatus!=null&&v.chequeStatus!=="pending");
  return <FinancialProfile id={id} title={(receipt?"ملف سند القبض — ":"ملف سند الصرف — ")+(v?.voucherNumber??"#"+id)} testId={receipt?"receipt-center":"payment-center"} record={v} busy={busy} blocked={blocked} onClose={onClose} fields={v?[
    ["التاريخ",formatDate(v.date)],[receipt?"الدافع":"المستفيد",receipt?v.payerName:v.beneficiaryName],
    receipt?["المستأجر",<SourceLink path="/tenants" idKey="tenantId" id={v.tenantId}>{v.tenantName??(v.tenantId?"#"+v.tenantId:"—")}</SourceLink>]:["البند",v.category],
    ...(receipt?[["العقد",<SourceLink path="/contracts" idKey="contractId" id={v.contractId}>{v.contractId?"#"+v.contractId:"—"}</SourceLink>]] as [string,ReactNode][]:[]),
    ["المبلغ",formatAmount(v.amount,v.currency)],["المبلغ بالشيكل",ils(v.amountILS)],["سعر الصرف",v.exchangeRate],["طريقة الدفع",payMethodLabels[v.paymentMethod]??v.paymentMethod],
    ...(receipt&&v.contractSettlement?[["التحصيل الفعلي",ils(v.contractSettlement.bookedAppliedILS)],["تسوية الدفعة",ils(v.contractSettlement.settlementILS)],["فرق الصرف",ils(Number(v.contractSettlement.bookedAppliedILS)-Number(v.contractSettlement.settlementILS))]] as [string,ReactNode][]:[]),
    ["الحساب البنكي",<SourceLink path="/bank-accounts" idKey="bankId" id={v.bankAccountId}>{v.bankName??(v.bankAccountId?"#"+v.bankAccountId:"—")}</SourceLink>],
    ["الشيك المرتبط",<SourceLink path="/cheques" idKey="chequeId" id={v.chequeId}>{v.chequeNumber??"—"}</SourceLink>],["حالة الشيك",(receipt?receiptChequeLabels:paymentChequeLabels)[v.chequeStatus]??"—"],["ملاحظات",v.notes]
  ]:[]}>
    <Button variant="outline" disabled={busy} onClick={onPrint}>طباعة</Button>
    <PermissionButton disabled={busy||!!v?.installmentProtected} onClick={onEdit}>تعديل السند</PermissionButton>
    <PermissionButton variant="destructive" disabled={busy||locked} onClick={onDelete}>إلغاء السند</PermissionButton>
    {receipt&&v?.voided&&<p role="status" className="text-xs text-destructive">سند معكوس — محفوظ للتدقيق ولا يمثل قبضاً قائماً.</p>}
    {receipt&&v?.contractSettlement&&v.canReverseScoped&&!v.voided&&["cash","bank_transfer"].includes(v.paymentMethod)&&<ScopedReceiptReversalPanel key={v.id} receipt={v}/>}
    {locked&&<p className="text-xs text-muted-foreground">{v?.installmentProtected?"السند مرتبط بدفعة محمية؛ استخدم سجل الشيك أو إجراء التصحيح المخصص حسب وسيلة الدفع.":"الشيك غير معلق؛ لا يمكن إلغاء السند وتخضع التعديلات لقيود التسوية الحالية."}</p>}
  </FinancialProfile>;
}
const sources:Record<string,[string,string]>={receipt_voucher:["/receipt-vouchers","voucherId"],payment_voucher:["/payment-vouchers","voucherId"],receipt:["/receipt-vouchers","voucherId"],payment:["/payment-vouchers","voucherId"],cheque:["/cheques","chequeId"],transfer:["/transfers","transferId"]};
export function MovementSource({type,id,children}:{type:string;id?:number|null;children:ReactNode}){
  const source=sources[type];return source?<SourceLink path={source[0]} idKey={source[1]} id={id}>{children}</SourceLink>:<>{children}</>;
}

export function FinancialConfirm({open,onClose,onConfirm,title="تأكيد الحذف",description,busy=false,action="حذف",cancel="إلغاء",danger=true}:{open:boolean;onClose:()=>void;onConfirm:()=>void;title?:string;description:ReactNode;busy?:boolean;action?:string;cancel?:string;danger?:boolean}){
  const {canWrite}=usePermissions();
  return <AlertDialog open={canWrite&&open} onOpenChange={v=>{if(!v)onClose();}}><AlertDialogContent dir="rtl"><AlertDialogHeader><AlertDialogTitle>{title}</AlertDialogTitle><AlertDialogDescription>{description}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter className="flex-row-reverse gap-2"><AlertDialogAction className={danger?"bg-destructive":undefined} disabled={busy} onClick={()=>{if(canWrite&&!busy)onConfirm();}}>{action}</AlertDialogAction><AlertDialogCancel>{cancel}</AlertDialogCancel></AlertDialogFooter></AlertDialogContent></AlertDialog>;
}
export function useVoucherRegister(rows:any[],receipt:boolean){
  const print=usePrint();
  return ()=>print(<ReportTable columns={[
    {label:"رقم السند",render:(v:any)=><span className="ltr-nums">{v.voucherNumber}</span>},
    {label:"التاريخ",render:(v:any)=><span className="ltr-nums">{fmtDate(v.date)}</span>},
    {label:receipt?"الدافع":"المستفيد",render:(v:any)=>receipt?v.payerName:v.beneficiaryName},
    ...(receipt?[]:[{label:"البند",render:(v:any)=>v.category}]),
    {label:"المبلغ (شيكل)",render:(v:any)=><span className="ltr-nums">{fmtMoney(v.amountILS,"ILS")}{v.voided?" (معكوس)":""}</span>}
  ]} rows={rows} footer={<tr><td colSpan={receipt?3:4}>الإجمالي</td><td className="ltr-nums">{fmtMoney(rows.reduce((s,v)=>s+(v.voided?0:Number(v.amountILS)),0),"ILS")}</td></tr>}/>,{title:"سجل سندات "+(receipt?"القبض":"الصرف")});
}

export function StatementSource({entry,children}:{entry:{referenceType:string;referenceId:number;chargeId?:number|null};children:ReactNode}){
  if(entry.referenceType==="rent_charge"||entry.referenceType==="charge_adjustment")return <SourceLink path="/receivables" idKey="chargeId" id={entry.referenceType==="rent_charge"?entry.referenceId:entry.chargeId}>{children}</SourceLink>;
  return <MovementSource type={entry.referenceType} id={entry.referenceId}>{children}</MovementSource>;
}
