import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { dateToIso } from "@/lib/smartDate";

// SmartDateInput is the sole consumer: a single-date calendar, not a range
// picker. Keep the same ISO/local-date contract without shipping a generic
// calendar engine. The visible grid includes adjacent-month days.
const monthLabel = new Intl.DateTimeFormat("ar", { month: "long", year: "numeric", calendar: "gregory", numberingSystem: "latn" });
const weekdays = ["أحد", "اثن", "ثلا", "أرب", "خمي", "جمع", "سبت"];
const day = (d: Date, delta = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);
const valid = (d: Date) => Number.isFinite(d.getTime()) && d.getFullYear() >= 1000 && d.getFullYear() <= 9999;
function shiftMonth(d: Date, delta: number) {
  const first = new Date(d.getFullYear(), d.getMonth() + delta, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(d.getDate(), last));
}
interface CalendarProps {
  mode: "single";
  selected?: Date;
  onSelect: (date: Date | undefined) => void;
}

export function Calendar({ selected, onSelect }: CalendarProps) {
  const [active, setActive] = useState(() => selected && valid(selected) ? day(selected) : day(new Date()));
  const focusNext = useRef(false);
  const activeButton = useRef<HTMLButtonElement>(null);
  const year = active.getFullYear();
  const month = active.getMonth();
  const first = new Date(year, month, 1);
  const start = day(first, -first.getDay());
  const last = new Date(year, month + 1, 0).getDate();
  const weeks = Math.ceil((first.getDay() + last) / 7);
  const selectedIso = selected && valid(selected) ? dateToIso(selected) : "";
  const activeIso = dateToIso(active);
  const todayIso = dateToIso(new Date());

  useEffect(() => {
    if (focusNext.current) {
      focusNext.current = false;
      activeButton.current?.focus();
    }
  }, [active]);

  function move(next: Date, focus = false) {
    if (!valid(next)) return;
    focusNext.current = focus;
    setActive(next);
  }
  function keyboard(e: KeyboardEvent<HTMLButtonElement>) {
    const next = e.key === "ArrowLeft" ? day(active, -1)
      : e.key === "ArrowRight" ? day(active, 1)
      : e.key === "ArrowUp" ? day(active, -7)
      : e.key === "ArrowDown" ? day(active, 7)
      : e.key === "Home" ? day(active, -active.getDay())
      : e.key === "End" ? day(active, 6 - active.getDay())
      : e.key === "PageUp" ? shiftMonth(active, e.shiftKey ? -12 : -1)
      : e.key === "PageDown" ? shiftMonth(active, e.shiftKey ? 12 : 1)
      : null;
    if (next) { e.preventDefault(); move(next, true); }
  }

  return (
    <div data-slot="calendar" dir="ltr" className="w-fit bg-background p-3">
      <div className="flex items-center justify-between gap-2 pb-3">
        <button type="button" aria-label="الشهر السابق" disabled={!valid(shiftMonth(active, -1))}
          className="grid size-8 place-items-center rounded-md hover:bg-accent focus-visible:outline focus-visible:outline-2 disabled:opacity-40"
          onClick={() => move(shiftMonth(active, -1))}><ChevronLeft size={17}/></button>
        <span aria-live="polite" className="text-sm font-medium">{monthLabel.format(active)}</span>
        <button type="button" aria-label="الشهر التالي" disabled={!valid(shiftMonth(active, 1))}
          className="grid size-8 place-items-center rounded-md hover:bg-accent focus-visible:outline focus-visible:outline-2 disabled:opacity-40"
          onClick={() => move(shiftMonth(active, 1))}><ChevronRight size={17}/></button>
      </div>
      <table role="grid" aria-label={monthLabel.format(active)} className="border-collapse">
        <thead><tr>{weekdays.map(label => <th key={label} scope="col" className="size-8 text-[11px] font-normal text-muted-foreground">{label}</th>)}</tr></thead>
        <tbody>{Array.from({ length: weeks }, (_, week) => (
          <tr key={week}>{Array.from({ length: 7 }, (_, weekday) => {
            const d = day(start, week * 7 + weekday);
            const iso = dateToIso(d);
            const picked = iso === selectedIso;
            const focused = iso === activeIso;
            const outside = d.getMonth() !== month;
            return <td key={weekday} role="gridcell" aria-selected={picked} className="p-0.5">
              <button type="button" aria-label={iso} aria-current={iso === todayIso ? "date" : undefined}
                ref={focused ? activeButton : undefined} tabIndex={focused ? 0 : -1} disabled={!valid(d)}
                onKeyDown={keyboard} onClick={() => onSelect(d)}
                className={cn("grid size-8 place-items-center rounded-md text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40",
                  picked ? "bg-primary text-primary-foreground" : "hover:bg-accent",
                  !picked && outside && "text-muted-foreground",
                  !picked && iso === todayIso && "bg-accent font-semibold")}>{d.getDate()}</button>
            </td>;
          })}</tr>
        ))}</tbody>
      </table>
    </div>
  );
}
