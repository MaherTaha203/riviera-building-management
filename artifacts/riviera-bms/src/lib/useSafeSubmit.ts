import { useRef, useState } from "react";
import { describeSaveFailure, type SaveFailure } from "./form-values";

/** Synchronous, per-mounted-form lock. NOT server-side idempotency.
 * Ambiguous outcomes are blocked until the form is closed and checked. */
export function useSafeSubmit() {
  const phase = useRef<"idle" | "pending" | "uncertain" | "saved">("idle");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  function reset(): boolean {
    if (phase.current === "pending") return false;
    phase.current = "idle";
    setFailure(null);
    return true;
  }
  async function run(action: () => Promise<unknown>): Promise<boolean> {
    if (phase.current !== "idle") return false;
    phase.current = "pending";
    setPending(true);
    setFailure(null);
    try {
      await action();
      phase.current = "saved";
      return true;
    } catch (error) {
      const next = describeSaveFailure(error);
      phase.current = next.uncertain || next.expired ? "uncertain" : "idle";
      setFailure(next);
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, failure, run, reset, isPending: () => phase.current === "pending" };
}
