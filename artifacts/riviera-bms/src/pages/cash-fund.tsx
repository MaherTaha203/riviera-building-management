import {FinancialAction} from "@/components/FinancialOperations";
import { Wallet as PageIcon } from "lucide-react";
import { MovementSource } from "@/components/FinancialProfile";
import { useGetCashFund, useListCashTransactions, useListLedgerAccounts } from "@workspace/api-client-react";
import { PrintExportButton } from "@/components/PrintExportButton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Wallet, TrendingUp, TrendingDown } from "lucide-react";
import { formatAmount, formatDate } from "@/lib/format";
import { usePrint, PrintButton } from "@/lib/print";
import { CashFundDoc } from "@/lib/print/documents";

export default function CashFund() {
  const { data: fund, isLoading, isError, isFetching } = useGetCashFund();
  const { data: transactions = [], isLoading: txLoading, isError: txError, isFetching: txFetching } = useListCashTransactions();
  const print = usePrint();
  const ledger=useListLedgerAccounts();
  const cash=ledger.data?.find(a=>a.kind==="cash");

  if (isLoading) return <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div>;

  const txList = transactions as any[];

  const printCashFund = () => {
    print(
      <CashFundDoc fund={fund} transactions={txList} />,
      { title: "تقرير الصندوق النقدي" },
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight"><PageIcon size={24} aria-hidden="true" />الصندوق النقدي</h1>
          <p className="text-muted-foreground mt-1 text-[12.5px]">كشف حساب الصندوق</p>
        </div>
        <div className="flex flex-wrap gap-2"><FinancialAction disabled={isError||isFetching} operation={{kind:"receipt",context:{paymentMethod:"cash"}}}>قبض نقدي</FinancialAction><FinancialAction disabled={isError||isFetching} operation={{kind:"payment",context:{paymentMethod:"cash"}}}>صرف نقدي</FinancialAction><FinancialAction disabled={!cash||ledger.isError||ledger.isFetching} operation={{kind:"transfer",fromAccountId:cash?.id}}>إيداع في البنك</FinancialAction><FinancialAction disabled={!cash||ledger.isError||ledger.isFetching} operation={{kind:"transfer",toAccountId:cash?.id}}>سحب من البنك</FinancialAction></div>
        {!txLoading && <PrintExportButton disabled={isError || isFetching || txError || txFetching || !fund}
          prints={[{ label: "طباعة الصندوق", onClick: printCashFund }]}
          exportSpec={{ filename: "cash-fund", headers: ["التاريخ","البيان","مقبوضات","مدفوعات","الرصيد"],
            getRows: () => {
              const closing = Number(txList.length ? txList[txList.length - 1].balance : fund?.balanceILS ?? 0);
              const opening = txList.length ? Math.round((Number(txList[0].balance) - Number(txList[0].credit) + Number(txList[0].debit)) * 100) / 100 : closing;
              return [[null, "الرصيد الافتتاحي", null, null, opening], ...txList.map((t: any) => [t.date, t.description, Number(t.credit), Number(t.debit), Number(t.balance)]), [null, "الإجمالي والرصيد الختامي", txList.reduce((sum, t) => sum + (Number(t.credit) || 0), 0), txList.reduce((sum, t) => sum + (Number(t.debit) || 0), 0), closing], ...(fund?.balanceILS != null && Math.abs(Number(fund.balanceILS) - closing) >= 0.005 ? [[null, "رصيد الحركات يختلف عن الرصيد الحالي للصندوق؛ أعد تحميل البيانات قبل اعتماد الكشف."]] : [])];
            } }}
        />}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">رصيد الصندوق</CardTitle>
            <Wallet className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className={`text-2xl font-bold ltr-nums ${Number(fund?.balanceILS ?? 0) >= 0 ? "text-emerald-600" : "text-rose-600"}`}>
              {formatAmount(Number(fund?.balanceILS ?? 0), "ILS")}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">إجمالي المقبوضات</CardTitle>
            <TrendingUp className="h-4 w-4 text-emerald-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-emerald-600 ltr-nums">
              {formatAmount(txList.reduce((s: number, t: any) => s + (Number(t.credit) || 0), 0), "ILS")}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">إجمالي الخارج من الصندوق</CardTitle>
            <TrendingDown className="h-4 w-4 text-rose-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-rose-600 ltr-nums">
              {formatAmount(txList.reduce((s: number, t: any) => s + (Number(t.debit) || 0), 0), "ILS")}
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader><CardTitle>حركات الصندوق</CardTitle></CardHeader>
        <CardContent className="p-0">
          {txLoading ? <div className="p-8 text-center animate-pulse text-muted-foreground">جاري التحميل...</div> : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="rv-center">#</TableHead>
                  <TableHead className="rv-center">التاريخ</TableHead>
                  <TableHead>البيان</TableHead>
                  <TableHead className="rv-money text-emerald-600">داخل إلى الصندوق</TableHead>
                  <TableHead className="rv-money text-rose-600">خارج من الصندوق</TableHead>
                  <TableHead className="rv-money">الرصيد</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {txList.map((t: any) => (
                  <TableRow key={t.id}>
                    <TableCell className="text-muted-foreground ltr-nums">{t.id}</TableCell>
                    <TableCell className="ltr-nums">{formatDate(t.date)}</TableCell>
                    <TableCell><MovementSource type={t.referenceType} id={t.referenceId}>{t.description}</MovementSource></TableCell>
                    <TableCell className="text-emerald-600 font-medium rv-money"><span className="ltr-nums">{t.credit > 0 ? formatAmount(t.credit, "ILS") : "-"}</span></TableCell>
                    <TableCell className="text-rose-600 font-medium rv-money"><span className="ltr-nums">{t.debit > 0 ? formatAmount(t.debit, "ILS") : "-"}</span></TableCell>
                    <TableCell className={`font-bold rv-money ${t.balance >= 0 ? "text-emerald-600" : "text-rose-600"}`}><span className="ltr-nums">{formatAmount(t.balance, "ILS")}</span></TableCell>
                  </TableRow>
                ))}
                {txList.length === 0 && <TableRow><TableCell colSpan={6} className="text-center py-8 text-muted-foreground">لا توجد حركات</TableCell></TableRow>}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
