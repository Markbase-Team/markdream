import type { Json } from "./types.ts";

export type JsonObject = { [key: string]: Json };

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string field, trimmed; empty when missing or not a string. */
export function textField(value: Json | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}
