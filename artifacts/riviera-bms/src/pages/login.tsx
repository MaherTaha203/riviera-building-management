import "@fontsource/playfair-display/latin-700.css";
import "./login.css";
import { useEffect, useState, type FormEvent } from "react";
import { useLogin } from "@workspace/api-client-react";
import { setToken, setUser } from "@/lib/auth";
import { useLocation } from "wouter";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { pmark } from "@/lib/perf";
import { resolveApiBaseUrl } from "@/lib/config";
import { Lock, User, Eye, EyeOff, LogIn, Loader2 } from "lucide-react";

// Phase 1 (perceived performance) — warm-on-intent.
// The dominant cost is a Render container cold start that happens BEFORE the
// login request is processed. We can overlap that wake with the seconds the
// user spends typing: the moment they focus the form, fire a silent, one-time
// health ping so the instance is already warming by the time they submit.
// Fire-and-forget; every error is swallowed — the user must never see it.
let warmed = false;
function warmBackend(): void {
  if (warmed) return;
  warmed = true;
  try {
    const url = `${resolveApiBaseUrl()}/api/healthz`;
    void fetch(url, { method: "GET", cache: "no-store", keepalive: true }).catch(() => {});
  } catch {
    /* API base not resolvable yet — ignore */
  }
}

/**
 * Riviera brand lockup — Concept 1 (Champagne Luxury) reference:
 * Playfair Display solid-gold monogram, spaced RIVIERA wordmark, gold tag,
 * gold gradient divider. Zero image assets.
 */
function RivieraLogo() {
  return (
    <div className="flex flex-col items-center" aria-label="Riviera Building Management">
      <div className="font-['Playfair_Display',Georgia,serif] text-[64px] font-bold leading-none text-[#22A277]">
        R
      </div>
      <div className="mt-2.5 font-['Inter_Variable',system-ui,sans-serif] text-[28px] font-bold leading-none tracking-[0.34em] text-[#1A1C21]">
        RIVIERA
      </div>
      <div className="mt-1.5 font-['Inter_Variable',system-ui,sans-serif] text-[11px] font-semibold tracking-[0.42em] text-[#177B59]">
        BUILDING MANAGEMENT
      </div>
      <span className="my-[26px] h-px w-[72px] bg-gradient-to-l from-transparent via-[#22A277] to-transparent" />
    </div>
  );
}

