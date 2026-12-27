import { isJsonObject, type JsonObject } from "./json.ts";
import type { Json } from "./types.ts";

/**
 * Why a value does not follow a JSON schema, or null when it does. Knows the
 * parts of JSON Schema the engine's own requests use: `type`, `enum`,
 * `properties`, `required`, `additionalProperties: false` and `items`.
 */
export function schemaProblem(value: Json, schema: JsonObject, at = "answer"): string | null {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `${at} must be one of ${JSON.stringify(schema.enum)}.`;
  if (typeof schema.type === "string") {
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    const fits = schema.type === "integer" ? Number.isInteger(value) : type === schema.type;
    if (!fits) return `${at} must be ${schema.type}, not ${type}.`;
  }
  if (Array.isArray(value)) {
    if (!isJsonObject(schema.items)) return null;
    for (const [i, item] of value.entries()) {
      const problem = schemaProblem(item, schema.items, `${at}[${i}]`);
      if (problem) return problem;
    }
    return null;
  }
  if (!isJsonObject(value)) return null;
  const properties = isJsonObject(schema.properties) ? schema.properties : {};
  const missing = Array.isArray(schema.required) ? schema.required.find((name) => typeof name === "string" && !Object.hasOwn(value, name)) : undefined;
  if (missing !== undefined) return `${at}.${missing as string} is missing.`;
  for (const [name, inner] of Object.entries(value)) {
    const part = Object.hasOwn(properties, name) ? properties[name] : undefined;
    if (part === undefined) {
      if (schema.additionalProperties === false) return `${at}.${name} is not in the schema.`;
      continue;
    }
    const problem = isJsonObject(part) ? schemaProblem(inner, part, `${at}.${name}`) : null;
    if (problem) return problem;
  }
  return null;
}
