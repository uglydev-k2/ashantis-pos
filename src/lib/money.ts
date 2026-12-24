/** Money is always integer pesewas (GH₵1.00 = 100 pesewas). */

export function formatGHS(pesewas: number | null | undefined): string {
  if (pesewas === null || pesewas === undefined || Number.isNaN(pesewas)) return "GH₵—";
  const sign = pesewas < 0 ? "−" : "";
  const abs = Math.abs(Math.round(pesewas));
  const cedis = Math.floor(abs / 100);
  const p = (abs % 100).toString().padStart(2, "0");
  return `${sign}GH₵${cedis.toLocaleString("en-GH")}.${p}`;
}

/** Plain "12.00" (no symbol) for inputs. */
export function toCedisInput(pesewas: number): string {
  return (pesewas / 100).toFixed(2);
}

/**
 * Parse a cedi amount typed by a person ("12", "12.5", "12.50", "1,200.00") into pesewas.
 * Returns null for anything that is not a valid non-negative amount with at most 2 decimals.
 */
export function parseCedis(input: string): number | null {
  const s = input.replace(/[,\s]/g, "").replace(/^GH₵/i, "").replace(/^GHS/i, "");
  if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const value = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isSafeInteger(value) ? value : null;
}

/** Suggested tender amounts for quick cash entry: exact, then round notes above the total. */
export function quickTenders(total: number): number[] {
  const notes = [100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  const out = new Set<number>([total]);
  for (const n of notes) {
    const v = Math.ceil(total / n) * n;
    if (v > total) out.add(v);
    if (out.size >= 5) break;
  }
  return [...out].sort((a, b) => a - b);
}
