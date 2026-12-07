import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { FormField, FormGrid, compactControl } from "@/components/ui/form-shell";
import { fixedText, previewIls } from "@/lib/form-values";

export type MoneyValue = { amount: string; currency: string; exchangeRate: string };
/** Controlled raw inputs. Rate selection comes from the caller, not a hardcoded
 * or fetched rate. This component does not calculate persisted amounts. */
export function MoneyField({ id, value, onChange, rateForCurrency, errors = {}, disabled = false, rateNote }: {
  id: string; value: MoneyValue; onChange: (v: MoneyValue) => void;
  rateForCurrency: (currency: string) => string; errors?: Partial<Record<keyof MoneyValue, string>>;
  disabled?: boolean; rateNote?: string;
}) {
  const preview = previewIls(value.amount, value.currency, value.exchangeRate);
  const a = id + "-amount", c = id + "-currency", r = id + "-rate";
  return <div className="grid gap-2.5">
    <FormGrid>
      <FormField id={a} label="المبلغ *" error={errors.amount}>
        <Input id={a} className={compactControl} dir="ltr" inputMode="decimal" value={value.amount} disabled={disabled}
          aria-invalid={!!errors.amount} aria-describedby={errors.amount ? a + "-error" : undefined}
          onChange={e => onChange({ ...value, amount: e.target.value })} />
      </FormField>
      <FormField id={c} label="العملة *" error={errors.currency}>
        <Select value={value.currency} disabled={disabled} onValueChange={currency => onChange({ ...value, currency, exchangeRate: currency === "ILS" ? "1" : rateForCurrency(currency) })}>
          <SelectTrigger id={c} className={compactControl} aria-invalid={!!errors.currency} aria-describedby={errors.currency ? c+"-error" : undefined}><SelectValue /></SelectTrigger>
          <SelectContent>{["ILS","USD","JOD"].map(currency => <SelectItem key={currency} value={currency}>{currency}</SelectItem>)}</SelectContent>
        </Select>
      </FormField>
    </FormGrid>
    <FormField id={r} label="سعر الصرف *" error={errors.exchangeRate}>
      <Input id={r} dir="ltr" className={compactControl} inputMode="decimal" readOnly={value.currency === "ILS"} disabled={disabled}
        value={value.currency === "ILS" ? "1" : value.exchangeRate} aria-invalid={!!errors.exchangeRate}
        aria-describedby={errors.exchangeRate ? r+"-error" : rateNote ? r+"-note" : undefined}
        onChange={e => onChange({ ...value, exchangeRate: e.target.value })} />
      {rateNote && <p id={r+"-note"} className="text-xs text-muted-foreground">{rateNote}</p>}
    </FormField>
    <p className="text-sm rounded-md bg-muted p-2">المبلغ بالشيكل (معاينة فقط): <output data-money-preview dir="ltr">{preview === null ? "—" : fixedText(preview, 2) + " ₪"}</output></p>
  </div>;
}
