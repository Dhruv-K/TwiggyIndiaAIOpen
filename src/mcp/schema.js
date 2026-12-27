/** Minimal JSON-Schema validator (subset we use). Strict: unknown keys are errors when additionalProperties:false. */
export function validate(schema, v, path = '$') {
  const errs = [];
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : null;
  const typeOf = (x) =>
    x === null
      ? 'null'
      : Array.isArray(x)
        ? 'array'
        : Number.isInteger(x)
          ? 'integer'
          : typeof x === 'number'
            ? Number.isFinite(x)
              ? 'number'
              : 'nan'
            : typeof x;
  const t = typeOf(v);
  if (types && !types.some((x) => x === t || (x === 'number' && t === 'integer')))
    return [`${path}: expected ${types.join('|')}, got ${t}`];
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  if (typeof v === 'string') {
    if (schema.minLength !== undefined && v.length < schema.minLength) errs.push(`${path}: too short`);
    if (schema.maxLength !== undefined && v.length > schema.maxLength) errs.push(`${path}: too long`);
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) errs.push(`${path}: bad format`);
  }
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum)
      errs.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum)
      errs.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (Array.isArray(v) && schema.items)
    v.forEach((x, i) => errs.push(...validate(schema.items, x, `${path}[${i}]`)));
  if (t === 'object') {
    for (const k of schema.required ?? []) if (!Object.hasOwn(v, k)) errs.push(`${path}.${k}: required`);
    for (const [k, val] of Object.entries(v)) {
      if (schema.properties && Object.hasOwn(schema.properties, k))
        errs.push(...validate(schema.properties[k], val, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unknown argument`);
    }
  }
  return errs;
}
