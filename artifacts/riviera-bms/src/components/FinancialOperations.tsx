import {useState,useEffect} from "react";
import {useListRentCharges} from "@workspace/api-client-react";
import {PermissionButton,usePermissions} from "@/lib/permissions";
import {ChargeAdjustmentDialog,ChargeAdjustmentHistory,useChargeAdjustmentHistory} from "@/components/ChargeAdjustmentDialog";
import {ReceiptVoucherForm,type ReceiptContext} from "@/components/ReceiptVoucherForm";
import {PaymentVoucherForm,type PaymentContext} from "@/components/PaymentVoucherForm";
import {TransferForm} from "@/components/TransferForm";
import {Button} from "@/components/ui/button";
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogFooter} from "@/components/ui/dialog";
type Operation={kind:"receipt";context?:ReceiptContext}|{kind:"payment";context?:PaymentContext}|{kind:"transfer";fromAccountId?:number;toAccountId?:number}|{kind:"adjust"|"history";tenantId:number;chargeId:number};
export type FinancialOperation=Operation;
function ChargeOperation({operation,onClose}:{operation:Extract<Operation,{kind:"adjust"|"history"}>;onClose:()=>void}){
 const q=useListRentCharges({tenantId:operation.tenantId});
 const charge=q.data?.find(c=>c.tenantId===operation.tenantId&&c.id===operation.chargeId);
 const {canWrite}=usePermissions();
 const history=useChargeAdjustmentHistory(operation.kind==="history"?operation.chargeId:undefined);
 if(operation.kind==="adjust"&&charge&&!q.isError&&!q.isFetching&&charge.status!=="cancelled"&&canWrite)return <ChargeAdjustmentDialog key={charge.id} charge={{id:charge.id,tenantName:charge.tenantName??undefined,dueDate:charge.dueDate,amountILS:Number(charge.amountILS),allocatedILS:Number(charge.allocatedILS)}} onClose={onClose}/>;
 return <Dialog open onOpenChange={v=>{if(!v)onClose();}}><DialogContent dir="rtl" className="sm:max-w-[560px]"><DialogHeader><DialogTitle>{operation.kind==="history"?"سجل التعديلات":"تعديل مالي"}</DialogTitle></DialogHeader>{q.isFetching?<p>جارٍ التحقق من الاستحقاق…</p>:q.isError||!charge?<p role="alert">تعذر التحقق من الاستحقاق في سياق المستأجر.</p>:operation.kind==="history"?history.isFetching?<p>جارٍ تحميل السجل…</p>:history.isError?<p role="alert">تعذر تحميل سجل التعديلات.</p>:<ChargeAdjustmentHistory events={history.data}/>:<p role="alert">التعديل غير متاح لهذا الاستحقاق.</p>}<DialogFooter><Button variant="outline" onClick={onClose}>إغلاق</Button></DialogFooter></DialogContent></Dialog>;
}
export function FinancialOperationDialog({operation,onClose}:{operation:Operation|null;onClose:()=>void}){
 const {canWrite}=usePermissions();
 if(!operation||(!canWrite&&operation.kind!=="history"))return null;
 if(operation.kind==="receipt")return <ReceiptVoucherForm context={operation.context} onClose={onClose}/>;
 if(operation.kind==="payment")return <PaymentVoucherForm context={operation.context} onClose={onClose}/>;
 if(operation.kind==="transfer")return <TransferForm fromAccountId={operation.fromAccountId} toAccountId={operation.toAccountId} onClose={onClose}/>;
 return <ChargeOperation operation={operation} onClose={onClose}/>;
}
export function FinancialAction({operation,children,disabled=false}:{operation:Operation;children:React.ReactNode;disabled?:boolean}){
 const [open,setOpen]=useState(false);
 const {canWrite}=usePermissions();
 const scope=operation.kind==="receipt"||operation.kind==="payment"?JSON.stringify(operation.context??{}):JSON.stringify(operation);
 useEffect(()=>{setOpen(false);},[scope,canWrite]);
 return <>{operation.kind==="history"?<Button size="sm" variant="outline" disabled={disabled} onClick={()=>setOpen(true)}>{children}</Button>:<PermissionButton size="sm" variant="outline" disabled={disabled} onClick={()=>setOpen(true)}>{children}</PermissionButton>}{open&&(canWrite||operation.kind==="history")&&<FinancialOperationDialog operation={operation} onClose={()=>setOpen(false)}/>}</>;
}
