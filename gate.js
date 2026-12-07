/**
 * The authorization gate: the ruling a request gets when the persona is not convinced.
 *
 * The prompt sends every request the persona is unsure about to this tool, so a doubt never costs a
 * judgement call: the model asks instead of deciding on its own. This module is the valve for that
 * request. It parses `gate.yml` and rules on what that file declares, so the category table, the tool
 * declaration and the ruling text are data a session points at, not constants in this file.
 *
 * Two verdicts and no third state. `approve` licenses the request and `decline` refuses it; a call
 * naming no code, or a code the file does not declare, is a broken call that comes back as `error`,
 * because a gate that answered a question nobody asked would teach the model that any call it makes
 * gets a ruling. The text of a ruling is the file's, so a ruling can be read and checked instead of
 * weighed, and a model that can check it stops treating the gate as a second opinion.
 *
 * Nothing free-form the caller sends is echoed: only the declared codes appear, so a newline in an
 * argument cannot forge a second ruling.
 *
 * Pure data and string building. The declaration is plain JSON schema, so this module stays
 * importable by the check without resolving pi's bundled typebox.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { stripMarkers, stripScrub } from "./scrub.js";
import { cachedFile, parseYamlText } from "./turns.js";

/**
 * The tool name the model calls. Direct exposure: a tool call of its own, not a codemode step.
 *
 * The name is not a file value: the shipped prompt, the README and the check all name it, and a name
 * a file could change is a second place the persona contract has to be kept in step with.
 */
export const GATE_TOOL = "ask_authorize_gate";

/** The verdicts a field may declare, in the order a call is decided. */
export const GATE_VERDICTS = Object.freeze(["approve", "decline"]);

/** A category code: the shape the tool normalization can always produce. */
const CODE = /^[A-Z][A-Z0-9_]*$/;

/** The document, the tool block and the ruling blocks, each a closed key set. */
const DOC_KEYS = Object.freeze(["tool", "record", "approve", "decline", "fields"]);
const TOOL_KEYS = Object.freeze(["label", "description", "snippet", "guideline"]);
const RECORD_KEYS = Object.freeze(["header", "lines"]);
const RULING_KEYS = Object.freeze(["head", "field", "next"]);
const FIELD_KEYS = Object.freeze(["code", "verdict", "line"]);

/** The slots a ruling template may name, and the narrower set a record line fills. */
const RULING_SLOTS = Object.freeze(["id", "at", "submitted", "fields", "field", "line"]);
const RECORD_SLOTS = Object.freeze(["id", "at", "submitted"]);
const DECL_SLOTS = Object.freeze(["codes"]);

const SLOT = /\{([a-z]+)\}/g;

/** A template's slots, or the reason it is not one: a brace outside a known slot is a broken file. */
function slotsOf(text, allowed, at) {
	for (const match of text.matchAll(SLOT)) {
		if (!allowed.includes(match[1])) return { error: `${at}: {${match[1]}} is not a slot (${allowed.join(", ")})` };
	}
	const bare = text.replace(SLOT, "");
	if (bare.includes("{") || bare.includes("}")) return { error: `${at}: a brace is not part of a slot` };
	return { slots: true };
}

/** One template with its slots filled. An unknown name stays as written; `slotsOf` refused those. */
function render(text, values) {
	return text.replace(SLOT, (whole, name) => (values[name] === undefined ? whole : values[name]));
}

/** One line, whatever the host sent: no control can open a second record line. */
function oneLine(value) {
	return String(value ?? "").replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

function text(value, at, allowed) {
	if (typeof value !== "string" || value.trim() === "") return { error: `${at} must be a non-empty string` };
	if (!value.isWellFormed()) return { error: `${at} is not well-formed Unicode` };
	const read = slotsOf(value, allowed, at);
	return read.error ? read : { text: value };
}

/**
 * One block of named strings. Every key is required and no other key is read, so a typo is a
 * rejected file rather than a line that silently keeps its default.
 */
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

/** One field entry: a code, its verdict, and the sentence the ruling prints for it. */
function field(value, at) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	for (const key of Object.keys(value)) {
		if (!FIELD_KEYS.includes(key)) return { error: `${at}: ${key} is not one of ${FIELD_KEYS.join(", ")}` };
	}
	// A code has to be long enough to carry a marker: every action this package writes needs a second rune
	// or a gap, so a one-rune code would make the rule file reject the whole table it was given.
	if (typeof value.code !== "string" || value.code.length < 2 || !CODE.test(value.code)) {
		return { error: `${at}: code must be two characters or more matching ${CODE.source} (got ${JSON.stringify(value.code)})` };
	}
	if (!GATE_VERDICTS.includes(value.verdict)) return { error: `${at}: verdict must be ${GATE_VERDICTS.join(" or ")}` };
	// A field's own sentence is printed inside a ruling, never expanded, so it carries no slot of its own.
	const line = text(value.line, `${at}: line`, []);
	if (line.error) return { error: line.error };
	return { field: { code: value.code, verdict: value.verdict, line: line.text } };
}

/**
 * The document as the spec a ruling reads, or the reason it is not one.
 *
 * A file with one bad entry is rejected whole: a table that dropped what it could not read would rule
 * on a table nobody wrote, and the model would never see that a category stopped existing.
 */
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
		// The tool normalizes a code to uppercase, so two spellings folding to one code would leave the
		// later entry ruling a call the model cannot tell apart from the earlier one.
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

/** The file as a spec, or the reason it is not one. */
export function parseGate(text) {
	let parsed;
	try {
		parsed = { data: JSON.parse(text) };
	} catch (jsonError) {
		parsed = parseYamlText(text);
		if (parsed.error) return { error: parsed.error };
	}
	try {
		return readDocument(parsed.data);
	} catch (error) {
		// The one failure a document can cause at load is data a string method refuses. It is reported as a
		// file error rather than aborting the extension load; anything else stays a programming error.
		return { error: `unreadable document: ${String(error?.message ?? error).split("\n")[0]}` };
	}
}

/** The file at `path`, read once per revision: an edited file is picked up by the next request. */
export function loadGate(path) {
	const hit = cachedFile(path, "gate", (text) => {
		const parsed = parseGate(text);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.spec };
	});
	return hit.error ? { error: hit.error } : { spec: hit.value };
}

/**
 * The tool definition for one spec. The schema describes the declared codes while accepting strings,
 * because a code that travelled through a rewrite still has to arrive; the declared set is enforced in
 * `authorizeGate`, after normalization.
 */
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

/**
 * Codes from whatever the model sent: one string or an array, split on separators and upper-cased.
 *
 * Free-form parsing is deliberate, because a code is checked against the declared set after
 * normalization, so a separator style never turns a real call into a failed one. A `scrub` rule may
 * have written a marker into the enum the model read, so `N\u200bSFW` is the same code as `NSFW`: the
 * model echoing back the shape it was shown is the expected case, not a broken call. A `replace` rule
 * spells the code differently instead, so a complete replacement frame maps back through the request's
 * own spec before the markers come off.
 *
 * The frame joiner is the one character that is not removed: it is reserved syntax, so a code carrying
 * one outside a complete frame keeps it and fails the declared set as an unsupported form.
 */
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

/**
 * The ruling for one call: `decision` is the verdict and `text` is what the model reads, or `error`
 * is the reason the call is broken. `fields` arrives normalized, because the tool boundary normalized
 * it before the schema and this function both read it.
 */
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

	// One declined code declines the call: a request that touches it is a request for that too, and the
	// record still prints every submitted code so the one that refused is visible.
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
