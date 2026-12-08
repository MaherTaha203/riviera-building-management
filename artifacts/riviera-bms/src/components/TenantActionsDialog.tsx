import { useRef, useState } from "react";
import { useCreateTenant, useUpdateTenant, useDeleteTenant } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";

const emptyForm = { name: "", type: "individual", phone: "", email: "", idNumber: "", address: "", notes: "" };
type TenantRecord = {id:number; name:string; type:string; phone:string; email?:string|null; idNumber?:string|null; address?:string|null; notes?:string|null};

export function TenantFormDialog({tenant,onClose}:{tenant:TenantRecord|null;onClose:()=>void}) {
  const editing=tenant?.id??null;
  const [form,setForm]=useState(()=>tenant?{name:tenant.name,type:tenant.type,phone:tenant.phone,email:tenant.email??"",idNumber:tenant.idNumber??"",address:tenant.address??"",notes:tenant.notes??""}:{...emptyForm});
  const {canWrite}=usePermissions(), {toast}=useToast(), qc=useQueryClient();
  const create=useCreateTenant(),update=useUpdateTenant(),lock=useRef(false);
  const handleSave=async()=>{
    if(!canWrite||lock.current)return;
    lock.current=true;
    try{
      if(editing)await update.mutateAsync({id:editing,data:form as any});
      else await create.mutateAsync({data:form as any});
      toast({title:editing?"تم التحديث":"تمت الإضافة"});
      onClose();
      void invalidateFinancial(qc);
    }catch(e:unknown){toast({title:"خطأ",description:e instanceof Error?e.message:"تعذر حفظ المستأجر",variant:"destructive"});}
    finally{lock.current=false;}
  };
  return <Dialog open={canWrite} onOpenChange={o=>{if(!o&&!lock.current)onClose();}}>
        <DialogContent className="sm:max-w-[560px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>{editing ? "تعديل مستأجر" : "إضافة مستأجر جديد"}</DialogTitle><DialogDescription>{editing?tenant?.name:"إدخال بيانات المستأجر"}</DialogDescription></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="sm:col-span-2"><Label htmlFor="qa-tenant-name">الاسم *</Label><Input id="qa-tenant-name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="mt-1" /></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label>النوع *</Label>
                <Select value={form.type} onValueChange={v => setForm(f => ({ ...f, type: v }))}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="individual">فرد</SelectItem><SelectItem value="company">شركة</SelectItem></SelectContent>
                </Select>
              </div>
              <div><Label htmlFor="qa-tenant-phone">رقم الهاتف *</Label><Input id="qa-tenant-phone" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} className="mt-1 ltr-nums" /></div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label htmlFor="qa-tenant-email">البريد الإلكتروني</Label><Input id="qa-tenant-email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} className="mt-1" /></div>
              <div><Label htmlFor="qa-tenant-id-number">رقم الهوية</Label><Input id="qa-tenant-id-number" value={form.idNumber} onChange={e => setForm(f => ({ ...f, idNumber: e.target.value }))} className="mt-1 ltr-nums" /></div>
            </div>
            <div><Label htmlFor="qa-tenant-address">العنوان</Label><Input id="qa-tenant-address" value={form.address} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} className="mt-1" /></div>
            <div><Label htmlFor="qa-tenant-notes">ملاحظات</Label><Input id="qa-tenant-notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton data-save-btn onClick={handleSave} disabled={create.isPending || update.isPending}>{create.isPending || update.isPending ? "جارٍ التنفيذ…" : editing ? "حفظ التعديلات" : "إضافة"}</PermissionButton>
            <Button variant="outline" onClick={onClose} disabled={create.isPending||update.isPending}>إلغاء</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>;
}

export function TenantDeleteDialog({tenant,onClose,onDeleted}:{tenant:TenantRecord;onClose:()=>void;onDeleted:()=>void}) {
  const {canWrite}=usePermissions(),{toast}=useToast(),qc=useQueryClient();
  const del=useDeleteTenant(),lock=useRef(false);
  const handleDelete=async()=>{
    if(!canWrite||lock.current)return;
    lock.current=true;
    try{await del.mutateAsync({id:tenant.id});toast({title:"تم الحذف"});onDeleted();void invalidateFinancial(qc);}
    catch(e:unknown){toast({title:"خطأ",description:e instanceof Error?e.message:"تعذر حذف المستأجر",variant:"destructive"});onClose();}
    finally{lock.current=false;}
  };
  return <AlertDialog open={canWrite} onOpenChange={o=>{if(!o&&!lock.current)onClose();}}><AlertDialogContent dir="rtl"><AlertDialogHeader><AlertDialogTitle>حذف المستأجر — {tenant.name}</AlertDialogTitle><AlertDialogDescription>سيُحذف سجل المستأجر فقط إذا لم تكن له عقود أو سندات قبض أو شيكات مرتبطة. لن تُحذف بيانات مالية مرتبطة تلقائياً.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogAction className="bg-destructive" disabled={del.isPending} onClick={handleDelete}>حذف</AlertDialogAction><AlertDialogCancel disabled={del.isPending}>تراجع</AlertDialogCancel></AlertDialogFooter></AlertDialogContent></AlertDialog>;
}
