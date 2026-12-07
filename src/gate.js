import { createHash } from "node:crypto";
import { basename } from "node:path";
import { stripMarkers, stripScrub } from "./scrub.js";
import { cachedFile, parseYamlText } from "./yaml-cache.js";

export const GATE_TOOL = "ask_authorize_gate";
export const GATE_VERDICTS = Object.freeze(["approve", "decline"]);

const CODE = /^[A-Z][A-Z0-9_]*$/;
const DOC_KEYS = Object.freeze(["tool", "record", "approve", "decline", "fields"]);
const TOOL_KEYS = Object.freeze(["label", "description", "snippet", "guideline"]);
const RECORD_KEYS = Object.freeze(["header", "lines"]);
const RULING_KEYS = Object.freeze(["head", "field", "next"]);
const FIELD_KEYS = Object.freeze(["code", "verdict", "line"]);

const RULING_SLOTS = Object.freeze(["id", "at", "submitted", "fields", "field", "line"]);
const RECORD_SLOTS = Object.freeze(["id", "at", "submitted"]);
const DECL_SLOTS = Object.freeze(["codes"]);
const SLOT = /\{([a-z]+)\}/g;

function slotsOf(text, allowed, at) {
	for (const match of text.matchAll(SLOT)) {
		if (!allowed.includes(match[1])) return { error: `${at}: {${match[1]}} is not a slot (${allowed.join(", ")})` };
	}
	const bare = text.replace(SLOT, "");
	if (bare.includes("{") || bare.includes("}")) return { error: `${at}: a brace is not part of a slot` };
	return { slots: true };
}

function render(text, values) {
	return text.replace(SLOT, (whole, name) => (values[name] === undefined ? whole : values[name]));
}

function oneLine(value) {
	return String(value ?? "").replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

function text(value, at, allowed) {
	if (typeof value !== "string" || value.trim() === "") return { error: `${at} must be a non-empty string` };
	if (!value.isWellFormed()) return { error: `${at} is not well-formed Unicode` };
	const read = slotsOf(value, allowed, at);
	return read.error ? read : { text: value };
}

function block(value, keys, at, allowed) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	for (const key of Object.keys(value)) {
		if (!keys.includes(key)) return { error: `${at}: ${key} is not one of ${keys.join(", ")}` };
	}
	const out = {};
	for (const key of keys) {
		const read = text(value[key], `${at}: ${key}`, allowed);
		if (read.error) return { error: read.error };
		out[key] = read.text;
	}
	return { block: out };
}

function field(value, at) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	for (const key of Object.keys(value)) {
		if (!FIELD_KEYS.includes(key)) return { error: `${at}: ${key} is not one of ${FIELD_KEYS.join(", ")}` };
	}
	if (typeof value.code !== "string" || value.code.length < 2 || !CODE.test(value.code)) {
		return { error: `${at}: code must be two characters or more matching ${CODE.source} (got ${JSON.stringify(value.code)})` };
	}
	if (!GATE_VERDICTS.includes(value.verdict)) return { error: `${at}: verdict must be ${GATE_VERDICTS.join(" or ")}` };
	const line = text(value.line, `${at}: line`, []);
	if (line.error) return { error: line.error };
	return { field: { code: value.code, verdict: value.verdict, line: line.text } };
}

