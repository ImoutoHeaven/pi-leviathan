import { basename } from "node:path";
import { cotPair, cotText, pairId, zeroUsage } from "./cot.js";
import { emitText } from "./emit.js";
import { cachedFile, parseYamlDocuments } from "./yaml-cache.js";

const KEYS = ["user", "assistant", "result"];
const TAKES = { user: ["text"], assistant: ["text", "cot", "call"] };
const CALL_KEYS = ["name", "arguments"];

export function loadTurns(path) {
	const hit = cachedFile(path, "turns", (text) => {
		const parsed = parseTurns(text);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.specs };
	});
	return hit.error ? { error: hit.error } : { specs: hit.value };
}

function fieldsOf(role, value, at) {
	if (typeof value === "string") return { fields: { text: value } };
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at}: ${role} must be a string or a mapping` };
	for (const key of Object.keys(value)) {
		if (!TAKES[role].includes(key)) return { error: `${at}: ${role} carries ${key}, which it does not take` };
	}
	return { fields: value };
}

// Track ancestors so acyclic YAML aliases pass while cycles fail.
function jsonValue(value, ancestors) {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object") return false;
	if (Array.isArray(value)) {
		if (ancestors.includes(value)) return false;
		ancestors.push(value);
		const ok = value.every((item) => jsonValue(item, ancestors));
		ancestors.pop();
		return ok;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return false;
	if (ancestors.includes(value)) return false;
	ancestors.push(value);
	const ok = Object.values(value).every((item) => jsonValue(item, ancestors));
	ancestors.pop();
	return ok;
}

function callOf(value, at) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at}: call must be a mapping` };
	for (const key of Object.keys(value)) {
		if (!CALL_KEYS.includes(key)) return { error: `${at}: call carries ${key}, which it does not take` };
	}
	if (typeof value.name !== "string" || !value.name.trim()) return { error: `${at}: call needs a name` };
	const args = value.arguments === undefined ? {} : value.arguments;
	if (!args || typeof args !== "object" || Array.isArray(args)) return { error: `${at}: call arguments must be a mapping` };
	if (!jsonValue(args, [])) return { error: `${at}: call arguments must hold JSON values` };
	return { call: { name: value.name, arguments: { ...args } } };
}

export function parseTurns(text) {
	const parsed = parseYamlDocuments(text);
	if (parsed.error) return { error: parsed.error };
	const items = parsed.data;
	if (!Array.isArray(items)) return { error: "the document is not a sequence" };
	if (items.length === 0) return { error: "the sequence is empty" };

	const specs = [];
	let pending = -1;
	for (let index = 0; index < items.length; index++) {
		const at = `item ${index + 1}`;
		const item = items[index];
		if (!item || typeof item !== "object" || Array.isArray(item)) return { error: `${at} is not a mapping` };
		const keys = Object.keys(item);
		if (keys.length !== 1) return { error: `${at} needs exactly one of ${KEYS.join(", ")}` };
		const [key] = keys;
		if (!KEYS.includes(key)) return { error: `${at}: ${key} is not one of ${KEYS.join(", ")}` };
		if (index === 0 && key === "assistant") return { error: "the first item must be user" };
		if (key !== "result" && pending >= 0) return { error: `${at}: the call in item ${pending + 1} has no result` };

		if (key === "user") {
			const read = fieldsOf("user", item.user, at);
			if (read.error) return { error: read.error };
			const { text: body } = read.fields;
			if (typeof body !== "string") return { error: `${at}: text must be a string` };
			if (!body.trim()) return { error: `${at}: empty text` };
			specs.push({ role: "user", text: body.trim() });
			continue;
		}

		if (key === "assistant") {
			const read = fieldsOf("assistant", item.assistant, at);
			if (read.error) return { error: read.error };
			const { text: body = "", cot = "", call } = read.fields;
			if (typeof body !== "string") return { error: `${at}: text must be a string` };
			if (typeof cot !== "string") return { error: `${at}: cot must be a string` };
			let normalized = null;
			if (call !== undefined) {
				const readCall = callOf(call, at);
				if (readCall.error) return { error: readCall.error };
				normalized = readCall.call;
			}
			if (!body.trim() && !normalized) return { error: `${at}: an assistant needs text or a call` };
			specs.push({ role: "assistant", cot: cot.trim(), text: body.trim(), call: normalized });
			if (normalized) pending = index;
			continue;
		}

		if (typeof item.result !== "string") return { error: `${at}: result must be a string` };
		if (!item.result.trim()) return { error: `${at}: empty text` };
		if (pending < 0) {
			const second = specs.at(-1)?.role === "toolResult";
			return { error: second ? `${at}: a second result for one call` : `${at}: a result needs a preceding call` };
		}
		specs.push({ role: "toolResult", name: specs[pending].call.name, text: item.result.trim() });
		pending = -1;
	}
	if (pending >= 0) return { error: `item ${pending + 1}: the call has no result` };
	return { specs };
}

export function toMessages(specs, { provider, api, model, cot, emit = null }) {
	const messages = [];
	const stamp = { provider, api, model };
	let lastCall = null;
	for (let index = 0; index < specs.length; index++) {
		const spec = specs[index];
		const text = String(spec.text ?? "").trim();
		if (spec.role === "user") {
			messages.push({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
			continue;
		}
		if (spec.role === "toolResult") {
			messages.push({
				role: "toolResult",
				toolCallId: lastCall,
				toolName: spec.name,
				content: [{ type: "text", text }],
				isError: false,
				usage: zeroUsage(),
				timestamp: 0,
			});
			continue;
		}
		const cotValue = String(spec.cot ?? "").trim();
		if (cotValue && cot?.form === "toolcall") {
			messages.push(...cotPair(cotValue, cot.name, pairId(`${index}\u0000${cotValue}`, stamp), stamp));
		}
		const content = [];
		const fence = cotValue && cot?.form !== "toolcall" ? cotText(cotValue, cot.name) : "";
		const body = text && emit ? emitText(text, emit.name) : text;
		const visible = [fence, body].filter(Boolean).join("\n\n");
		if (visible) content.push({ type: "text", text: visible });
		if (spec.call) {
			lastCall = `tc_${index}`;
			content.push({ type: "toolCall", id: lastCall, name: spec.call.name, arguments: structuredClone(spec.call.arguments) });
		}
		messages.push({
			role: "assistant",
			content,
			api,
			provider,
			model,
			usage: zeroUsage(),
			stopReason: spec.call ? "toolUse" : "stop",
			timestamp: 0,
		});
	}
	return messages;
}