export default function Login() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const loginMutation = useLogin();

  // Presentational-only state for the password visibility toggle.
  // Works entirely client-side; does not touch auth / session handling.
  const [showPassword, setShowPassword] = useState(false);

  // Phase 1 — how many seconds the sign-in request has been in flight, so we
  // can narrate an honest, escalating status instead of a frozen spinner
  // during a cold-start wake. Presentational only.
  const [elapsed, setElapsed] = useState(0);
  const isPending = loginMutation.isPending;

  // Tick the elapsed counter only while the request is in flight.
  useEffect(() => {
    if (!isPending) {
      setElapsed(0);
      return;
    }
    const start = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(id);
  }, [isPending]);

  // Honest, elapsed-tied status. Frames a long wait as the server *waking*, not
  // as the app being broken. No fake percentage — an indeterminate bar carries
  // the "we're working, duration unknown" signal.
  const stageMsg =
    elapsed >= 24 ? "اقتربنا، جارٍ إعداد لوحة التحكم…" :
    elapsed >= 12 ? "الخادم يستيقظ بعد فترة خمول، لحظات من فضلك…" :
    elapsed >= 4 ? "جارٍ تجهيز الخادم…" :
    "جاري تسجيل الدخول…";

  const [errors, setErrors] = useState({ username: false, password: false });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const data = {
      username: String(fields.get("username") ?? ""),
      password: String(fields.get("password") ?? ""),
    };
    const missing = { username: !data.username, password: !data.password };
    setErrors(missing);
    if (missing.username || missing.password) {
      form.querySelector<HTMLInputElement>(missing.username ? "#login-username" : "#login-password")?.focus();
      return;
    }
    pmark("login:click");
    pmark("login:request");
    loginMutation.mutate(
      { data },
      {
        onSuccess: (res) => {
          pmark("login:response");
          setToken(res.token);
          setUser(res.user);
          pmark("login:tokenStored");
          pmark("login:redirect");
          setLocation("/dashboard");
        },
        onError: () => {
          toast({
            title: "فشل تسجيل الدخول",
            description: "تأكد من صحة اسم المستخدم وكلمة المرور",
            variant: "destructive",
          });
        },
      }
    );
  }

  const inputBaseClass =
    "h-14 rounded-2xl border-[#E8ECEF] bg-white/70 ps-12 text-[15px] text-[#1E293B] " +
    "placeholder:text-[#64748B] " +
    "focus-visible:border-[#22A277] focus-visible:ring-4 focus-visible:ring-[#22A277]/15";

  return (
    <main className="relative min-h-screen w-full overflow-hidden bg-[#F7F8FA]">
      {/* ── Decorative background — Concept 1 geometry (washes, blobs, gold rings) ── */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        {/* layered radial washes */}
        <div className="absolute inset-0 bg-[radial-gradient(120%_120%_at_85%_5%,#EDEFF2_0%,transparent_45%),radial-gradient(100%_100%_at_5%_95%,#EBEDF0_0%,transparent_50%)]" />

        {/* blurred champagne blobs (physical positions per the reference) */}
        <div className="absolute -top-[160px] -right-[120px] h-[420px] w-[420px] rounded-full bg-[#E6E8EC] opacity-[0.65] blur-[70px]" />
        <div className="absolute -bottom-[140px] left-[22%] h-[380px] w-[380px] rounded-full bg-[#E7F4EE] opacity-60 blur-[70px]" />

        {/* thin gold rings */}
        <div className="absolute -top-[230px] -left-[180px] h-[540px] w-[540px] rounded-full border-[1.5px] border-[#22A277]/[0.22]" />
        <div className="absolute -bottom-[280px] -right-[200px] h-[620px] w-[620px] rounded-full border-[1.5px] border-[#22A277]/[0.22]" />
      </div>

      {/* ───────────────────────────── Content ───────────────────────────── */}
      <div className="relative z-10 mx-auto flex min-h-screen max-w-[1160px] flex-col items-center justify-center gap-16 px-6 py-16 lg:flex-row lg:gap-20 lg:px-10">
        {/* Brand column — first in RTL flow = right side, as in the reference */}
        <section className="flex w-full flex-col items-center text-center lg:w-[45%]">
          <RivieraLogo />

          <h1 className="text-[32px] font-bold leading-snug text-[#1A1C21]">
            مرحباً بك في نظام عمارة الريفيرا
          </h1>
          <p className="mt-3 max-w-[360px] text-[15px] leading-8 text-[#64748B]">
            سجل دخولك للوصول إلى لوحة التحكم وإدارة خدمات العمارة
          </p>
        </section>

        {/* Login column (≈55%) */}
        <section className="flex w-full justify-center lg:w-[55%]">
          <div className="relative w-[460px] max-w-full pt-9">
            {/* floating gold-lock badge, overlapping the card top */}
            <div className="absolute start-1/2 top-0 z-20 flex h-[72px] w-[72px] -translate-x-1/2 items-center justify-center rounded-full border border-white/70 bg-white shadow-[0_18px_40px_rgba(16,42,67,0.12)] rtl:translate-x-1/2">
              <Lock className="!h-7 !w-7 text-[#22A277]" strokeWidth={2.2} />
            </div>

            {/* floating card */}
            <div
              className={cn(
                "relative w-full rounded-[30px] border border-white/65 bg-[rgba(255,255,255,0.92)]",
                "px-8 pb-11 pt-16 sm:px-10",
                "shadow-sm"
              )}
            >
              <div className="mb-8 text-center">
                <h2 className="text-2xl font-bold text-[#1A1C21]">تسجيل الدخول</h2>
                <p className="mt-2 text-sm text-[#64748B]">
                  يرجى إدخال بياناتك لتسجيل الدخول
                </p>
              </div>

              {new URLSearchParams(window.location.search).get("session") === "expired" && (
                <p role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  انتهت صلاحية جلسة الدخول. يرجى تسجيل الدخول مجدداً.
                </p>
              )}
              <form noValidate onSubmit={onSubmit} className="space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="login-username" className="text-sm font-medium text-[#334155]">
                    اسم المستخدم
                  </label>
                  <div className="relative">
                    <User className="pointer-events-none absolute start-4 top-1/2 h-5 w-5 -translate-y-1/2 text-[#94A3B8]" aria-hidden="true" />
                    <Input
                      id="login-username"
                      name="username"
                      required
                      placeholder="أدخل اسم المستخدم"
                      autoComplete="username"
                      className={inputBaseClass}
                      aria-invalid={errors.username}
                      aria-describedby={errors.username ? "login-username-error" : undefined}
                      onFocus={warmBackend}
                      onChange={event => {
                        if (errors.username && event.target.value) setErrors(current => ({ ...current, username: false }));
                      }}
                    />
                  </div>
                  {errors.username && <p id="login-username-error" role="alert" className="text-sm text-destructive">اسم المستخدم مطلوب</p>}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="login-password" className="text-sm font-medium text-[#334155]">
                    كلمة المرور
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute start-4 top-1/2 h-5 w-5 -translate-y-1/2 text-[#94A3B8]" aria-hidden="true" />
                    <Input
                      id="login-password"
                      name="password"
                      required
                      type={showPassword ? "text" : "password"}
                      placeholder="أدخل كلمة المرور"
                      autoComplete="current-password"
                      className={cn(inputBaseClass, "pe-12")}
                      aria-invalid={errors.password}
                      aria-describedby={errors.password ? "login-password-error" : undefined}
                      onFocus={warmBackend}
                      onChange={event => {
                        if (errors.password && event.target.value) setErrors(current => ({ ...current, password: false }));
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(value => !value)}
                      aria-label={showPassword ? "إخفاء كلمة المرور" : "إظهار كلمة المرور"}
                      className="absolute end-3 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-[#64748B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#177B59]"
                    >
                      {showPassword ? <EyeOff className="h-5 w-5" aria-hidden="true" /> : <Eye className="h-5 w-5" aria-hidden="true" />}
                    </button>
                  </div>
                  {errors.password && <p id="login-password-error" role="alert" className="text-sm text-destructive">كلمة المرور مطلوبة</p>}
                </div>

                {/* Primary submit — static brand color */}
                <Button
                  type="submit"
                  disabled={loginMutation.isPending}
                  className={cn(
                    "mt-1 h-11 w-full rounded-[6px] bg-[#177B59] text-base font-semibold text-white",
                  )}
                >
                  {isPending ? (
                    <>
                      <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" />
                      جاري الدخول...
                    </>
                  ) : (
                    <>
                      <LogIn className="h-5 w-5" />
                      تسجيل الدخول
                    </>
                  )}
                </Button>

                {/* Phase 1 — indeterminate progress + honest staged status.
                    Shown only while the request is in flight. */}
                {isPending && (
                  <div aria-live="polite">
                    <div
                      className="mt-1 h-[3px] w-full overflow-hidden rounded-full bg-[#E8ECEF]"
                      role="progressbar"
                      aria-label="جاري المعالجة"
                    >
                      <div className="rv-indeterminate-bar h-full w-1/3 rounded-full bg-[#22A277]" />
                    </div>
                    <p className="mt-3 text-center text-[13px] text-[#64748B]">{stageMsg}</p>
                    {elapsed >= 6 && (
                      <p className="mt-1 text-center text-[11.5px] text-[#64748B]">
                        قد يستغرق أول دخول بعد فترة خمول ما يصل إلى 40 ثانية — هذا طبيعي.
                      </p>
                    )}
                  </div>
                )}
              </form>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
