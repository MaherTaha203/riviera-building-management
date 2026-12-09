import {useState} from "react";
import {Input} from "@/components/ui/input";
import {Button} from "@/components/ui/button";
import {Plus,Trash2} from "lucide-react";

export type AgreedMethod="cash"|"cheque"|"bank_transfer"|"other";
export type PaymentDetails={note?:string;parts?:Array<{method:AgreedMethod;amount:string;note?:string}>};
export const methodOptions=[{value:"cash",label:"نقدي"},{value:"cheque",label:"شيك"},{value:"bank_transfer",label:"حوالة بنكية"},{value:"other",label:"أخرى"}] as const;
export const detailChoice=(method?:AgreedMethod|null,details?:PaymentDetails|null)=>details?.parts?"mixed":method??"";
export function changeDetailChoice(value:string,details?:PaymentDetails|null){
  const note=details?.note;
  return {method:value==="mixed"?null:(value||null) as AgreedMethod|null,details:value==="mixed"?{...(note?{note}:{}),parts:details?.parts??[{method:"cash" as const,amount:""},{method:"cheque" as const,amount:""}]}:note?{note}:null};
}
export function cleanPaymentDetails(details?:PaymentDetails|null):PaymentDetails|null{
  if(!details)return null;
  const note=details.note?.trim();
  const parts=details.parts?.map(p=>({method:p.method,amount:p.amount,...(p.note?.trim()?{note:p.note.trim()}: {})}));
  return note||parts?{...(note?{note}:{}),...(parts?{parts}:{})}:null;
}
const cents=(v:string)=>/^\d+(?:\.\d{1,2})?$/.test(v)&&Number.isSafeInteger(Math.round(Number(v)*100))?Math.round(Number(v)*100):null;
export function validPaymentDetails(details:PaymentDetails|null|undefined,amount:string){
  if(!details)return true;
  if((details.note?.length??0)>500)return false;
  if(!details.parts)return true;
  return details.parts.length>=2&&details.parts.length<=20&&details.parts.every(p=>(cents(p.amount)??0)>0&&(p.note?.length??0)<=500)&&details.parts.reduce((n,p)=>n+(cents(p.amount)??0),0)===cents(amount);
}
export function paymentDetailsLabel(method?:AgreedMethod|null,details?:PaymentDetails|null){
  const label=(m?:AgreedMethod|null)=>methodOptions.find(x=>x.value===m)?.label??"غير محددة";
  return [details?.parts?details.parts.map(p=>label(p.method)+" "+p.amount+(p.note?" ("+p.note+")":"")).join(" / "):label(method),details?.note].filter(Boolean).join(" — ");
}
export function PaymentDetailsFields({index,method,details,amount,currency,onChange,disabled=false}:{index:number;method?:AgreedMethod|null;details?:PaymentDetails|null;amount:string;currency:string;onChange:(v:PaymentDetails|null)=>void;disabled?:boolean}){
  const parts=details?.parts, note=details?.note??"";
  const [noteOpen,setNoteOpen]=useState(false);
  if(disabled&&!note&&!parts)return null;
  if(!disabled&&!note&&!parts&&method!=="cheque"&&!noteOpen)return <Button type="button" variant="ghost" size="sm" className="h-7 text-xs text-muted-foreground" onClick={()=>setNoteOpen(true)}><Plus size={12}/>إضافة ملاحظة اختيارية</Button>;
  const editPart=(i:number,patch:Partial<NonNullable<PaymentDetails["parts"]>[number]>)=>onChange({...details,parts:parts!.map((p,j)=>i===j?{...p,...patch}:p)});
  return <div className="space-y-2 rounded-md bg-muted/30 p-2" data-testid="payment-details">
    {parts&&<>
      <div className="flex items-center justify-between gap-2"><span className="text-xs font-medium">تقسيم الدفعة بين وسائل الدفع</span>{!disabled&&<Button type="button" size="sm" variant="outline" disabled={parts.length>=20} onClick={()=>onChange({...details,parts:[...parts,{method:"cash",amount:""}]})}><Plus size={12}/>إضافة وسيلة</Button>}</div>
      {parts.map((p,i)=><div key={i} className="space-y-1 border-b pb-2 last:border-0">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_32px] gap-1.5 items-center">
          <select aria-label={"وسيلة "+(i+1)+" للدفعة "+index} className="h-8 min-w-0 rounded-md border bg-background text-xs" disabled={disabled} value={p.method} onChange={e=>editPart(i,{method:e.target.value as AgreedMethod})}>{methodOptions.map(m=><option key={m.value} value={m.value}>{m.label}</option>)}</select>
          <Input aria-label={"مبلغ الوسيلة "+(i+1)+" للدفعة "+index} className="h-8" dir="ltr" inputMode="decimal" disabled={disabled} value={p.amount} placeholder={currency} onChange={e=>editPart(i,{amount:e.target.value})}/>
          {!disabled&&<Button type="button" variant="ghost" size="icon" className="h-8 w-8" disabled={parts.length<=2} aria-label={"حذف وسيلة "+(i+1)+" للدفعة "+index} onClick={()=>onChange({...details,parts:parts.filter((_,j)=>i!==j)})}><Trash2 size={14}/></Button>}
        </div>
        <Input aria-label={"ملاحظة الوسيلة "+(i+1)+" للدفعة "+index} className="h-8 text-xs" maxLength={500} disabled={disabled} value={p.note??""} placeholder={p.method==="cheque"?"بيانات الشيك أو ملاحظة (اختياري)":"ملاحظة (اختياري)"} onChange={e=>editPart(i,{note:e.target.value})}/>
      </div>)}
      <div className={validPaymentDetails(details,amount)?"text-xs text-primary":"text-xs text-destructive"}>المتبقي للتوزيع: {(((cents(amount)??0)-parts.reduce((n,p)=>n+(cents(p.amount)??0),0))/100).toFixed(2)} {currency}</div>
    </>}
    <label className="block text-xs">ملاحظة الدفعة (اختياري)<Input aria-label={"ملاحظة الدفعة "+index} className="h-8 text-xs" maxLength={500} value={note} disabled={disabled} placeholder={method==="cheque"?"رقم الشيك أو أي تفاصيل، ويمكن تركها فارغة":"ملاحظة اختيارية"} onChange={e=>onChange({...details,note:e.target.value})}/></label>
    {(method==="cheque"||parts?.some(p=>p.method==="cheque"))&&<p className="text-xs text-muted-foreground">بيانات اتفاق فقط؛ لا تسجل شيكاً أو سند قبض.</p>}
  </div>;
}
