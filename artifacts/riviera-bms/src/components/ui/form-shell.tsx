import type { FormEvent, ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { FieldError } from "@/components/ui/field-error";
import { cn } from "@/lib/utils";

const widths = { small: "sm:max-w-[480px]", medium: "sm:max-w-[690px]", wide: "sm:max-w-[990px]" } as const;
export const compactControl = "h-11 md:h-9";
export function FormGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("grid grid-cols-1 sm:grid-cols-2 gap-2.5", className)}>{children}</div>;
}
export function FormField({ id, label, error, children, className }: { id: string; label: string; error?: string; children: ReactNode; className?: string }) {
  return <div className={cn("min-w-0 space-y-1", className)}>
    <Label htmlFor={id}>{label}</Label>{children}<FieldError msg={error} id={id + "-error"} />
  </div>;
}
export function FormDetails({ title = "ملاحظات اختيارية", children }: { title?: string; children: ReactNode }) {
  return <details className="rounded-md border p-2.5">
    <summary className="cursor-pointer text-sm font-medium min-h-8 md:min-h-6">{title}</summary>
    <div className="pt-2">{children}</div>
  </details>;
}
export function FormShell({ open, onOpenChange, title, description, size = "small", pending = false, blocked = false, submitLabel, onSubmit, error, children, footer }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string; size?: keyof typeof widths;
  pending?: boolean; blocked?: boolean; submitLabel: string; onSubmit: () => void; error?: string;
  children: ReactNode; footer?: ReactNode;
}) {
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); if (!pending && !blocked) onSubmit(); };
  return <Dialog open={open} onOpenChange={v => { if (!pending) onOpenChange(v); }}>
    <DialogContent dir="rtl" data-form-shell={size} className={cn(widths[size], "flex flex-col overflow-hidden gap-2.5")}
      onEscapeKeyDown={e => { if (pending) e.preventDefault(); }}
      onPointerDownOutside={e => { if (pending) e.preventDefault(); }}>
      <DialogHeader className="shrink-0 border-b pb-2.5 pe-7">
        <DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <form noValidate onSubmit={submit} aria-busy={pending} className="flex flex-col min-h-0 gap-2.5">
        <div className="min-h-0 overflow-y-auto px-1 py-1">
          {error && <p role="alert" className="mb-2 rounded-md border border-destructive/40 p-2 text-sm text-destructive">{error}</p>}
          <fieldset disabled={pending || blocked} className="min-w-0 grid gap-2.5 border-0 p-0">{children}</fieldset>
        </div>
        <DialogFooter className="shrink-0 border-t pt-2.5 flex-row-reverse gap-2">
          {footer ?? <>
            <Button type="submit" className="min-h-11 md:min-h-9" disabled={pending || blocked}>{pending ? "جارٍ التنفيذ…" : submitLabel}</Button>
            <Button type="button" variant="outline" className="min-h-11 md:min-h-9" disabled={pending} onClick={() => onOpenChange(false)}>إلغاء</Button>
          </>}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