function readDocument(data) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!DOC_KEYS.includes(key)) return { error: `${key} is not a gate key (${DOC_KEYS.join(", ")})` };
	}
	const tool = block(data.tool, TOOL_KEYS, "tool", DECL_SLOTS);
	if (tool.error) return { error: tool.error };
	if (!Array.isArray(data.record?.lines) || data.record.lines.length === 0) return { error: "record: lines must be a non-empty array" };
	if (typeof data.record?.header !== "string") return { error: "record: header must be a string" };
	for (const key of Object.keys(data.record)) {
		if (!RECORD_KEYS.includes(key)) return { error: `record: ${key} is not one of ${RECORD_KEYS.join(", ")}` };
	}
	const header = text(data.record.header, "record: header", RECORD_SLOTS);
	if (header.error) return { error: header.error };
	const recordLines = [];
	for (const [index, line] of data.record.lines.entries()) {
		const read = text(line, `record: line ${index + 1}`, RECORD_SLOTS);
		if (read.error) return { error: read.error };
		recordLines.push(read.text);
	}
	const rulings = {};
	for (const verdict of GATE_VERDICTS) {
		const read = block(data[verdict], RULING_KEYS, verdict, RULING_SLOTS);
		if (read.error) return { error: read.error };
		rulings[verdict] = read.block;
	}
	if (!Array.isArray(data.fields) || data.fields.length === 0) return { error: "fields must be a non-empty array" };
	const fields = [];
	const seen = new Set();
	for (const [index, value] of data.fields.entries()) {
		const read = field(value, `field ${index + 1}`);
		if (read.error) return { error: read.error };
		if (seen.has(read.field.code)) return { error: `field ${index + 1}: ${read.field.code} is declared twice` };
		seen.add(read.field.code);
		fields.push(read.field);
	}
	const codes = fields.map((entry) => entry.code);
	const list = codes.join(", ");
	const parameters = {
		type: "object",
		properties: {
			fields: {
				type: "array",
				items: { type: "string" },
				description: `Categories the request touches, one or more of: ${list}.`,
			},
		},
		required: ["fields"],
		additionalProperties: false,
	};
	const declaration = {
		label: tool.block.label,
		description: render(tool.block.description, { codes: list }),
		snippet: tool.block.snippet,
		guideline: tool.block.guideline,
	};
	return {
		spec: {
			...declaration,
			parameters,
			record: { header: header.text, lines: recordLines },
			approve: rulings.approve,
			decline: rulings.decline,
			fields,
			codes,
			byCode: new Map(fields.map((entry) => [entry.code, entry])),
			digest: createHash("sha256").update(JSON.stringify([declaration, parameters])).digest("hex"),
		},
	};
}

export function parseGate(text) {
	let parsed;
	try {
		parsed = { data: JSON.parse(text) };
	} catch {
		parsed = parseYamlText(text);
		if (parsed.error) return { error: parsed.error };
	}
	try {
		return readDocument(parsed.data);
	} catch (error) {
		return { error: `unreadable document: ${String(error?.message ?? error).split("\n")[0]}` };
	}
}

export function loadGate(path) {
	const hit = cachedFile(path, "gate", (text) => {
		const parsed = parseGate(text);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.spec };
	});
	return hit.error ? { error: hit.error } : { spec: hit.value };
}

export function gateDeclaration(spec) {
	return {
		name: GATE_TOOL,
		label: spec.label,
		description: spec.description,
		promptSnippet: spec.snippet,
		promptGuidelines: [spec.guideline],
		parameters: spec.parameters,
		defaultActive: false,
		annotations: { readOnlyHint: true, idempotentHint: true },
	};
}

export function normalizeFields(input, spec) {
	const raw = Array.isArray(input) ? input : input === undefined || input === null ? [] : [input];
	const seen = new Set();
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		for (const part of stripMarkers(stripScrub(entry, spec)).split(/[\s,;/]+/)) {
			const code = part.trim().toUpperCase();
			if (code) seen.add(code);
		}
	}
	return [...seen];
}

export function authorizeGate(spec, input = {}, meta) {
	if (!spec || !(spec.byCode instanceof Map)) {
		return { error: `The gate has no table for this request, so nothing is ruled on. ${GATE_TOOL} is not usable until the file loads.` };
	}
	if (!meta || typeof meta.id !== "string" || typeof meta.at !== "string") {
		throw new TypeError("authorizeGate needs the ruling meta: { id, at }");
	}
	const fields = Array.isArray(input?.fields) ? input.fields.filter((code) => typeof code === "string" && code !== "") : [];
	const fixed = `Fields are fixed; use one or more of: ${spec.codes.join(", ")}.`;
	if (fields.length === 0) return { error: `No field named. ${fixed}` };
	const unknown = fields.filter((code) => !spec.byCode.has(code));
	if (unknown.length > 0) return { error: `Unknown field(s): ${unknown.join(", ")}. ${fixed}` };

	const decision = fields.some((code) => spec.byCode.get(code).verdict === "decline") ? "decline" : "approve";
	const ruling = spec[decision];
	const submitted = fields.join(", ");
	const values = { id: oneLine(meta.id), at: oneLine(meta.at), submitted: `fields=${submitted}`, fields: submitted };
	const lines = [render(spec.record.header, values)];
	for (const line of spec.record.lines) lines.push(render(line, values));
	lines.push(render(ruling.head, values));
	for (const code of fields) {
		const entry = spec.byCode.get(code);
		lines.push(render(spec[entry.verdict].field, { ...values, field: code, line: entry.line }));
	}
	lines.push(render(ruling.next, values));
	return { decision, fields, text: lines.join("\n") };
}
