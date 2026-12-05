/** All money is carried as integer minor units (cents). Never use floats for arithmetic. */
export function formatMoney(minor: number | null | undefined, currency = 'USD'): string {
  if (minor == null) return 'Not available';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 100);
}

/** Parses a user-entered decimal amount ("1,299.5") into minor units without floating-point rounding. */
export function parseMoney(input: string): number | null {
  const match = /^\s*\$?\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?\s*$/.exec(input);
  if (!match) return null;
  const whole = Number(match[1]!.replaceAll(',', ''));
  const fraction = Number((match[2] ?? '').padEnd(2, '0'));
  const minor = whole * 100 + fraction;
  return Number.isSafeInteger(minor) ? minor : null;
}
