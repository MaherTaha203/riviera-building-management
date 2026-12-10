import { useOpenNewSignal } from "@/lib/shortcuts";
import { FileText as PageIcon } from "lucide-react";
import { useLocation } from "wouter";
import { ContractBalancePanel, readBalance, balanceMoney } from "@/components/ContractBalancePanel";
import { EntityProfile, ProfileFields, ProfileLink } from "@/components/EntityProfile";
import { TenantContextBanner } from "@/components/TenantContextBanner";
import { useTenantContext, useTenantScopeGuard, useEntityContext, entityPath, tenantPath } from "@/lib/tenant-context";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { cleanPaymentDetails } from "@/components/PaymentDetails";
import { InitialPaymentSchedule, emptyInitialSchedule, validInitialSchedule } from "@/components/InitialPaymentSchedule";
import { customFetch } from "@workspace/api-client-react";
import { PaymentPlanDialog, InlinePaymentPlan } from "@/components/PaymentPlanDialog";
import { openStoredDocument } from "@/lib/safe-document";
import { useState, useRef } from "react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { useListContracts, useUpdateContract, useDeleteContract, useListTenants, useListUnits, useGetExchangeRates, useListDocuments, useCreateDocument, useDeleteDocument, useGetContractChargeSchedule } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { useFormErrors } from "@/lib/useFormErrors";
import { FieldError } from "@/components/ui/field-error";
import { Plus, Trash2, FileText, Paperclip, Eye, Download } from "lucide-react";
import { usePrint, PrintButton, fmtMoney, fmtDate } from "@/lib/print";
import { ContractDoc, ReportTable } from "@/lib/print/documents";
import { contractDisplay, paymentLabel } from "@/lib/contract-display";
import { formatAmount, formatDate } from "@/lib/format";
import { invalidateFinancial, invalidateApiPaths } from "@/lib/invalidate";
import { useQueryClient } from "@tanstack/react-query";

const statusLabels: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  active: { label: "نشط", variant: "default" },
  expired: { label: "منتهي", variant: "secondary" },
  terminated: { label: "ملغى", variant: "destructive" },
};

const empty = { tenantId: "", unitId: "", startDate: "", endDate: "", rentAmount: "", currency: "ILS", exchangeRate: "1", paymentFrequency: "monthly", rentBasis: "per_period", notes: "", depositAmount: "", paymentCount: "", paymentMethod: "", additionalTerms: "" };

const payMethodLabels: Record<string, string> = { cash: "نقداً", cheque: "شيك", bank_transfer: "تحويل بنكي" };

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("فشل قراءة الملف"));
    reader.readAsDataURL(file);
  });
}

const listLabels=["رقم العقد","المستأجر","الوحدة","تاريخ البداية","تاريخ الانتهاء","دورية الدفع","الدفعة (₪)","عدد الدفعات","المعادل السنوي (₪)","إجمالي العقد (₪)","الصافي بعد التعديلات (₪)","المتبقي لنهاية العقد (₪)","المتبقي لنهاية العام (₪)"];
function listValues(c:any,printed=false){
  const d=contractDisplay(c),date=printed?fmtDate:formatDate,format=printed?fmtMoney:formatAmount;
  const money=(n:number|null)=>n==null?"—":format(n,"ILS");
  return [c.contractNumber,c.tenantName,c.unitNumber,date(c.startDate),date(c.endDate),d.frequency,paymentLabel(c,n=>money(n)),d.count??"—",money(d.annual),money(d.total),money(readBalance(c)?.netILS??null),money(readBalance(c)?.remainingContractILS??null),money(readBalance(c)?.remainingYearILS??null)];
}

