// Pure policy for retry events; no persistence or posting in this module.
// Integration must serialize events by cheque/voucher/tenant and commit the
// returned status and effect together with the ledger. Never use planned dates
// for actual posting or overwrite the original due date.
export type AttemptEventType = "requested"|"presented"|"cleared"|"bounced"|"returned"|"cancelled"|"retired";
export type AttemptEvent = {attemptNumber:number; eventType:AttemptEventType; eventDate:string; requestKey:string; reason:string; bankAccountId?:number|null;actualBookedCents?:number|null};
type Status = "pending"|"cleared"|"bounced"|"cancelled";
type Input = {status:Status; originalDueDate:string; history:readonly AttemptEvent[]; event:AttemptEvent; today:string; linkedIncoming:boolean};
const validDay=(v:string)=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const requireRule=(condition:boolean,message:string)=>{if(!condition)throw new Error(message);};
export function reviewChequeRetry({status,originalDueDate,history,event,today,linkedIncoming}:Input){
  requireRule(linkedIncoming,"retry requires original incoming tenant receipt");
  requireRule(validDay(originalDueDate)&&validDay(today)&&validDay(event.eventDate),"invalid date");
  requireRule(Number.isSafeInteger(event.attemptNumber)&&event.attemptNumber>0,"invalid attempt number");
  requireRule(typeof event.requestKey==="string"&&event.requestKey.trim().length>0&&event.requestKey.length<=120&&typeof event.reason==="string"&&event.reason.trim().length>0&&event.reason.length<=1000,"reason and request key required");
  requireRule(event.bankAccountId==null||(Number.isSafeInteger(event.bankAccountId)&&event.bankAccountId>0),"invalid bank account");
  requireRule(event.eventType==="cleared"?Number.isSafeInteger(event.actualBookedCents)&&event.actualBookedCents!>0&&event.actualBookedCents!<=99_999_999_999_999:event.actualBookedCents==null,"actual booked amount required only on collection");
  const duplicate=history.find(x=>x.requestKey===event.requestKey);
  if(duplicate){
    const same=duplicate.attemptNumber===event.attemptNumber&&duplicate.eventType===event.eventType&&duplicate.eventDate===event.eventDate&&duplicate.reason===event.reason&&(duplicate.bankAccountId??null)===(event.bankAccountId??null)&&(duplicate.actualBookedCents??null)===(event.actualBookedCents??null);
    requireRule(same,"conflicting retry request key");
    return {duplicate:true as const,status,ledgerEffect:"none" as const,originalDueDate};
  }
  const previous=history.at(-1);
  let next:Status=status;
  let ledgerEffect:"none"|"collect"|"reverse"="none";
  if(event.eventType==="retired"){
    const lastActual=history.filter(e=>e.eventType!=="requested").at(-1);
    requireRule((status==="pending"&&!previous)||(status==="bounced"&&(!previous||["bounced","returned","cancelled"].includes(previous.eventType))),"only unpresented or returned cheque can be retired; cancel any pending retry request first");
    requireRule(event.attemptNumber===(previous?.attemptNumber??1)&&event.bankAccountId==null&&event.eventDate<=today&&(!lastActual||event.eventDate>=lastActual.eventDate),"invalid retirement event");
    next="cancelled";
  }else if(event.eventType==="requested"){
    requireRule(status==="bounced"&&(!previous||["bounced","returned","cancelled"].includes(previous.eventType)),"only a returned cheque can be scheduled again");
    requireRule(event.attemptNumber===(previous?.attemptNumber??0)+1,"incorrect attempt number");
    requireRule(event.eventDate>=today&&event.eventDate>=originalDueDate,"retry date cannot be in the past");
  }else if(event.eventType==="presented"&&!previous){
    requireRule(status==="pending"&&event.attemptNumber===1&&event.eventDate<=today&&event.eventDate>=originalDueDate&&event.bankAccountId!=null,"invalid initial presentation");
    next="pending";
  }else{
    requireRule(!!previous&&event.attemptNumber===previous.attemptNumber,"no active retry attempt");
    requireRule(event.eventDate<=today&&event.eventDate>=originalDueDate,"actual event date invalid");
    if(previous?.eventType!=="requested")requireRule(event.eventDate>=previous!.eventDate,"event date precedes history");
    if(event.eventType==="presented"){
      requireRule(previous?.eventType==="requested"&&status==="bounced"&&event.eventDate>=previous.eventDate,"retry not scheduled or submitted too early");
      requireRule(event.bankAccountId!=null,"bank account required");next="pending";
    }else if(event.eventType==="cancelled"){
      requireRule(previous?.eventType==="requested"&&status==="bounced","only unsubmitted retry can be cancelled");
    }else{
      requireRule(event.bankAccountId!=null&&event.bankAccountId===previous?.bankAccountId,"bank account does not match presentation");
      if(event.eventType==="cleared"){requireRule(previous?.eventType==="presented"&&status==="pending","retry is not pending");next="cleared";ledgerEffect="collect";}
      else if(event.eventType==="bounced"){requireRule(previous?.eventType==="presented"&&status==="pending","retry is not pending");next="bounced";}
      else if(event.eventType==="returned"){requireRule(previous?.eventType==="cleared"&&status==="cleared","no cleared attempt to reverse");next="bounced";ledgerEffect="reverse";}
      else throw new Error("unsupported retry event");
    }
  }
  return {duplicate:false as const,status:next,ledgerEffect,originalDueDate};
}
