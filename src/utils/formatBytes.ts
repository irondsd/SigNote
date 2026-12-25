const UNITS = ['KB', 'MB', 'GB', 'TB'];

/** `900 B`, `1.5 KB`, `23 MB`: one decimal until there are two digits before it. */
export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  let amount = value / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < UNITS.length - 1) {
    amount /= 1024;
    unit++;
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${UNITS[unit]}`;
}
