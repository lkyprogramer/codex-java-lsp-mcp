// input: Numeric sample arrays, quantile fractions in (0, 1], and optional sort/empty-value flags.
// output: Nearest-rank quantile values without mutating caller arrays.
// pos: Shared quantile math helpers for benchmark and verification scripts.

export function nearestRank(values, fraction, { sorted = false, emptyValue = undefined } = {}) {
  if (!Array.isArray(values) || values.length === 0) return emptyValue;
  const ordered = sorted ? values : [...values].sort((left, right) => left - right);
  const index = Math.min(ordered.length - 1, Math.max(0, Math.ceil(ordered.length * fraction) - 1));
  return ordered[index];
}
