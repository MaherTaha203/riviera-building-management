import {TransferForm} from "@/components/TransferForm";
import { ArrowLeftRight as PageIcon } from "lucide-react";
import { ProfileLink } from "@/components/EntityProfile";
import { useFinancialProfile, FinancialProfile, SourceLink, ils, FinancialConfirm } from "@/components/FinancialProfile";
import { useEffect as usePermissionEffect } from "react";
import { PermissionButton, usePermissions } from "@/lib/permissions";
import { TableReportOutput } from "@/components/TableReportOutput";
import { useState } from "react";
import { useListTransfers, useCreateTransfer, useDeleteTransfer, useListLedgerAccounts } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { Label } from "@/components/ui/label";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { invalidateFinancial } from "@/lib/invalidate";
import { useToast } from "@/hooks/use-toast";
import { ArrowLeftRight, Plus, Trash2 } from "lucide-react";
import { formatAmount, formatDate } from "@/lib/format";
import { useQueryClient } from "@tanstack/react-query";

const emptyForm = { fromAccountId: "", toAccountId: "", amount: "", txnDate: new Date().toISOString().split("T")[0], reference: "" };

export default function Transfers() {
  const { canWrite } = usePermissions();
  const profile=useFinancialProfile("transferId");
  usePermissionEffect(()=>{setOpen(false);setDeleteId(null);},[profile.id]);
  usePermissionEffect(() => { if (!canWrite) { setOpen(false); setDeleteId(null); } }, [canWrite]);
  const { data: transfers = [], isLoading, isError, isFetching } = useListTransfers();
  const { data: accounts = [] } = useListLedgerAccounts();
  const create = useCreateTransfer();
  const del = useDeleteTransfer();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ ...emptyForm });
  const [deleteId, setDeleteId] = useState<number | null>(null);

  const handleDelete = async () => {
    if (!canWrite) return;
    if (deleteId == null) return;
    try {
      await del.mutateAsync({ id: deleteId });
      invalidateFinancial(qc);
      toast({ title: "تم حذف التحويل" });
      if(deleteId===profile.id)profile.close();
    } catch (e: any) { toast({ title: "تعذّر الحذف", description: e.message, variant: "destructive" }); }
    finally { setDeleteId(null); }
  };

  const rows = transfers as any[];
  const selected=rows.find(t=>t.id===profile.id);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold"><PageIcon size={24} aria-hidden="true" />التحويلات بين الحسابات</h1>
          <p className="text-muted-foreground text-sm">نقل الأموال بين الصندوق والحسابات البنكية</p>
        </div>
        {!isLoading && !isError && !isFetching && <TableReportOutput title="التحويلات بين الحسابات" filename="transfers" context={"كل التحويلات"} headers={["التاريخ","من","إلى","المبلغ (₪)","مرجع"]} rows={rows.map(t=>[formatDate(t.txnDate),t.fromAccountName??"#"+t.fromAccountId,t.toAccountName??"#"+t.toAccountId,Number(t.amountILS),t.reference??""])} />}
        <PermissionButton onClick={() => setOpen(true)}><Plus className="ms-1 h-4 w-4" /> تحويل جديد</PermissionButton>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="rv-center">التاريخ</TableHead>
                  <TableHead>من</TableHead>
                  <TableHead>إلى</TableHead>
                  <TableHead className="rv-money">المبلغ</TableHead>
                  <TableHead>مرجع</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground py-8">جارٍ التحميل…</TableCell></TableRow>
                ) : rows.length === 0 ? (
                  <TableRow><TableCell colSpan={5} className="text-center text-muted-foreground py-8">لا تحويلات بعد</TableCell></TableRow>
                ) : rows.map((t) => (
                  <TableRow key={t.id}>
                    <TableCell className="rv-center"><ProfileLink onClick={()=>profile.show(t.id)}>{formatDate(t.txnDate)} · #{t.id}</ProfileLink></TableCell>
                    <TableCell>{t.fromAccountName ?? `#${t.fromAccountId}`}</TableCell>
                    <TableCell><span className="flex items-center gap-1"><ArrowLeftRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />{t.toAccountName ?? `#${t.toAccountId}`}</span></TableCell>
                    <TableCell className="font-medium rv-money"><span className="ltr-nums">{formatAmount(Number(t.amountILS))}</span></TableCell>
                    <TableCell className="text-muted-foreground">{t.reference ?? ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <FinancialProfile {...profile.details(selected,isLoading,isFetching,isError,open||deleteId)} title={"ملف التحويل #"+profile.id} testId="transfer-center" fields={selected?[["التاريخ",formatDate(selected.txnDate)],["من",<SourceLink path="/financial-reports" idKey="accountId" id={selected.fromAccountId}>{selected.fromAccountName}</SourceLink>],["إلى",<SourceLink path="/financial-reports" idKey="accountId" id={selected.toAccountId}>{selected.toAccountName}</SourceLink>],["المبلغ",ils(selected.amountILS)],["المرجع",selected.reference],["ملاحظات",selected.notes]]:[]}>
        <PermissionButton variant="destructive" disabled={isFetching||del.isPending} onClick={()=>setDeleteId(selected.id)}>إلغاء التحويل</PermissionButton>
      </FinancialProfile>
      {canWrite&&open&&<TransferForm onClose={()=>setOpen(false)}/>}

      <FinancialConfirm open={deleteId!==null} onClose={()=>setDeleteId(null)} onConfirm={handleDelete} busy={del.isPending} title="حذف التحويل" cancel="تراجع" description="سيُعكس أثر التحويل على الحسابين، دون إنشاء إيراد أو مصروف. يخضع الإلغاء لحماية الفترات المحاسبية."/>
    </div>
  );
}
