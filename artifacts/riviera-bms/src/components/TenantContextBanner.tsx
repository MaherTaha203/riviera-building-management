import { useGetTenant } from "@workspace/api-client-react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { tenantPath } from "@/lib/tenant-context";

export function TenantContextBanner({tenantId,path}:{tenantId:number;path:string}){
  const tenant=useGetTenant(tenantId);
  const [,navigate]=useLocation();
  return <div className="rounded-md border bg-muted/40 p-2 flex flex-wrap items-center justify-between gap-2 text-sm" data-testid="tenant-context-banner">
    <strong>عرض خاص بالمستأجر: {tenant.data?.name??("#"+tenantId)}</strong>
    <div className="flex flex-wrap gap-1"><Button size="sm" variant="outline" onClick={()=>navigate(tenantPath("/tenants",tenantId))}>ملف المستأجر</Button><Button size="sm" variant="ghost" onClick={()=>navigate(path)}>عرض الكل</Button></div>
  </div>;
}
