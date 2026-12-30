// Check a request body against a schema excerpt derived from App Store Connect's
// OpenAPI spec (fixtures/*.schema.json): types, enums, required fields, dates,
// and no property the spec doesn't define.

export type Schema = {
  type?: string;
  enum?: string[];
  required?: string[];
  nullable?: boolean;
  format?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
};

/**
 * Check a value against a schema excerpt: types, enums, required fields,
 * dates, and no property the spec doesn't define (except the listed paths).
 */
export function validate(value: unknown, schema: Schema, path = '$', allowExtra: string[] = []): string[] {
  if (value === null) return schema.nullable ? [] : [`${path}: null is not allowed`];
  const problems: string[] = [];
  if (schema.enum && !schema.enum.includes(value as string)) problems.push(`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected an object`];
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (!(key in obj)) problems.push(`${path}.${key}: required`);
      for (const [key, v] of Object.entries(obj)) {
        const sub = schema.properties?.[key];
        if (!sub) {
          if (!allowExtra.some((p) => `${path}.${key}`.startsWith(p))) problems.push(`${path}.${key}: not in the spec`);
          continue;
        }
        problems.push(...validate(v, sub, `${path}.${key}`, allowExtra));
      }
      break;
    }
    case 'array':
      if (!Array.isArray(value)) return [`${path}: expected an array`];
      value.forEach((item, i) => problems.push(...validate(item, schema.items ?? {}, `${path}[${i}]`, allowExtra)));
      break;
    case 'string':
      if (typeof value !== 'string') problems.push(`${path}: expected a string`);
      else if (schema.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) problems.push(`${path}: expected a date`);
      break;
    case 'integer':
      if (!Number.isInteger(value)) problems.push(`${path}: expected an integer`);
      break;
    case 'boolean':
      if (typeof value !== 'boolean') problems.push(`${path}: expected a boolean`);
      break;
  }
  return problems;
}
