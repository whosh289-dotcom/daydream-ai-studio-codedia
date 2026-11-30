const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EXACT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when a value is an internal cloud id rather than a human dataset name. */
export function isDatasetId(value) {
  return EXACT_UUID_PATTERN.test(String(value ?? '').trim());
}

/** Replace internal ids inside text using the caller's friendly naming function. */
export function redactDatasetIds(value, labelFor = () => 'Dataset') {
  return String(value ?? '').replace(UUID_PATTERN, (id) => labelFor(id));
}

/** Recursively replace ids in nested tool-trace or report payloads. */
export function sanitizeForDisplay(value, labelFor = () => 'Dataset') {
  if (typeof value === 'string') return redactDatasetIds(value, labelFor);
  if (Array.isArray(value)) return value.map((item) => sanitizeForDisplay(item, labelFor));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeForDisplay(item, labelFor)]),
    );
  }
  return value;
}

/** Human-readable text for details that would otherwise be a raw JSON dump. */
export function displayText(value, labelFor = () => 'Dataset') {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return redactDatasetIds(value, labelFor);
  return JSON.stringify(sanitizeForDisplay(value, labelFor), null, 2);
}
