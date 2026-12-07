// Local Vite test fixture only; not an entry in the production build.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { FormShell, FormField } from "@/components/ui/form-shell";
import { SmartDateInput } from "@/components/ui/smart-date-input";
import { MoneyField, type MoneyValue } from "@/components/ui/money-field";
import { EntityPicker } from "@/components/ui/entity-picker";
import { ReviewPanel } from "@/components/ui/review-panel";
import { useSafeSubmit } from "@/lib/useSafeSubmit";
import { reconcileSelection } from "@/lib/form-values";
import "../index.css";

const tenants = [{ value:"t1", label:"شركة النور", keywords:["T-017"] }, { value:"t2", label:"شركة الأمل", keywords:["T-018"] }];
const contracts: Record<string, { value: string; label: string }[]> = {t1:[{value:"000042",label:"العقد الأول"}],t2:[{value:"000043",label:"العقد الثاني"}]};
function Fixture() {
  const [size, setSize] = useState<"small"|"medium"|"wide">("medium");
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("2026-12-07");
  const [money,setMoney] = useState<MoneyValue>({amount:"300",currency:"ILS",exchangeRate:"1"});
  const [tenant,setTenant] = useState("t1");
  const [contract,setContract] = useState("000042");
  const [snapshot,setSnapshot] = useState<string|null>(null);
  const [count,setCount] = useState(0);
  const [response,setResponse] = useState("success");
  const safe=useSafeSubmit();
  const current=JSON.stringify({date,money,tenant,contract});
  return <main className="p-3">
    {(["small","medium","wide"] as const).map(v=><button key={v} onClick={()=>{safe.reset();setSnapshot(null);setSize(v);setOpen(true);}}>{v}</button>)}
    <label htmlFor="fixture-response">رد تجريبي</label><select id="fixture-response" value={response} onChange={e=>setResponse(e.target.value)}><option value="success">success</option><option value="500">500</option></select>
    <output id="fixture-count">{count}</output><output id="fixture-date">{date || "empty"}</output><output id="fixture-contract">{contract || "empty"}</output>
    <FormShell open={open} onOpenChange={setOpen} size={size} title="نموذج الاختبار" description="بيانات اصطناعية" submitLabel="مراجعة" pending={safe.pending} blocked={!!safe.failure?.uncertain} error={safe.failure?.message}
      onSubmit={()=>setSnapshot(current)}>
      <FormField id="fixture-date-input" label="التاريخ"><SmartDateInput id="fixture-date-input" strictInput value={date} onChange={setDate} /></FormField>
      <MoneyField id="fixture-money" value={money} onChange={setMoney} rateForCurrency={()=>"3.5000"} rateNote="قيمة اختبار فقط" />
      <EntityPicker id="fixture-tenant" label="المستأجر" value={tenant} options={tenants} onChange={v=>{setTenant(v);setContract(old=>reconcileSelection(old,contracts[v]??[]));}} />
      <EntityPicker id="fixture-contract-input" label="العقد" value={contract} options={contracts[tenant]??[]} onChange={setContract} />
      <ReviewPanel snapshot={snapshot} current={current} rows={[{label:"المبلغ",value:money.amount}]} pending={safe.pending} onEdit={()=>setSnapshot(null)} onConfirm={()=>{void safe.run(async()=>{setCount(n=>n+1);await new Promise(resolve=>setTimeout(resolve,350));if(response==="500")throw {status:500};});}} />
    </FormShell>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Fixture/>);
