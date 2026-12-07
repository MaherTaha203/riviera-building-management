import { SearchableSelect, type SearchableOption } from "@/components/ui/searchable-select";
import { FormField, compactControl } from "@/components/ui/form-shell";

export function EntityPicker({ id, label, options, value, onChange, error, disabled, placeholder }: {
  id: string; label: string; options: SearchableOption[]; value: string;
  onChange: (value: string) => void; error?: string; disabled?: boolean; placeholder?: string;
}) {
  return <FormField id={id} label={label} error={error}>
    <SearchableSelect id={id} options={options} value={value} onChange={onChange} disabled={disabled}
      placeholder={placeholder} className={compactControl} invalid={!!error} describedBy={error ? id+"-error" : undefined} />
  </FormField>;
}
