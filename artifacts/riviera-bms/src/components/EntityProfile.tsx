import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import type { ReactNode } from "react";

export function ProfileFields({fields}:{fields: [string, ReactNode][]}) {
  return <dl className="grid grid-cols-1 min-[360px]:grid-cols-2 gap-2 text-sm">{fields.map(([name,value])=><div className="min-w-0 rounded border p-2" key={name}><dt className="text-xs leading-snug text-muted-foreground">{name}</dt><dd className="mt-1 min-w-0 break-words [overflow-wrap:anywhere] font-medium">{value==null||value===""?"—":value}</dd></div>)}</dl>;
}

export function EntityProfile({title,description,testId,onClose,children}:{title:string;description:string;testId:string;onClose:()=>void;children:ReactNode}) {
  return <Dialog open onOpenChange={o=>{if(!o)onClose();}}><DialogContent dir="rtl" data-testid={testId} className="sm:max-w-[720px] max-h-[calc(100dvh-1.5rem)] flex flex-col overflow-hidden"><DialogHeader className="shrink-0 border-b pb-2 pe-7"><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader><div className="min-h-0 overflow-y-auto space-y-3 p-1">{children}</div></DialogContent></Dialog>;
}
export function ProfileLink({onClick,children}:{onClick:()=>void;children:ReactNode}) {
  return <button type="button" className="text-primary hover:underline text-start" onClick={onClick}>{children}</button>;
}
