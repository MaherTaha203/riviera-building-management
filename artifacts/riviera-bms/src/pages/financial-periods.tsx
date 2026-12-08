import { CalendarClock as PageIcon } from "lucide-react";
import { FinancialConfirm } from "@/components/FinancialProfile";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { TableReportOutput } from "@/components/TableReportOutput";
import { useRef, useState } from "react";
import { useListFinancialPeriods, useCreateFinancialPeriod, closeFinancialPeriod, useReopenFinancialPeriod, useGetClosingPreview } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { Plus } from "lucide-react";
import { formatDate, formatAmount } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

/** Shows the closing entry (income/expense → retained earnings) for a period. */
function ClosingPreview({p}:{p:any}) {
  if (!p) return <p role="status">المعاينة غير جاهزة؛ لا يمكن الإقفال.</p>;
  if (!p.hasEntry) return <p className="text-xs text-muted-foreground">لا دخل أو مصروفات لإقفالها في هذه الفترة.</p>;
  return (
    <div className="rounded-md border p-3 text-sm space-y-1 max-h-52 overflow-y-auto">
      <div className="font-medium mb-1">قيد الإقفال (يُرحَّل تلقائياً):</div>
      {(p.lines as any[]).map((l) => (
        <div key={l.accountId} className="flex justify-between"><span className="text-muted-foreground">{l.name}</span><span className="ltr-nums">{formatAmount(Math.abs(Number(l.balanceILS)), "ILS")}</span></div>
      ))}
      <div className="flex justify-between border-t pt-1 mt-1 font-bold"><span>صافي الدخل → الأرباح المحتجزة</span><span className={`ltr-nums ${p.netIncomeILS >= 0 ? "text-emerald-600" : "text-rose-600"}`}>{formatAmount(Number(p.netIncomeILS), "ILS")}</span></div>
    </div>
  );
}

const emptyForm = { label: "", startDate: "", endDate: "" };

