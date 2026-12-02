const ARABIC_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

function normalizeDigits(str: string): string {
  return str.trim().replace(/[٠-٩۰-۹]/g, (c) => ARABIC_DIGITS[c] ?? c);
}

/**
 * Natural human-friendly comparison supporting Western (0-9) and Arabic-Indic (٠-٩)
 * digits so names/numbers sort in true numeric order:
 *   "طاولة 1" < "طاولة 2" < ... < "طاولة 9" < "طاولة 10" < "طاولة 11" < "طاولة 20"
 *   "جهاز 1" < "جهاز 2" < ... < "جهاز 10" < "جهاز 11"
 *   "PC-1" < "PC-2" < "PC-10" < "PC-11"
 */
export function naturalCompare(a: string | null | undefined, b: string | null | undefined): number {
  const sa = normalizeDigits(String(a ?? ''));
  const sb = normalizeDigits(String(b ?? ''));
  if (sa === sb) return 0;

  const partsA = sa.split(/(\d+)/).map((p) => p.trim()).filter(Boolean);
  const partsB = sb.split(/(\d+)/).map((p) => p.trim()).filter(Boolean);
  const len = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < len; i++) {
    const pa = partsA[i] ?? '';
    const pb = partsB[i] ?? '';
    if (pa === pb) continue;
    if (!pa) return -1;
    if (!pb) return 1;

    const isNumA = /^\d+$/.test(pa);
    const isNumB = /^\d+$/.test(pb);
    if (isNumA && isNumB) {
      const diff = Number(pa) - Number(pb);
      if (diff !== 0) return diff;
      if (pa.length !== pb.length) return pa.length - pb.length;
    } else {
      const cmp = pa.localeCompare(pb, 'ar', { sensitivity: 'base' });
      if (cmp !== 0) return cmp;
    }
  }

  return sa.localeCompare(sb, 'ar');
}
