import { useLocation, useSearch } from "wouter";
import { useEntityContext, entityPath } from "@/lib/tenant-context";
import { EntityProfile, ProfileFields, ProfileLink } from "@/components/EntityProfile";
import { usePermissions, PermissionButton } from "@/lib/permissions";
import { Button } from "@/components/ui/button";
import { formatAmount, formatDate } from "@/lib/format";
import type { ReactNode } from "react";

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
    details:(record:unknown,isLoading:boolean,isFetching:boolean,isError:boolean,modalOpen:unknown)=>({id,record,busy:isLoading||isFetching,blocked:isError,onClose:()=>{if(!modalOpen)close();}})};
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
  const locked=v?.chequeStatus!=null&&v.chequeStatus!=="pending";
  return <FinancialProfile id={id} title={(receipt?"ملف سند القبض — ":"ملف سند الصرف — ")+(v?.voucherNumber??"#"+id)} testId={receipt?"receipt-center":"payment-center"} record={v} busy={busy} blocked={blocked} onClose={onClose} fields={v?[
    ["التاريخ",formatDate(v.date)],[receipt?"الدافع":"المستفيد",receipt?v.payerName:v.beneficiaryName],
    receipt?["المستأجر",<SourceLink path="/tenants" idKey="tenantId" id={v.tenantId}>{v.tenantName??(v.tenantId?"#"+v.tenantId:"—")}</SourceLink>]:["البند",v.category],
    ...(receipt?[["العقد",<SourceLink path="/contracts" idKey="contractId" id={v.contractId}>{v.contractId?"#"+v.contractId:"—"}</SourceLink>]] as [string,ReactNode][]:[]),
    ["المبلغ",formatAmount(v.amount,v.currency)],["المبلغ بالشيكل",ils(v.amountILS)],["سعر الصرف",v.exchangeRate],["طريقة الدفع",payMethodLabels[v.paymentMethod]??v.paymentMethod],
    ["الحساب البنكي",<SourceLink path="/bank-accounts" idKey="bankId" id={v.bankAccountId}>{v.bankName??(v.bankAccountId?"#"+v.bankAccountId:"—")}</SourceLink>],
    ["الشيك المرتبط",<SourceLink path="/cheques" idKey="chequeId" id={v.chequeId}>{v.chequeNumber??"—"}</SourceLink>],["حالة الشيك",(receipt?receiptChequeLabels:paymentChequeLabels)[v.chequeStatus]??"—"],["ملاحظات",v.notes]
  ]:[]}>
    <Button variant="outline" disabled={busy} onClick={onPrint}>طباعة</Button>
    <PermissionButton disabled={busy} onClick={onEdit}>تعديل السند</PermissionButton>
    <PermissionButton variant="destructive" disabled={busy||locked} onClick={onDelete}>إلغاء السند</PermissionButton>
    {locked&&<p className="text-xs text-muted-foreground">الشيك غير معلق؛ لا يمكن إلغاء السند وتخضع التعديلات لقيود التسوية الحالية.</p>}
  </FinancialProfile>;
}
const sources:Record<string,[string,string]>={receipt_voucher:["/receipt-vouchers","voucherId"],payment_voucher:["/payment-vouchers","voucherId"],receipt:["/receipt-vouchers","voucherId"],payment:["/payment-vouchers","voucherId"],cheque:["/cheques","chequeId"],transfer:["/transfers","transferId"]};
export function MovementSource({type,id,children}:{type:string;id?:number|null;children:ReactNode}){
  const source=sources[type];return source?<SourceLink path={source[0]} idKey={source[1]} id={id}>{children}</SourceLink>:<>{children}</>;
}
