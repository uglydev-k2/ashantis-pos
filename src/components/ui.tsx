"use client";
import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Product } from "@/lib/types";
import { photoThumb } from "@/lib/photos";

type Variant = "primary" | "secondary" | "danger" | "ghost" | "momo" | "accent";

/* Brand red is for the main action. Danger is an outline, so removing never looks like selling. */
const variants: Record<Variant, string> = {
  primary: "bg-brand text-brand-ink hover:bg-brand-hover",
  secondary: "bg-card text-ink border-2 border-line-strong hover:border-ink/70 disabled:text-muted disabled:border-line",
  danger: "border-2 border-danger bg-card text-danger hover:bg-danger-soft",
  ghost: "bg-transparent text-ink hover:bg-ink/8 disabled:text-muted",
  momo: "bg-momo text-paper hover:bg-momo-hover",
  accent: "bg-accent text-paper hover:bg-accent-hover",
};

export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "lg" }) {
  const sizes = { sm: "min-h-10 px-3 text-sm", md: "min-h-12 px-4 text-base", lg: "min-h-14 px-5 text-lg" };
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex items-center justify-center gap-2 rounded-lg font-semibold transition-colors disabled:cursor-not-allowed ${sizes[size]} ${variants[variant]} ${variant === "ghost" || variant === "secondary" ? "" : "disabled:bg-raised disabled:text-muted"} ${className}`}
    />
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-semibold text-ink">
        {label}
      </label>
      {children(id)}
      {hint && !error && <p className="text-sm text-muted">{hint}</p>}
      {error && (
        <p role="alert" className="text-sm font-semibold text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export const inputClass =
  "min-h-12 w-full rounded-lg border-2 border-line-strong bg-card px-3 text-base text-ink placeholder:text-muted/70 focus:border-brand focus:outline-none";

export function Notice({ tone = "info", children, className = "" }: { tone?: "info" | "warn" | "danger" | "ok"; children: ReactNode; className?: string }) {
  const tones = {
    info: "bg-brand-soft text-ink border-brand",
    warn: "bg-warn-soft text-ink border-warn",
    danger: "bg-danger-soft text-ink border-danger",
    ok: "bg-ok-soft text-ink border-ok",
  };
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`rounded-lg border px-3 py-2 text-sm font-medium ${tones[tone]} ${className}`}>
      {children}
    </div>
  );
}

/** Modal sheet: full screen on phones, centred dialog on wide screens. Escape and backdrop close it. */
export function Sheet({ title, onClose, children, footer, wide = false }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("[data-autofocus], input, select, textarea, button");
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
      prev?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 md:items-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`flex max-h-[100dvh] w-full flex-col border-t border-line-strong bg-paper shadow-[0_-8px_40px_rgba(26,26,26,0.25)] md:max-h-[90dvh] md:rounded-xl md:border ${wide ? "md:max-w-3xl" : "md:max-w-lg"} rounded-t-xl`}
      >
        <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <h2 id={titleId} className="font-display text-xl font-semibold">
            {title}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className="flex h-11 w-11 items-center justify-center rounded-lg text-muted hover:bg-ink/8 hover:text-ink">
            <Icon name="close" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-4">{children}</div>
        {footer && <div className="safe-bottom border-t border-line bg-card px-4 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function Stepper({ value, onChange, min = 0, label }: { value: number; onChange: (n: number) => void; min?: number; label: string }) {
  const btn = "flex h-11 w-11 items-center justify-center bg-raised text-ink hover:bg-ink/10";
  return (
    <div className="flex items-stretch overflow-hidden rounded-lg border-2 border-line-strong" role="group" aria-label={label}>
      <button type="button" aria-label={`Decrease ${label}`} onClick={() => onChange(Math.max(min, value - 1))} className={btn}>
        <Icon name="minus" />
      </button>
      <input
        aria-label={label}
        inputMode="numeric"
        className="tabular h-11 w-14 border-x-2 border-line-strong bg-paper text-center text-lg font-bold focus:outline-none"
        value={value}
        onChange={(e) => {
          const n = parseInt(e.target.value.replace(/\D/g, "") || "0", 10);
          onChange(Math.max(min, Math.min(n, 99999)));
        }}
      />
      <button type="button" aria-label={`Increase ${label}`} onClick={() => onChange(value + 1)} className={btn}>
        <Icon name="plus" />
      </button>
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-1 rounded-lg border-2 border-line-strong bg-card p-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`min-h-10 flex-1 rounded-md px-3 text-sm font-semibold ${value === o.value ? "bg-ink text-paper" : "text-muted hover:bg-ink/8 hover:text-ink"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-xl border border-line bg-card p-4 ${className}`}>{children}</div>;
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "warn" | "danger" | "ok" | "momo" | "brand"; children: ReactNode }) {
  const tones = {
    neutral: "border-line-strong text-muted",
    warn: "border-warn/60 bg-warn-soft text-warn",
    danger: "border-danger/60 bg-danger-soft text-danger",
    ok: "border-ok/60 bg-ok-soft text-ok",
    momo: "border-momo/60 bg-momo-soft text-momo",
    brand: "border-brand/60 bg-brand-soft text-brand",
  };
  return <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-xs font-semibold ${tones[tone]}`}>{children}</span>;
}