export default function FinancialPeriods() {
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setCloseId(null);setReopenId(null); } }, [canWrite]);
  const { data: periods = [], isLoading, isError, isFetching } = useListFinancialPeriods();
  const create = useCreateFinancialPeriod();
  const lock=useRef(false);
  const reopen = useReopenFinancialPeriod();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ ...emptyForm });
  const [closeId, setCloseId] = useState<number | null>(null);
  const preview=useGetClosingPreview(closeId??0,{query:{enabled:closeId!==null,staleTime:0,refetchOnMount:"always"} as any});
  const [reopenId,setReopenId]=useState<number|null>(null);
  const [running,setRunning]=useState(false);
  const busy=isLoading||isError||isFetching||running;
  const latest=periods.find(p=>p.status==="closed")?.endDate;
  const blocked=(p:any)=>busy||!!(latest&&p.endDate<latest);

  const handleCreate = async () => {
    if (!canWrite||busy||lock.current) return;
    if (!form.label.trim() || !form.startDate || !form.endDate) { toast({ title: "أكمل الحقول المطلوبة", variant: "destructive" }); return; }
    if (form.startDate > form.endDate) { toast({ title: "تاريخ البداية بعد النهاية", variant: "destructive" }); return; }
    lock.current=true;setRunning(true);
    try {
      await create.mutateAsync({ data: { label: form.label.trim(), startDate: form.startDate, endDate: form.endDate } as any });
      invalidateFinancial(qc);
      toast({ title: "تم إنشاء الفترة" });
      setOpen(false); setForm({ ...emptyForm });
    } catch (e: any) { toast({ title: "خطأ", description: e.message, variant: "destructive" }); }
    finally{lock.current=false;setRunning(false);}
  };

  const doClose=async()=>{
    if(!canWrite||busy||lock.current||closeId===null||preview.isFetching||preview.isError||!preview.data?.reviewToken)return;
    lock.current=true;setRunning(true);
    try{await closeFinancialPeriod(closeId,{body:JSON.stringify({reviewToken:preview.data.reviewToken})});await invalidateFinancial(qc);toast({title:"تم إقفال الفترة"});}
    catch(e:any){toast({title:"خطأ",description:e.message,variant:"destructive"});}
    finally{setCloseId(null);lock.current=false;setRunning(false);}
  };
  const doReopen=async()=>{
    if(!canWrite||busy||lock.current||reopenId===null)return;
    lock.current=true;setRunning(true);
    try{await reopen.mutateAsync({id:reopenId});await invalidateFinancial(qc);toast({title:"تمت إعادة فتح الفترة"});}
    catch(e:any){toast({title:"خطأ",description:e.message,variant:"destructive"});}
    finally{setReopenId(null);lock.current=false;setRunning(false);}
  };

  const rows = periods as any[];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold"><PageIcon size={24} aria-hidden="true" />الفترات المالية</h1>
          <p className="text-muted-foreground text-sm">الإقفال تراكمي حتى نهاية الفترة؛ إعادة الفتح من الأحدث إلى الأقدم</p>
        </div>
        {!isLoading && !isError && !isFetching && <TableReportOutput title="الفترات المالية" filename="financial-periods" context={"كل الفترات"} headers={["الفترة","من","إلى","الحالة"]} rows={rows.map(p=>[p.label,formatDate(p.startDate),formatDate(p.endDate),p.status==="closed"?"مقفلة":"مفتوحة"])} />}
        <PermissionButton disabled={busy} onClick={() => setOpen(true)}><Plus className="ms-1 h-4 w-4" /> فترة جديدة</PermissionButton>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>الفترة</TableHead>
                  <TableHead className="rv-center">من</TableHead>
                  <TableHead className="rv-center">إلى</TableHead>
                  <TableHead className="rv-center">الحالة</TableHead>
                  <TableHead className="text-end">إجراءات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground py-8">جارٍ التحميل…</TableCell></TableRow>
                ) : isError ? (<TableRow><TableCell colSpan={5}>تعذر تحميل الفترات</TableCell></TableRow>) : rows.length === 0 ? (
                  <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground py-8">لا فترات معرّفة — إنشاء فترة يربط الحركات القائمة ضمن تاريخها دون تغيير الأرصدة.</TableCell></TableRow>
                ) : rows.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="font-medium">{p.label}</TableCell>
                    <TableCell className="rv-center">{formatDate(p.startDate)}</TableCell>
                    <TableCell className="rv-center">{formatDate(p.endDate)}</TableCell>
                    <TableCell className="rv-center">
                      <Badge variant={p.status === "closed" ? "destructive" : "default"}>{p.status === "closed" ? "مقفلة" : "مفتوحة"}</Badge>
                    </TableCell>
                    <TableCell className="text-end">
                      {p.status === "closed" ? (
                        <PermissionButton variant="ghost" size="sm" disabled={blocked(p)} onClick={() => setReopenId(p.id)}>إعادة فتح</PermissionButton>
                      ) : (
                        <PermissionButton variant="ghost" size="sm" disabled={blocked(p)} onClick={() => setCloseId(p.id)}>إقفال</PermissionButton>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={canWrite && (open)} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[480px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>فترة مالية جديدة</DialogTitle></DialogHeader>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1">
            <div>
              <Label>الاسم</Label>
              <Input className="mt-1" placeholder="مثال: سبتمبر 2026" value={form.label} onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))} />
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <div><Label>من تاريخ</Label><SmartDateInput className="mt-1" value={form.startDate} onChange={(v) => setForm((f) => ({ ...f, startDate: v }))} /></div>
              <div><Label>إلى تاريخ</Label><SmartDateInput className="mt-1" value={form.endDate} onChange={(v) => setForm((f) => ({ ...f, endDate: v }))} /></div>
            </div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <Button variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
            <PermissionButton onClick={handleCreate} disabled={busy||create.isPending}>{create.isPending ? "جارٍ التنفيذ…" : "إنشاء"}</PermissionButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={canWrite && (closeId != null)} onOpenChange={(o) => !o && setCloseId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>إقفال الفترة</AlertDialogTitle>
            <AlertDialogDescription>الإقفال يشمل الدخل والمصروفات المتراكمة حتى نهاية الفترة، حتى التواريخ السابقة غير المغطاة. يجب فتح الفترات من الأحدث إلى الأقدم.</AlertDialogDescription>
          </AlertDialogHeader>
          {closeId != null && <ClosingPreview p={preview.isFetching||preview.isError?null:preview.data}/>}
          <AlertDialogFooter>
            <AlertDialogCancel>تراجع</AlertDialogCancel>
            <AlertDialogAction disabled={busy||preview.isFetching||preview.isError||!preview.data?.reviewToken} onClick={doClose}>إقفال</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <FinancialConfirm open={reopenId!==null} onClose={()=>setReopenId(null)} onConfirm={doReopen} title="إعادة فتح الفترة" description="سيتم عكس قيد الإقفال وفتح الترحيل وفق الحماية الزمنية." busy={busy} action="إعادة فتح" cancel="تراجع" danger={false}/>
    </div>
  );
}
