/** Truncate text to a character budget, marking that truncation happened. */
export function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean; originalLength: number } {
  if (text.length <= maxChars) {
    return { text, truncated: false, originalLength: text.length };
  }
  return {
    text: `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} more characters]`,
    truncated: true,
    originalLength: text.length,
  };
}

/** Clamp a number into [min, max], falling back when it is not finite. */
export function clampNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
