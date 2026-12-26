// Small helpers for validating JSON request bodies. They throw ApiError("bad_request", ...) with a field name.
import { isRole, type Role } from "../../../shared/protocol.ts";
import { badRequest } from "../errors.ts";
import { cleanText } from "../util/text.ts";

export type JsonObject = Record<string, unknown>;

export function hasField(body: JsonObject, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

export function reqString(body: JsonObject, key: string, maxLength: number): string {
	const value = body[key];
	if (typeof value !== "string" || value.length === 0 || value.length > maxLength) throw badRequest(`${key} must be a string of 1 to ${maxLength} characters`);
	return value;
}

export function optString(body: JsonObject, key: string, maxLength: number): string | undefined {
	if (!hasField(body, key)) return undefined;
	return reqString(body, key, maxLength);
}

/** A short display name. */
export function reqName(body: JsonObject, key: string, maxLength: number): string {
	const text = cleanText(body[key], maxLength);
	if (text === null) throw badRequest(`${key} must be 1 to ${maxLength} characters of plain text`);
	return text;
}

export function optBool(body: JsonObject, key: string): boolean | undefined {
	if (!hasField(body, key)) return undefined;
	if (typeof body[key] !== "boolean") throw badRequest(`${key} must be true or false`);
	return body[key] as boolean;
}

export function optInt(body: JsonObject, key: string, min: number, max: number): number | undefined {
	if (!hasField(body, key)) return undefined;
	const value = body[key];
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw badRequest(`${key} must be an integer from ${min} to ${max}`);
	return value;
}

export function reqRole(body: JsonObject, key: string, allowed: readonly Role[]): Role {
	const value = body[key];
	if (!isRole(value) || !allowed.includes(value)) throw badRequest(`${key} must be one of: ${allowed.join(", ")}`);
	return value;
}
