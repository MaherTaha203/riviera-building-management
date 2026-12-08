import { useToast } from "@/hooks/use-toast";
import { useSearch } from "wouter";

export function tenantPath(path:string,id:number):string {
  return path+"?tenantId="+encodeURIComponent(String(id));
}
export function useTenantContext():number|null {
  const query=useSearch();
  const value=new URLSearchParams(query).get("tenantId");
  if(!value||!/^\d+$/.test(value))return null;
  const id=Number(value);
  return Number.isSafeInteger(id)&&id>0&&id<=2147483647?id:null;
}

export function useTenantScopeGuard(id:number|null){
  const {toast}=useToast();
  return (value:string)=> {
    if(id===null||value===String(id))return true;
    toast({title:"تغير سياق المستأجر؛ أعد فتح النموذج",variant:"destructive"});
    return false;
  };
}
