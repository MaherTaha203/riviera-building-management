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
