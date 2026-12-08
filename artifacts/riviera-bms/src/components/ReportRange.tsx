import { useRef, useState, type ReactNode } from "react";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";

export function ReportRange({prefix,from,to,onFrom,onTo,onApply,onReset,children,applyLabel="تطبيق"}:{prefix:string;from:string;to:string;onFrom:(v:string)=>void;onTo:(v:string)=>void;onApply:()=>void;onReset:()=>void;children?:ReactNode;applyLabel?:string}){
  const ref=useRef<HTMLDivElement>(null);
  const [error,setError]=useState(false),[version,setVersion]=useState(0);
  const invalid=!!(from&&to&&from>to);
  return <div ref={ref}>
    <div className="flex flex-wrap items-end gap-2 [&>div]:min-w-0" key={version}>
      {children}
      <div className="flex-1 basis-32 sm:flex-none sm:w-36"><Label htmlFor={prefix+"-from"}>من تاريخ</Label><SmartDateInput id={prefix+"-from"} value={from} onChange={onFrom} className="mt-1"/></div>
      <div className="flex-1 basis-32 sm:flex-none sm:w-36"><Label htmlFor={prefix+"-to"}>إلى تاريخ</Label><SmartDateInput id={prefix+"-to"} value={to} onChange={onTo} className="mt-1"/></div>
      <Button disabled={invalid} onClick={()=>{if(invalid||ref.current?.querySelector('[aria-invalid="true"]')){setError(true);return;}setError(false);onApply();}}>{applyLabel}</Button>
      <Button variant="outline" onClick={()=>{setError(false);setVersion(v=>v+1);onReset();}}>إعادة تعيين</Button>
    </div>
    {(error||invalid)&&<p role="alert" className="text-sm text-destructive mt-1">تحقق من صحة التواريخ وترتيب الفترة.</p>}
  </div>;
}

export function useReportPeriod(initial:{from?:string;to?:string}={}){
  const [from,onFrom]=useState(initial.from??""),[to,onTo]=useState(initial.to??"");
  const [params,setParams]=useState(initial);
  return {params,fields:{from,to,onFrom,onTo,onApply:()=>setParams({...(from?{from}:{}),...(to?{to}:{})}),onReset:()=>{onFrom("");onTo("");setParams({});}}};
}