export default function Contracts() {
  const contextId=useTenantContext();
  const contractId=useEntityContext("contractId"),unitScope=useEntityContext("unitId");
  const [,navigate]=useLocation();
  const listPath=unitScope===null?(contextId===null?"/contracts":tenantPath("/contracts",contextId)):entityPath(contextId===null?"/contracts":tenantPath("/contracts",contextId),"unitId",unitScope);
  const closeProfile=()=>navigate(listPath);
  const showProfile=(id:number)=>navigate(entityPath(listPath,"contractId",id));
  const validScope=useTenantScopeGuard(contextId);
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);setPlanContract(null);setAttachContract(null);},[contextId,unitScope,contractId]);
  const { canWrite } = usePermissions();
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: contracts = [], isLoading, isError, isFetching } = useListContracts();
  const scopedContracts=(contracts as any[]).filter(c=>(contextId===null||c.tenantId===contextId)&&(unitScope===null||c.unitId===unitScope));
  const selected=scopedContracts.find(c=>c.id===contractId);
  const ready=!!selected&&!isError&&!isFetching;
  const display=selected?listValues(selected):null;
  const { data: tenants = [] } = useListTenants();
  const { data: units = [] } = useListUnits();
  const { data: rates } = useGetExchangeRates();
  const update = useUpdateContract();
  const del = useDeleteContract();
  const { toast } = useToast();
  const { errors, validate, clear, reset } = useFormErrors();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [planContract, setPlanContract] = useState<{id:number;contractNumber:string} | null>(null);
  const [protectedTerms,setProtectedTerms]=useState(false);
  const [editSection,setEditSection]=useState<"terms"|"schedule">("terms");
  const baseline=useRef("");
  const [editing, setEditing] = useState<number | null>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...empty });
  const [initialPlan,setInitialPlan]=useState(emptyInitialSchedule);
  const [reviewNew,setReviewNew]=useState(false);
  const [creatingPlan,setCreatingPlan]=useState(false);
  const createLock=useRef(false);
  const [createUncertain,setCreateUncertain]=useState(false);

  // Contract attachments — reuse the Documents module (entityType="contract").
  const [attachContract, setAttachContract] = useState<any | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const createDoc = useCreateDocument();
  const delDoc = useDeleteDocument();
  const { data: attachmentData, isLoading: attachLoading, isError: attachError } = useListDocuments(
    attachContract ? { entityType: "contract", entityId: attachContract.id } : undefined,
    { query: { enabled: !!attachContract } } as any,
  );
  // All contract attachments, grouped by contract id, so the printed contract
  // can list its attached files (reuses the existing Documents module).
  const { data: allContractDocs, isLoading: docsLoading, isFetching: docsFetching, isError: docsError, refetch: retryDocs } = useListDocuments({ entityType: "contract" });
  // A failed or malformed document response is not an empty attachment list.
  // Keep the contract page usable, but never print an incomplete contract.
  const validDocumentList = (value: unknown): value is Array<{ id: number; entityId?: number | null }> =>
    Array.isArray(value) && value.every(d => d !== null && typeof d === "object" && Number.isSafeInteger(d.id));
  const documentsFailed = docsError || (allContractDocs !== undefined && !validDocumentList(allContractDocs));
  const attachmentsFailed = attachError || (attachmentData !== undefined && !validDocumentList(attachmentData));
  const attachments = validDocumentList(attachmentData) ? attachmentData : [];
  const documentOutputBlocked = docsLoading || docsFetching || documentsFailed || allContractDocs === undefined;
  const attachmentsByContract = (validDocumentList(allContractDocs) ? allContractDocs : []).reduce((acc: Record<number, any[]>, d: any) => {
    if (d.entityId != null) (acc[d.entityId] ??= []).push(d);
    return acc;
  }, {} as Record<number, any[]>);

  const handleAttachUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!canWrite) return;
    const file = e.target.files?.[0];
    if (!file || !attachContract) return;
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    if (!["pdf", "jpg", "jpeg", "png"].includes(ext)) {
      toast({ title: "نوع ملف غير مدعوم", description: "يُسمح فقط بـ PDF أو JPG أو PNG", variant: "destructive" });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      await createDoc.mutateAsync({
        data: {
          name: file.name,
          entityType: "contract",
          entityId: attachContract.id,
          fileType: ext === "jpeg" ? "jpg" : ext,
          fileUrl: dataUrl,
        } as any,
      });
      await invalidateApiPaths(qc, ["/api/documents", "/api/audit-log"]);
      toast({ title: "تم رفع المرفق" });
    } catch (err: any) {
      toast({ title: "خطأ", description: err.message, variant: "destructive" });
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleAttachDelete = async (id: number) => {
    if (!canWrite) return;
    try {
      await delDoc.mutateAsync({ id });
      await invalidateApiPaths(qc, ["/api/documents", "/api/audit-log"]);
      toast({ title: "تم حذف المرفق" });
    } catch (err: any) {
      toast({ title: "خطأ", description: err.message, variant: "destructive" });
    }
  };

  const viewAttachment = (doc: any) => {
    if (!doc.fileUrl) return;
    if (!openStoredDocument(doc.fileUrl, doc.name)) toast({ title: "نوع الملف غير مدعوم أو غير آمن", variant: "destructive" });
  };

  const downloadAttachment = (doc: any) => {
    if (!doc.fileUrl) return;
    if (!openStoredDocument(doc.fileUrl, doc.name, true)) toast({ title: "نوع الملف غير مدعوم أو غير آمن", variant: "destructive" });
  };

  const rateForCurrency = (cur: string) =>
    cur === "USD" ? Number(rates?.usdToILS ?? 3.7) :
    cur === "JOD" ? Number(rates?.jodToILS ?? 5.22) : 1;

  const onCurrencyChange = (c: string) => {
    const r = rateForCurrency(c);
    setForm(f => ({ ...f, currency: c, exchangeRate: String(r) }));
  };

  const amountILS = Number(form.rentAmount) * Number(form.exchangeRate);

  // What the server WILL charge for this draft, asked of the server itself.
  // The division rule for an annual amount lives in one place only (the
  // receivables lib); re-deriving it here would create a second definition of
  // the same money, and a form that quietly disagrees with generation is how
  // the 48,000-a-month contract came about in the first place.
  const canPreview = !!form.startDate && !!form.endDate && Number(form.rentAmount) > 0;
  const { data: schedule } = useGetContractChargeSchedule(
    {
      startDate: form.startDate,
      endDate: form.endDate,
      rentAmountILS: amountILS,
      paymentFrequency: form.paymentFrequency as never,
      paymentCount: form.paymentCount !== "" ? Number(form.paymentCount) : null,
      rentBasis: form.rentBasis as never,
    },
    { query: { enabled: open && canPreview } } as any,
  );
  const perPeriodILS = schedule?.periods?.[0]?.amountILS ?? null;
  const lastPeriodILS = schedule?.periods?.length ? schedule.periods[schedule.periods.length - 1].amountILS : null;

  const openNew = () => { setProtectedTerms(false);setEditSection("terms");setEditing(null);setInitialPlan(emptyInitialSchedule());setReviewNew(false);setCreateUncertain(false); setForm({ ...empty,rentBasis:"annual", tenantId:contextId===null?"":String(contextId),unitId:unitScope===null?"":String(unitScope) }); reset(); setOpen(true); };
  useOpenNewSignal("/contracts",openNew);
  const openEdit = (c: any) => {
    setEditing(c.id);setProtectedTerms(!!c.manualPaymentSchedule||!!c.hasFinancialHistory);setEditSection("terms");setCreateUncertain(false);setReviewNew(false);
    const original={
      tenantId: String(c.tenantId), unitId: String(c.unitId),
      startDate: c.startDate, endDate: c.endDate,
      rentAmount: String(c.rentAmount), currency: c.currency,
      exchangeRate: String(c.exchangeRate), paymentFrequency: c.paymentFrequency,
      rentBasis: (c as any).rentBasis ?? "per_period",
      notes: c.notes ?? "",
      depositAmount: c.depositAmount != null ? String(c.depositAmount) : "",
      paymentCount: c.paymentCount != null ? String(c.paymentCount) : "",
      paymentMethod: c.paymentMethod ?? "",
      additionalTerms: c.additionalTerms ?? "",
    };baseline.current=JSON.stringify(original);setForm(original);
    reset();
    setOpen(true);
  };

  const handleSave = async () => {
    if (!canWrite) return;
    if(!validScope(form.tenantId))return;
    if(unitScope!==null&&form.unitId!==String(unitScope)){toast({title:"تغير سياق الوحدة؛ أعد فتح النموذج",variant:"destructive"});return;}
    if (!validate({
      tenantId: !form.tenantId ? "اختر المستأجر" : "",
      unitId: !form.unitId ? "اختر الوحدة" : "",
      startDate: !form.startDate ? "تاريخ البداية مطلوب" : "",
      endDate: !form.endDate ? "تاريخ الانتهاء مطلوب" : "",
      rentAmount: !(Number(form.rentAmount) > 0) ? "أدخل مبلغاً أكبر من صفر" : "",
    })) {
      toast({ title: "يرجى إكمال الحقول المطلوبة", variant: "destructive" });
      return;
    }
    if(!editing&&!validInitialSchedule(initialPlan,form.rentAmount,form.startDate,form.endDate)){toast({title:"أكمل جدول الدفعات بحيث يطابق قيمة العقد",variant:"destructive"});return;}
    if(!editing&&!reviewNew){setReviewNew(true);return;}
    if(createLock.current||(!editing&&createUncertain))return;
    const payload = {
      ...form,
      tenantId: Number(form.tenantId),
      unitId: Number(form.unitId),
      rentAmount: Number(form.rentAmount),
      exchangeRate: Number(form.exchangeRate),
      rentAmountILS: amountILS,
      depositAmount: form.depositAmount !== "" ? Number(form.depositAmount) : null,
      paymentCount: form.paymentCount !== "" ? Number(form.paymentCount) : null,
      paymentMethod: form.paymentMethod || null,
      additionalTerms: form.additionalTerms || null,
    };
    try {
      if (editing) {
        const old=JSON.parse(baseline.current) as Record<string,string>;
        const changed=Object.fromEntries(Object.entries(payload).filter(([k])=>k!=="tenantId"&&k!=="unitId"&&k!=="rentAmountILS"&&String(form[k as keyof typeof form]??"")!==String(old[k]??"")));
        if(Object.keys(changed).length)await update.mutateAsync({ id: editing, data: changed as any });
        toast({ title: "تم التحديث" });
      } else {
        createLock.current=true;setCreatingPlan(true);
        await customFetch("/api/contracts/with-payment-plan",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...payload,rentBasis:"annual",paymentFrequency:"monthly",paymentCount:null,paymentMethod:null,initialPaymentRows:initialPlan.rows.map(r=>({dueDate:r.dueDate,amount:r.amount,paymentMethod:r.method||null,...(cleanPaymentDetails(r.paymentDetails)?{paymentDetails:cleanPaymentDetails(r.paymentDetails)}:{})}))})});
        toast({ title: "تم حفظ العقد وجدول الدفعات معاً" });
      }
      invalidateFinancial(qc);
      setOpen(false);
    } catch (e: any) {
      if(!editing&&!([400,401,403,404,409,422,429].includes(Number(e?.status))))setCreateUncertain(true);
      setReviewNew(false);toast({ title: "خطأ", description: e.message, variant: "destructive" });
    }finally{createLock.current=false;setCreatingPlan(false);}
  };

  const handleDelete = async () => {
    if (!canWrite) return;
    if (!deleteId) return;
    try {
      await del.mutateAsync({ id: deleteId });
      invalidateFinancial(qc);
      toast({ title: "تم الحذف" });
      if(deleteId===contractId)closeProfile();
    } catch (e: any) {
      toast({ title: "خطأ", description: e.message, variant: "destructive" });
    } finally {
      setDeleteId(null);
    }
  };

  const print = usePrint();
  // Bulk print (V1.1 §7): every contract as a full lease document, one per page.
  const printAllContracts = () => print(
    <div>
      {scopedContracts.map((c: any) => (
        <div key={c.id} className="print-break">
          <ContractDoc c={c} attachments={attachmentsByContract[c.id] ?? []} />
        </div>
      ))}
    </div>,
    { title: "جميع عقود الإيجار" },
  );

  const printList=()=>print(<ReportTable columns={listLabels.map((label,i)=>({label:i===3?"البداية":i===4?"الانتهاء":label,className:[0,2,3,4].includes(i)?"ltr-nums":undefined,render:(row:any[])=>row[i]}))} rows={scopedContracts.map(c=>listValues(c,true))}/>,{title:"قائمة العقود"});

  if (isLoading) return <div className="p-8 text-center text-muted-foreground animate-pulse">جاري التحميل...</div>;

  return (
    <div className="space-y-6">
      {contextId!==null&&<TenantContextBanner tenantId={contextId} path="/contracts"/>}
      {unitScope!==null&&<div className="rounded border p-2 flex justify-between text-sm"><ProfileLink onClick={()=>navigate(entityPath("/units","unitId",unitScope))}>عقود الوحدة {units.find(u=>u.id===unitScope)?.unitNumber??unitScope}</ProfileLink><Button size="sm" variant="ghost" onClick={()=>navigate("/contracts")}>عرض الكل</Button></div>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div><h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />العقود</h1><p className="text-muted-foreground mt-1 text-[12.5px]">إدارة عقود الإيجار</p></div>
        <div className="flex items-center gap-2">
          <PrintExportButton disabled={isLoading || isFetching || isError || documentOutputBlocked}
            prints={[
              { label: "طباعة القائمة", onClick: printList },
              { label: "طباعة كل العقود", onClick: printAllContracts },
            ]}
            exportSpec={{ filename: "contracts", headers: ["رقم العقد","المستأجر","الوحدة","البداية","الانتهاء","دورية الدفع","الدفعة (شيكل)","الدفعة الأخيرة (شيكل)","عدد الدفعات","المعادل السنوي (شيكل)","إجمالي العقد (شيكل)","الصافي بعد التعديلات (شيكل)","المتبقي لنهاية العقد (شيكل)","المتبقي لنهاية العام (شيكل)","الحالة"],
              getRows: () => scopedContracts.map((c: any) => {const d=contractDisplay(c);return [c.contractNumber,c.tenantName,c.unitNumber,c.startDate,c.endDate,d.frequency,d.first??"",d.last??"",d.count??"",d.annual??"",d.total??"",readBalance(c)?.netILS??"",readBalance(c)?.remainingContractILS??"",readBalance(c)?.remainingYearILS??"",c.status];}) }}
          />
          <PermissionButton onClick={openNew} className="flex items-center gap-2"><Plus size={16} />إضافة عقد</PermissionButton>
        </div>
      </div>

      {documentsFailed && <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 p-3 text-sm"><span className="text-destructive">تعذر تحميل مرفقات العقود</span><Button variant="outline" size="sm" onClick={()=>retryDocs()}>إعادة المحاولة</Button></div>}
      <Card>
        <CardContent className="p-0">
          {scopedContracts.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 gap-4">
              <div className="p-4 bg-muted rounded-full"><FileText size={32} className="text-muted-foreground" /></div>
              <div className="text-center">
                <p className="font-medium">لا توجد عقود حالياً</p>
                <p className="text-sm text-muted-foreground mt-1">ابدأ بإضافة عقود الإيجار</p>
              </div>
              <PermissionButton onClick={openNew} className="flex items-center gap-2">
                <Plus size={16} />إضافة عقد
              </PermissionButton>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  {listLabels.slice(0,10).map((label,i)=><TableHead key={label} className={[6,8,9].includes(i)?"rv-money":[0,2,3,4,7].includes(i)?"rv-center":undefined}>{label}</TableHead>)}
                  <TableHead className="rv-money">المتبقي لنهاية العقد</TableHead><TableHead className="rv-center">الحالة</TableHead><TableHead className="rv-center">التفاصيل</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {scopedContracts.map((c: any) => {
                  const st = statusLabels[c.status] ?? { label: c.status, variant: "outline" as const };
                  return (
                    <TableRow key={c.id}>
                      <TableCell className="font-mono text-sm ltr-nums"><ProfileLink onClick={()=>showProfile(c.id)}>{c.contractNumber}</ProfileLink></TableCell>
                      {listValues(c).slice(1,10).map((value,i)=><TableCell key={i} className={[5,7,8].includes(i)?"rv-money":[1,2,3,6].includes(i)?"rv-center":undefined}>{[5,7,8].includes(i)?<span className="ltr-nums">{value}</span>:value}{i===8&&readBalance(c)?.netILS!=null&&<div className="text-xs text-muted-foreground">الصافي: <span className="ltr-nums">{balanceMoney(readBalance(c)?.netILS)}</span></div>}</TableCell>)}
                      <TableCell className="rv-money">{balanceMoney(readBalance(c)?.remainingContractILS)}</TableCell><TableCell className="rv-center"><Badge variant={st.variant}>{st.label}</Badge></TableCell><TableCell className="rv-center"><Button size="sm" variant="outline" disabled={isFetching||isError} onClick={()=>showProfile(c.id)}>عرض العقد</Button></TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {contractId!==null&&!open&&<EntityProfile title={"ملف العقد — "+(selected?.contractNumber??"#"+contractId)} description={!canWrite?"للاطلاع فقط":"بيانات العقد وإجراءاته"} testId="contract-center" onClose={()=>{if(!open&&!deleteId&&!attachContract&&!planContract)closeProfile();}}>
        {selected&&display?<>
        <ContractBalancePanel contracts={[selected]}/>
        <div className="rounded-md border p-3 space-y-2" data-testid="contract-action-panel">
          <div className="flex flex-wrap gap-2">
            <Button disabled={!ready} onClick={()=>setPlanContract({id:selected.id,contractNumber:selected.contractNumber})}>اتفاق الدفعات</Button>
            <PermissionButton variant="outline" disabled={!ready} onClick={()=>openEdit(selected)}>تعديل بيانات العقد</PermissionButton>
          </div>
          <p className="text-xs text-muted-foreground">اتفاق الدفعات لتحديد المبالغ والتواريخ؛ تعديل البيانات للمعلومات الإدارية فقط عند وجود قيود مالية.</p>
          <details className="border-t pt-2">
            <summary className="cursor-pointer text-sm font-medium">إجراءات أخرى</summary>
            <div className="flex flex-wrap gap-2 pt-2">
              <Button variant="outline" disabled={!ready||documentOutputBlocked} onClick={()=>print(<ContractDoc c={selected} attachments={attachmentsByContract[selected.id]??[]}/>,{title:"عقد إيجار "+selected.contractNumber,refNumber:selected.contractNumber})}>طباعة</Button>
              <Button variant="outline" disabled={!ready} onClick={()=>setAttachContract(selected)}>المرفقات</Button>
              <PermissionButton variant="destructive" disabled={!ready} onClick={()=>setDeleteId(selected.id)}>حذف العقد</PermissionButton>
            </div>
          </details>
        </div>
        <ProfileFields fields={[
          ["المستأجر",<ProfileLink onClick={()=>navigate(tenantPath("/tenants",selected.tenantId))}>{selected.tenantName}</ProfileLink>],
          ["الوحدة",<ProfileLink onClick={()=>navigate(entityPath("/units","unitId",selected.unitId))}>{selected.unitNumber}</ProfileLink>],
          ...listLabels.slice(3,10).map((label,i)=>[label,display[i+3]] as [string,React.ReactNode]),
          ["الحالة",statusLabels[selected.status]?.label??selected.status],
          [selected.manualPaymentSchedule?"الإيجار وفق أساس العقد الأصلي":selected.rentBasis==="annual"?"إيجار كامل مدة العقد":"إيجار فترة الدفع",formatAmount(selected.rentAmount,selected.currency)],
          ["مبلغ التأمين",selected.depositAmount==null?"—":formatAmount(selected.depositAmount,selected.currency)],
          ["طريقة الدفع",payMethodLabels[selected.paymentMethod]??selected.paymentMethod],
          ["ملاحظات",selected.notes],["شروط إضافية",selected.additionalTerms]
        ]}/>
</>:<p role="status">{isFetching?"جاري التحميل...":"العقد غير متاح في هذا السياق"}</p>}
      </EntityProfile>}
      <PaymentPlanDialog contract={planContract} onClose={() => setPlanContract(null)} />

      {/* Form Dialog */}
      <Dialog open={canWrite && (open)} onOpenChange={v=>{if(!createLock.current)setOpen(v);}}>
        <DialogContent className="sm:max-w-[850px] flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7"><DialogTitle>{editing ? "تعديل بيانات العقد" : "إضافة عقد جديد"}</DialogTitle></DialogHeader>
          {editing!==null&&<div className="flex flex-wrap gap-2 items-center"><Button variant={editSection==="terms"?"default":"outline"} size="sm" onClick={()=>setEditSection("terms")} disabled={editSection==="schedule"}>بيانات العقد</Button><Button variant={editSection==="schedule"?"default":"outline"} size="sm" disabled={JSON.stringify(form)!==baseline.current||update.isPending||editSection==="schedule"} onClick={()=>setEditSection("schedule")}>اتفاق الدفعات</Button>{editSection==="terms"&&JSON.stringify(form)!==baseline.current&&<span className="text-xs text-muted-foreground">احفظ تعديل البيانات قبل تعديل الاتفاق.</span>}</div>}
          {editing!==null&&editSection==="schedule"?<InlinePaymentPlan contractId={editing} onClose={()=>setOpen(false)}/>:<>
          <div className="min-h-0 overflow-y-auto grid gap-2.5 py-1 px-1" inert={reviewNew||creatingPlan||createUncertain}>
            <h3 className="text-xs font-semibold text-muted-foreground">بيانات العقد</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="tenantId">المستأجر *</Label>
                <SearchableSelect
                  id="tenantId"
                  className="mt-1"
                  invalid={!!errors.tenantId}
                  disabled={contextId!==null||editing!==null}
                  value={form.tenantId}
                  onChange={v => { setForm(f => ({ ...f, tenantId: v })); clear("tenantId"); }}
                  options={(tenants as any[]).map((t: any) => ({ value: String(t.id), label: t.name }))}
                  placeholder="اختر مستأجراً"
                  clearable={false}
                />
                <FieldError msg={errors.tenantId} />
              </div>
              <div>
                <Label htmlFor="unitId">الوحدة *</Label>
                <SearchableSelect
                  id="unitId"
                  className="mt-1"
                  invalid={!!errors.unitId}
                  disabled={unitScope!==null||editing!==null}
                  value={form.unitId}
                  onChange={v => { setForm(f => ({ ...f, unitId: v })); clear("unitId"); }}
                  options={(units as any[]).map((u: any) => ({ value: String(u.id), label: `وحدة ${u.unitNumber}${u.status === "occupied" ? " (مؤجرة حالياً)" : u.status === "maintenance" ? " (صيانة)" : ""}` }))}
                  placeholder="اختر وحدة"
                  clearable={false}
                />
                <FieldError msg={errors.unitId} />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div><Label htmlFor="startDate">تاريخ البداية *</Label><SmartDateInput id="startDate" disabled={protectedTerms} value={form.startDate} onChange={v => { setForm(f => ({ ...f, startDate: v })); clear("startDate"); }} className="mt-1" invalid={!!errors.startDate} /><FieldError msg={errors.startDate} /></div>
              <div><Label htmlFor="endDate">تاريخ الانتهاء *</Label><SmartDateInput id="endDate" disabled={protectedTerms} value={form.endDate} onChange={v => { setForm(f => ({ ...f, endDate: v })); clear("endDate"); }} className="mt-1" invalid={!!errors.endDate} /><FieldError msg={errors.endDate} /></div>
            </div>
            <h3 className="border-t pt-2 text-xs font-semibold text-muted-foreground">قيمة الإيجار وطريقة احتسابه</h3>{protectedTerms&&<p className="text-xs text-muted-foreground">القيمة والتواريخ الأصلية محمية. لتعديل الاتفاق أو القيمة أو المدة استخدم «اتفاق الدفعات» داخل هذا النموذج.</p>}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <Label htmlFor="currency">العملة *</Label>
                <Select disabled={protectedTerms} value={form.currency} onValueChange={onCurrencyChange}>
                  <SelectTrigger id="currency" className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ILS">₪ ILS</SelectItem>
                    <SelectItem value="USD">$ USD</SelectItem>
                    <SelectItem value="JOD">JD JOD</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div><Label htmlFor="rentAmount">{editing?"مبلغ الإيجار *":"إجمالي إيجار كامل مدة العقد *"}</Label><Input disabled={protectedTerms} id="rentAmount" type="number" value={form.rentAmount} onChange={e => { setForm(f => ({ ...f, rentAmount: e.target.value })); clear("rentAmount"); }} aria-invalid={!!errors.rentAmount} className={`mt-1 ltr-nums ${errors.rentAmount ? "border-destructive" : ""}`} /><FieldError msg={errors.rentAmount} /></div>
              <div><Label htmlFor="exchangeRate">سعر الصرف</Label><Input disabled={protectedTerms} id="exchangeRate" type="number" step="0.0001" value={form.exchangeRate} onChange={e => setForm(f => ({ ...f, exchangeRate: e.target.value }))} className="mt-1 ltr-nums" /></div>
            </div>
            {form.currency !== "ILS" && (
              <p className="text-sm text-muted-foreground ltr-nums">المبلغ بالشيقل: {formatAmount(amountILS, "ILS")}</p>
            )}
            {editing?<>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <Label htmlFor="paymentFrequency">دورية الدفع</Label>
                <Select disabled={protectedTerms} value={form.paymentFrequency} onValueChange={v => setForm(f => ({ ...f, paymentFrequency: v }))}>
                  <SelectTrigger id="paymentFrequency" className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="monthly">شهري</SelectItem>
                    <SelectItem value="quarterly">ربع سنوي</SelectItem>
                    <SelectItem value="annually">سنوي</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="rentBasis">المبلغ المُدخَل يمثّل</Label>
                <Select disabled={protectedTerms} value={form.rentBasis} onValueChange={v => setForm(f => ({ ...f, rentBasis: v }))}>
                  <SelectTrigger id="rentBasis" className="mt-1" data-testid="select-rent-basis"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="per_period">إيجار الفترة الواحدة</SelectItem>
                    <SelectItem value="annual">إيجار كامل مدة العقد (يُقسَّم)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {canPreview && !protectedTerms && (
              <div className="rounded-[6px] border bg-muted/40 px-3 py-2 text-sm" data-testid="text-schedule-preview" aria-live="polite">
                {schedule == null ? (
                  <span className="text-muted-foreground">معاينة الاستحقاقات غير متاحة حالياً؛ تحقق من البيانات.</span>
                ) : schedule.totalPeriods === 0 ? (
                  <span className="text-amber-700">لن يُولَّد أي استحقاق — راجع التواريخ وعدد الدفعات.</span>
                ) : (
                  <>
                    <div className="grid grid-cols-3 gap-2">
                      <div><p className="text-xs text-muted-foreground">عدد الفترات</p><span className="font-semibold ltr-nums">{schedule.totalPeriods}</span></div>
                      <div><p className="text-xs text-muted-foreground">قيمة الدفعة الأولى</p><span className="font-semibold ltr-nums">{formatAmount(perPeriodILS ?? 0, "ILS")}</span></div>
                      <div><p className="text-xs text-muted-foreground">إجمالي مدة العقد</p><span className="font-semibold ltr-nums">{formatAmount(schedule.totalILS, "ILS")}</span></div>
                    </div>
                    {lastPeriodILS != null && perPeriodILS != null && Math.abs(lastPeriodILS - perPeriodILS) >= 0.005 && (
                      <p className="mt-1 text-xs">الدفعة الأخيرة: <span className="ltr-nums">{formatAmount(lastPeriodILS, "ILS")}</span></p>
                    )}
                    <p className="mt-1 text-xs text-muted-foreground">معاينة من الخادم — لا تُنشئ استحقاقات تلقائياً.</p>
                  </>
                )}
              </div>
            )}
            </>:<InitialPaymentSchedule value={initialPlan} onChange={setInitialPlan} total={form.rentAmount} start={form.startDate} end={form.endDate} currency={form.currency}/>}
            <h3 className="border-t pt-2 text-xs font-semibold text-muted-foreground">شروط الدفع والملاحظات</h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div><Label htmlFor="depositAmount">مبلغ التأمين</Label><Input id="depositAmount" type="number" value={form.depositAmount} onChange={e => setForm(f => ({ ...f, depositAmount: e.target.value }))} className="mt-1 ltr-nums" /></div>
              {editing?<>
              <div><Label htmlFor="paymentCount">عدد الدفعات</Label><Input disabled={protectedTerms} id="paymentCount" type="number" value={form.paymentCount} onChange={e => setForm(f => ({ ...f, paymentCount: e.target.value }))} className="mt-1 ltr-nums" /></div>
              <div>
                <Label htmlFor="paymentMethod">طريقة الدفع</Label>
                <Select disabled={protectedTerms} value={form.paymentMethod || "none"} onValueChange={v => setForm(f => ({ ...f, paymentMethod: v === "none" ? "" : v }))}>
                  <SelectTrigger id="paymentMethod" className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">—</SelectItem>
                    <SelectItem value="cash">نقداً</SelectItem>
                    <SelectItem value="cheque">شيك</SelectItem>
                    <SelectItem value="bank_transfer">تحويل بنكي</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              </>:null}
            </div>
            <div><Label htmlFor="additionalTerms">شروط إضافية</Label><Input id="additionalTerms" value={form.additionalTerms} onChange={e => setForm(f => ({ ...f, additionalTerms: e.target.value }))} className="mt-1" /></div>
            <div><Label htmlFor="notes">ملاحظات</Label><Input id="notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="mt-1" /></div>
          </div>
          {!editing&&reviewNew&&<div className="border rounded-md p-3 text-sm" data-testid="initial-contract-review"><strong>مراجعة العقد قبل الحفظ</strong><p>إجمالي العقد: {formatAmount(Number(form.rentAmount),form.currency)} · {initialPlan.rows.length} دفعات · {form.startDate} — {form.endDate}</p><p className="text-xs text-muted-foreground">سيحفظ العقد وجدول الدفعات معاً دون تسجيل قبض أو توليد استحقاقات.</p></div>}
          {createUncertain&&<p role="alert" className="text-sm text-destructive">نتيجة الحفظ غير مؤكدة؛ أغلق النموذج وتحقق من قائمة العقود قبل المحاولة مجدداً.</p>}
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse gap-2">
            <PermissionButton onClick={handleSave} disabled={creatingPlan || update.isPending || (!editing&&(createUncertain||!validInitialSchedule(initialPlan,form.rentAmount,form.startDate,form.endDate)))}>{creatingPlan || update.isPending ? "جارٍ الحفظ…" : editing ? "حفظ التعديلات" : reviewNew?"تأكيد حفظ العقد":"مراجعة وحفظ العقد"}</PermissionButton>
            {reviewNew&&!creatingPlan&&<Button variant="outline" onClick={()=>setReviewNew(false)}>رجوع للتعديل</Button>}
            <Button variant="outline" disabled={creatingPlan} onClick={() => setOpen(false)}>إلغاء</Button>
          </DialogFooter></>}
        </DialogContent>
      </Dialog>

      {/* Delete Confirm */}
      <AlertDialog open={canWrite && (deleteId !== null)} onOpenChange={o => { if (!o) setDeleteId(null); }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>تأكيد الحذف</AlertDialogTitle>
            <AlertDialogDescription>سيُحذف العقد إن سمحت ارتباطاته بذلك، وتُحدّث حالة الوحدة. لا يمكن التراجع عن الحذف.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-row-reverse gap-2">
            <AlertDialogAction onClick={handleDelete} className="bg-destructive ">حذف</AlertDialogAction>
            <AlertDialogCancel>إلغاء</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Contract Attachments */}
      <Dialog open={attachContract !== null} onOpenChange={o => { if (!o) setAttachContract(null); }}>
        <DialogContent className="sm:max-w-lg flex flex-col overflow-hidden" dir="rtl">
          <DialogHeader className="shrink-0 border-b pb-3 pe-7">
            <DialogTitle className="flex items-center gap-2">
              <Paperclip size={18} />مرفقات العقد {attachContract?.contractNumber}
            </DialogTitle>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto space-y-2.5 py-1 px-1">
            {canWrite && <div>
              <Label htmlFor="contract-attachment">رفع مرفق (PDF أو JPG أو PNG)</Label>
              <Input
                id="contract-attachment" ref={fileInputRef}
                type="file"
                accept=".pdf,.jpg,.jpeg,.png"
                onChange={handleAttachUpload}
                disabled={createDoc.isPending}
                className="mt-1 text-sm"
              />
              {createDoc.isPending && <p className="text-xs text-muted-foreground mt-1">جاري الرفع...</p>}
            </div>}
            <div className="border rounded-md">
              {attachmentsFailed ? (
                <div role="alert" className="p-6 text-center text-sm text-destructive">تعذر تحميل المرفقات؛ أعد فتح النافذة للمحاولة مجدداً.</div>
              ) : attachLoading ? (
                <div className="p-6 text-center text-sm text-muted-foreground animate-pulse">جاري التحميل...</div>
              ) : (attachments as any[]).length === 0 ? (
                <div className="p-6 text-center text-sm text-muted-foreground">لا توجد مرفقات لهذا العقد</div>
              ) : (
                <ul className="divide-y">
                  {(attachments as any[]).map((d: any) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 p-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText size={14} className="text-muted-foreground shrink-0" />
                        <span className="truncate text-sm">{d.name}</span>
                        <Badge variant="outline" className="uppercase text-[10px]">{d.fileType}</Badge>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {d.fileUrl && <Button size="icon" variant="ghost" title="عرض" aria-label="عرض المرفق" onClick={() => viewAttachment(d)}><Eye size={14} /></Button>}
                        {d.fileUrl && <Button size="icon" variant="ghost" title="تنزيل" aria-label="تنزيل المرفق" onClick={() => downloadAttachment(d)}><Download size={14} /></Button>}
                        <PermissionButton size="icon" variant="ghost" className="text-destructive" title="حذف" aria-label="حذف المرفق" onClick={() => handleAttachDelete(d.id)}><Trash2 size={14} /></PermissionButton>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <DialogFooter className="shrink-0 border-t pt-3 flex-row-reverse">
            <Button variant="outline" aria-label="إغلاق مرفقات العقد" onClick={() => setAttachContract(null)}>إغلاق</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
