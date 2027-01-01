// input: Raw CLI flag values, labels, allowed value sets, or SHA-256 hex strings.
// output: Validated primitive values or thrown validation errors.
// pos: Shared CLI flag parsing and SHA-256 format validation helpers for scripts/.

export function isSha256(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function required(value, label, ErrorClass = Error) {
  if (!value) throw new ErrorClass(`${label} is required`);
  return value;
}

export function positiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

export function nonNegativeInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${label} must be a non-negative integer`);
  return parsed;
}

export function enumValue(value, label, allowed) {
  if (!allowed.has(value)) throw new Error(`${label} must be one of ${[...allowed].join(", ")}`);
  return value;
}