/** Product photo from the website, with a plain pot when there is none or it cannot load. */
export function ProductPhoto({ product, width = 256, className = "" }: { product: Pick<Product, "image_url">; width?: 256 | 384 | 640; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = product.image_url;
  return (
    <span className={`flex shrink-0 items-center justify-center overflow-hidden rounded-md bg-white ${className}`}>
      {url && failed !== url ? (
        // Already resized by the shop's website and kept by the service worker, so next/image adds nothing here.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoThumb(url, width)} alt="" loading="lazy" decoding="async" className="h-full w-full object-contain" onError={() => setFailed(url)} />
      ) : (
        <Icon name="pot" className="text-line-strong" />
      )}
    </span>
  );
}

/** A name and its figure on one line. */
export function LedgerRow({ label, value, className = "" }: { label: ReactNode; value: ReactNode; className?: string }) {
  return (
    <div className={`flex items-baseline ${className}`}>
      <span className="min-w-0">{label}</span>
      <span className="min-w-4 flex-1" aria-hidden="true" />
      <span className="tabular shrink-0 text-right">{value}</span>
    </div>
  );
}

const paths: Record<string, ReactNode> = {
  pot: (
    <>
      <path d="M5 9.5h14V17a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z" />
      <path d="M2.5 12.5H5M19 12.5h2.5M7 9.5a5 3 0 0 1 10 0M12 6.5V4.5" />
    </>
  ),
  sell: (
    <>
      <path d="M3 4h2l2.4 10.2a1 1 0 0 0 1 .8h8.9a1 1 0 0 0 1-.8L20 7H6.2" />
      <circle cx="9" cy="19" r="1.5" />
      <circle cx="17" cy="19" r="1.5" />
    </>
  ),
  stock: (
    <>
      <path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z" />
      <path d="M3.5 7.5 12 12l8.5-4.5M12 12v9" />
    </>
  ),
  receipts: (
    <>
      <path d="M6 3h12v18l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4L6 21z" />
      <path d="M9 8h6M9 12h6M9 16h3" />
    </>
  ),
  shift: (
    <>
      <rect x="3" y="6" width="18" height="12" rx="1.5" />
      <circle cx="12" cy="12" r="2.5" />
      <path d="M6.5 9.5v5M17.5 9.5v5" />
    </>
  ),
  more: <path d="M4 7h16M4 12h16M4 17h16" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  chevron: <path d="m9 6 6 6-6 6" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </>
  ),
  star: <path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z" />,
};

export type IconName = keyof typeof paths;

export function Icon({ name, size = 22, className = "" }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`shrink-0 ${className}`}>
      {paths[name]}
    </svg>
  );
}
