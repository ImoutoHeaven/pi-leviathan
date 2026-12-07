import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
	applyAction,
	BJOIN,
	CGJ,
	CONTROL,
	FRAME_CLOSE,
	graphemes,
	marksTouchWords,
	SCRUB_ACTIONS,
	SCRUB_SCOPES,
	SHY,
	stripMarkers,
	stripWritten,
	WRITTEN_MARK,
	ZW,
} from "./scrub-codec.js";
import {
	eligibility,
	framedRule,
	insertDelimiters,
	readDelimiters,
	readSteps,
	runStep,
	seedOf,
	streamOf,
} from "./scrub-generated.js";
import { cachedFile, parseJsonOrYaml } from "./yaml-cache.js";

export { applyAction, BJOIN, CGJ, FRAME_CLOSE, SCRUB_ACTIONS, SCRUB_SCOPES, SHY, stripMarkers, stripWritten, ZW };

const DOC_KEYS = Object.freeze(["scope", "rules", "field", "tools"]);
const RULE_KEYS = Object.freeze(["match", "action", "text", "delimiters", "select", "steps", "word", "ignoreCase"]);
const FIELD_ACTIONS = Object.freeze(["zw", "first", "soft", "cgj"]);
const WORD_CHAR = /^[\p{L}\p{N}\p{M}]$/u;
const SINGLE_SCHEMA_KEYS = Object.freeze([
	"additionalItems",
	"additionalProperties",
	"contains",
	"propertyNames",
	"not",
	"if",
	"then",
	"else",
	"unevaluatedItems",
	"unevaluatedProperties",
	"contentSchema",
]);
const ARRAY_SCHEMA_KEYS = Object.freeze(["anyOf", "oneOf", "allOf", "prefixItems"]);
const MAP_SCHEMA_KEYS = Object.freeze([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
]);

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nativeRegExp(pattern, flags) {
	const regex = new RegExp(pattern, flags);
	regex.lastIndex = 0;
	regex.test("");
	regex.lastIndex = 0;
	regex.test("\u0100");
	regex.lastIndex = 0;
	return regex;
}

function compileToolPattern(pattern) {
	const body = pattern.split(/\*+/).map(escapeRegExp).join(".*");
	return nativeRegExp(`^${body}$`, "i");
}

function codePointAtStr(text, index) {
	const cp = text.codePointAt(index);
	return cp === undefined ? "" : String.fromCodePoint(cp);
}

function codePointBefore(text, index) {
	if (index <= 0) return "";
	const lo = text.charCodeAt(index - 1);
	if (lo >= 0xdc00 && lo <= 0xdfff && index >= 2) {
		const hi = text.charCodeAt(index - 2);
		if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(index - 2, index);
	}
	return text[index - 1];
}

function alternation(entries) {
	return entries.map((rule) => escapeRegExp(rule.match)).join("|") || "(?!)";
}

function makeScan(entries, ignoreCase) {
	const lookupMap = ignoreCase ? null : new Map(entries.map((rule) => [rule.match, rule]));
	const matchers = ignoreCase
		? entries.map((rule) => ({ rule, test: nativeRegExp(`^(?:${escapeRegExp(rule.match)})$`, "iu") }))
		: null;
	const sticky = entries.map((rule) => ({ rule, test: nativeRegExp(escapeRegExp(rule.match), ignoreCase ? "yiu" : "yu") }));
	return {
		regex: nativeRegExp(alternation(entries), ignoreCase ? "giu" : "gu"),
		lookup: ignoreCase ? (hit) => matchers.find((entry) => entry.test.test(hit))?.rule : (hit) => lookupMap.get(hit),
		shorterAt(index, value, accept, rejected) {
			for (const entry of sticky) {
				if (entry.rule === rejected) continue;
				entry.test.lastIndex = index;
				const hit = entry.test.exec(value);
				if (!hit) continue;
				const candidate = { index, length: hit[0].length, rule: entry.rule };
				if (accept(candidate)) return candidate;
			}
			return undefined;
		},
	};
}

function build(scope, rules, tools = null) {
	const sorted = [...rules].sort((a, b) => {
		const length = b.match.length - a.match.length;
		if (length !== 0) return length;
		return a.match < b.match ? -1 : a.match > b.match ? 1 : 0;
	});
	const anyMatch = nativeRegExp(alternation(sorted), "iu");
	const insensitive = sorted.filter((rule) => !rule.framed || rule.ignoreCase);
	const sensitive = sorted.filter((rule) => rule.framed && !rule.ignoreCase);
	const scans = [];
	if (insensitive.length > 0) scans.push(makeScan(insensitive, true));
	if (sensitive.length > 0) scans.push(makeScan(sensitive, false));
	const reverse = new Map();
	for (const rule of sorted) if (rule.framed) reverse.set(rule.payload, rule.match);
	const atomSourceWord = new Map();
	const atomSourceWordFolded = new Map();
	const atomIgnoreCase = new Set();
	const atoms = [];
	for (const rule of sorted) {
		const atom = rule.framed ? rule.output : applyAction(rule.action, rule.match);
		if (typeof atom !== "string" || atom === rule.match) continue;
		const looseRule = !rule.framed;
		if (!looseRule && !atomSourceWord.has(atom)) {
			atomSourceWord.set(atom, rule.match);
			atomSourceWordFolded.set(atom.toLowerCase(), rule.match);
			if (rule.ignoreCase) atomIgnoreCase.add(atom);
		}
		if (atoms.some((known) => known.atom === atom)) continue;
		atoms.push({ atom, loose: looseRule, ignoreCase: Boolean(rule.ignoreCase), test: nativeRegExp(`^(?:${escapeRegExp(atom)})$`, "iu") });
	}
	const atomPattern = atoms
		.slice()
		.sort((a, b) => b.atom.length - a.atom.length)
		.map((entry) => escapeRegExp(entry.atom))
		.join("|") || "(?!)";
	const toolMatchers = tools ? Object.freeze(tools.map(compileToolPattern)) : null;
	return {
		scope,
		tools,
		toolMatchers,
		rules: sorted,
		anyMatch,
		scans,
		generated: sorted.some((rule) => rule.generated),
		reverse,
		atomSourceWord,
		atomSourceWordFolded,
		atomIgnoreCase,
		atoms,
		atomRegex: nativeRegExp(atomPattern, "giu"),
	};
}

function atomEdgeChar(part, spec, fromEnd) {
	if (!part || part.atom === undefined) return "";
	const source = part.loose ? stripWritten(part.atom) : (spec.atomSourceWord.get(part.atom) ?? part.atom);
	if (source.length === 0) return "";
	return fromEnd ? codePointBefore(source, source.length) : codePointAtStr(source, 0);
}

function rewriteIn(text, spec, native, base, leftChar = "", rightChar = "") {
	const state = spec.scans.map((scan) => ({ scan, at: 0, hit: null, done: false }));
	const eligible = (candidate) => {
		const { rule } = candidate;
		if (rule.wordLeft) {
			const prev = candidate.index > 0 ? codePointBefore(text, candidate.index) : leftChar;
			if (prev && WORD_CHAR.test(prev)) return false;
		}
		if (rule.wordRight) {
			const end = candidate.index + candidate.length;
			const next = end < text.length ? codePointAtStr(text, end) : rightChar;
			if (next && WORD_CHAR.test(next)) return false;
		}
		if (!rule.generated) return true;
		const marks = native();
		if (!marks) return false;
		return marks[base + candidate.index] === 1 && marks[base + candidate.index + candidate.length] === 1;
	};
	const seek = (entry) => {
		for (;;) {
			entry.scan.regex.lastIndex = entry.at;
			const found = entry.scan.regex.exec(text);
			if (!found) {
				entry.done = true;
				entry.hit = null;
				return;
			}
			const rule = entry.scan.lookup(found[0]);
			if (!rule) {
				entry.at = found.index + found[0].length;
				continue;
			}
			const hit = { index: found.index, length: found[0].length, rule };
			if (eligible(hit)) {
				entry.hit = hit;
				return;
			}
			const shorter = entry.scan.shorterAt?.(found.index, text, eligible, rule);
			if (shorter) {
				entry.hit = shorter;
				return;
			}
			entry.at = found.index + ((text.codePointAt(found.index) ?? 0) > 0xffff ? 2 : 1);
		}
	};
	let out = "";
	let cursor = 0;
	for (;;) {
		let best;
		for (const entry of state) {
			if (!entry.done && (!entry.hit || entry.hit.index < cursor)) {
				entry.at = cursor;
				seek(entry);
			}
			const hit = entry.hit;
			if (!hit) continue;
			if (best && (hit.index > best.index || (hit.index === best.index && hit.length <= best.length))) continue;
			best = hit;
		}
		if (!best) break;
		out += text.slice(cursor, best.index);
		out += best.rule.framed ? best.rule.output : applyAction(best.rule.action, text.slice(best.index, best.index + best.length));
		cursor = best.index + best.length;
	}
	return cursor === 0 ? text : out + text.slice(cursor);
}

/** Splits `text` into plain spans and complete canonical rule outputs. */
export function spans(text, spec, foldFrames = false) {
	const out = [];
	let at = 0;
	const regex = spec.atomRegex;
	regex.lastIndex = 0;
	for (let hit = regex.exec(text); hit; hit = regex.exec(text)) {
		const entry =
			spec.atoms.find((known) => known.atom === hit[0]) ??
			spec.atoms.find((known) => (known.loose || foldFrames) && known.test.test(hit[0]));
		if (!entry || (!entry.loose && !foldFrames && hit[0] !== entry.atom)) continue;
		if (hit.index > at) out.push({ text: text.slice(at, hit.index) });
		out.push({ atom: hit[0], loose: entry.loose });
		at = hit.index + hit[0].length;
	}
	if (at < text.length) out.push({ text: text.slice(at) });
	return out;
}

export function scrubText(text, spec) {
	if (!spec || typeof text !== "string" || text.length === 0) return text;
	const parts = spans(text, spec);
	let resolved = false;
	let marks;
	const native = () => {
		if (!resolved) {
			resolved = true;
			marks = spec.generated ? eligibility(parts, spec) : null;
		}
		return marks;
	};
	if (parts.length === 1 && parts[0].text !== undefined) return rewriteIn(parts[0].text, spec, native, 0);
	let base = 0;
	const out = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (part.text !== undefined) {
			const leftChar = i > 0 ? atomEdgeChar(parts[i - 1], spec, true) : "";
			const rightChar = i + 1 < parts.length ? atomEdgeChar(parts[i + 1], spec, false) : "";
			out.push(rewriteIn(part.text, spec, native, base, leftChar, rightChar));
			base += part.text.length;
			continue;
		}
		out.push(part.atom);
		base += part.atom.length;
	}
	return out.join("");
}

export function stripScrub(value, spec, { foldFrames = false } = {}) {
	const text = String(value ?? "");
	if (!spec) return text;
	return spans(text, spec, foldFrames)
		.map((span) => {
			if (span.text !== undefined) return span.text;
			if (span.loose) return stripWritten(span.atom);
			const source =
				spec.atomSourceWord.get(span.atom) ??
				(foldFrames ? spec.atomSourceWordFolded?.get(span.atom.toLowerCase()) : undefined);
			return source === undefined ? span.atom : source;
		})
		.join("");
}

function kept(read, matches) {
	if (read.error) return read;
	matches.push(read.rule);
	return read;
}

function readRule(value, at, matches) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	for (const key of Object.keys(value)) {
		if (!RULE_KEYS.includes(key)) return { error: `${at}: ${key} is not one of ${RULE_KEYS.join(", ")}` };
	}
	const match = value.match;
	if (typeof match !== "string" || match.length === 0) return { error: `${at}: match must be a non-empty string` };
	if (!match.isWellFormed()) return { error: `${at}: match is not well-formed Unicode` };
	if (WRITTEN_MARK.test(match)) return { error: `${at}: match carries a marker this file writes` };
	if (match.includes(BJOIN)) return { error: `${at}: match carries a joiner` };
	if (!SCRUB_ACTIONS.includes(value.action)) return { error: `${at}: action must be one of ${SCRUB_ACTIONS.join(", ")}` };
	if (value.word !== undefined && typeof value.word !== "boolean") return { error: `${at}: word must be a boolean` };
	if (value.ignoreCase !== undefined && typeof value.ignoreCase !== "boolean") return { error: `${at}: ignoreCase must be a boolean` };
	const word = value.word === true;
	const wordLeft = word && WORD_CHAR.test(codePointAtStr(match, 0));
	const wordRight = word && WORD_CHAR.test(codePointBefore(match, match.length));
	if (word && !wordLeft && !wordRight) {
		return { error: `${at}: word requires match to start or end with a letter, digit or combining mark` };
	}
	const ignoreCase = value.ignoreCase === true;
	const matchOpts = {
		...(word ? { word: true, wordLeft, wordRight } : {}),
		...(ignoreCase ? { ignoreCase: true } : {}),
	};
	if (value.action === "replace") {
		if (value.delimiters !== undefined || value.select !== undefined || value.steps !== undefined) {
			return { error: `${at}: replace takes no delimiters, select or steps` };
		}
		const text = value.text;
		if (typeof text !== "string" || text.length === 0) return { error: `${at}: replace needs a non-empty text` };
		return kept(framedRule(match, "replace", text, { text, ...matchOpts }, at), matches);
	}
	if (value.action === "delimiter") {
		if (value.text !== undefined || value.steps !== undefined) return { error: `${at}: delimiter takes delimiters and select, not text or steps` };
		const read = readDelimiters(value, at);
		if (read.error) return { error: read.error };
		const stream = streamOf(seedOf({ match, delimiters: read.delimiters, select: read.select }));
		const payload = insertDelimiters(graphemes(match), read.delimiters, read.select, stream).join("");
		return kept(framedRule(match, "delimiter", payload, { delimiters: read.delimiters, select: read.select, generated: true, ...matchOpts }, at), matches);
	}
	if (value.action === "prandom") {
		if (value.text !== undefined || value.delimiters !== undefined || value.select !== undefined) {
			return { error: `${at}: prandom takes steps, not text, delimiters or select` };
		}
		const read = readSteps(value, at);
		if (read.error) return { error: read.error };
		const seed = seedOf({ match, steps: read.steps });
		let clusters = graphemes(match);
		for (const [index, step] of read.steps.entries()) {
			const stream = streamOf(createHash("sha256").update(seed).update(`\u0000${index}`).digest());
			const stepped = runStep(clusters, step, stream);
			if (stepped.error) return { error: `${at}: ${stepped.error}` };
			clusters = graphemes(stepped.clusters.join(""));
		}
		return kept(framedRule(match, "prandom", clusters.join(""), { steps: read.steps, generated: true, ...matchOpts }, at), matches);
	}
	if (value.text !== undefined || value.delimiters !== undefined || value.select !== undefined || value.steps !== undefined) {
		return { error: `${at}: ${value.action} takes no text, delimiters, select or steps` };
	}
	if (value.ignoreCase !== undefined) {
		return { error: `${at}: ${value.action} is already case-insensitive and takes no ignoreCase` };
	}
	if (applyAction(value.action, match) === match) {
		return { error: `${at}: ${value.action} cannot mark ${JSON.stringify(match)}, so the rule would never fire` };
	}
	if (!marksTouchWords(applyAction(value.action, match))) {
		return { error: `${at}: ${value.action} on ${JSON.stringify(match)} would leave a marker with no word to sit against` };
	}
	const rule = { match, action: value.action, ...(word ? { word: true, wordLeft, wordRight } : {}) };
	matches.push(rule);
	return { rule };
}

function readTools(value) {
	if (value === undefined) return { tools: null };
	const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : null;
	if (!list || list.length === 0) {
		return { error: "tools must be a non-empty pattern string or a non-empty array of pattern strings" };
	}
	const patterns = [];
	const seen = new Set();
	for (const entry of list) {
		if (typeof entry !== "string" || entry.length === 0 || entry.trim() !== entry) {
			return { error: "every tools pattern must be a non-empty string without leading or trailing whitespace" };
		}
		if (!entry.isWellFormed()) {
			return { error: `tools pattern ${JSON.stringify(entry)} is not well-formed Unicode` };
		}
		if (CONTROL.test(entry) || /[\r\n\t]/.test(entry)) {
			return { error: `tools pattern ${JSON.stringify(entry)} carries a control character` };
		}
		const key = entry.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		patterns.push(entry);
	}
	return { tools: Object.freeze(patterns) };
}

function readDocument(data, codes) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!DOC_KEYS.includes(key)) return { error: `${key} is not a scrub key (${DOC_KEYS.join(", ")})` };
	}
	const scope = data.scope === undefined ? "system" : data.scope;
	if (!SCRUB_SCOPES.includes(scope)) return { error: `scope must be ${SCRUB_SCOPES.join(", ")}` };
	const toolsRead = readTools(data.tools);
	if (toolsRead.error) return { error: toolsRead.error };
	if (!Array.isArray(data.rules)) return { error: "rules must be an array" };
	const rules = [];
	for (const [index, value] of data.rules.entries()) {
		const read = readRule(value, `rule ${index + 1}`, rules);
		if (read.error) return { error: read.error };
	}
	if (data.field !== undefined) {
		if (!FIELD_ACTIONS.includes(data.field)) return { error: `field must be one of ${FIELD_ACTIONS.join(", ")}` };
		for (const code of codes) {
			const read = readRule({ match: code, action: data.field }, `field ${code}`, rules);
			if (read.error) return { error: read.error };
		}
	}
	const spec = build(scope, rules, toolsRead.tools);
	for (const rule of spec.rules) {
		if (rule.action === "replace" && spec.anyMatch.test(rule.payload)) {
			return { error: `replace text ${JSON.stringify(rule.payload)} contains a match from this file, so a second pass would rewrite it` };
		}
	}
	const named = new Map();
	for (const rule of spec.rules) {
		if (!rule.framed) continue;
		const key = rule.payload.toLowerCase();
		const taken = named.get(key);
		if (taken !== undefined) {
			return {
				error: `payload ${JSON.stringify(rule.payload)} is written by two rules (${JSON.stringify(taken)} and ${JSON.stringify(rule.match)}), so the strip cannot tell which word it replaced`,
			};
		}
		named.set(key, rule.match);
	}
	for (const [index, rule] of spec.rules.entries()) {
		for (const other of spec.rules.slice(0, index)) {
			const test = nativeRegExp(`^(?:${escapeRegExp(other.match)})$`, "iu");
			if (!test.test(rule.match)) continue;
			return {
				error: `match ${JSON.stringify(rule.match)} and ${JSON.stringify(other.match)} differ only in case, so one rule would silently replace the other`,
			};
		}
	}
	return { spec };
}

export function parseScrub(text, codes = []) {
	const parsed = parseJsonOrYaml(text);
	if (parsed.error) return { error: parsed.error };
	try {
		return readDocument(parsed.data, codes);
	} catch (error) {
		if (error instanceof SyntaxError && /^Invalid regular expression/.test(error.message)) {
			return { error: "a rule pattern is too large for this runtime's regular-expression compiler" };
		}
		throw error;
	}
}

export function loadScrub(path, codes = []) {
	const hit = cachedFile(path, `scrub\u0000${codes.join(" ")}`, (text) => {
		const parsed = parseScrub(text, codes);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.spec };
	});
	return hit.error ? { error: hit.error } : { spec: hit.value };
}

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mapSchemaArray(list, transform) {
	let out = null;
	for (let i = 0; i < list.length; i++) {
		const rewritten = transform(list[i]);
		if (rewritten === list[i]) continue;
		out ??= list.slice();
		out[i] = rewritten;
	}
	return out ?? list;
}

function mapSchemaRecord(map, transform) {
	let out = null;
	for (const [key, value] of Object.entries(map)) {
		if (!isPlainObject(value)) continue;
		const rewritten = transform(value);
		if (rewritten === value) continue;
		out ??= { ...map };
		out[key] = rewritten;
	}
	return out ?? map;
}

function rewriteSchemaFields(schema, spec, transform, target = null) {
	let copy = target;
	const assign = (key, value) => {
		copy ??= { ...schema };
		copy[key] = value;
	};
	if (typeof schema.description === "string") {
		const rewritten = scrubText(schema.description, spec);
		if (rewritten !== schema.description) assign("description", rewritten);
	}
	if (Array.isArray(schema.items)) {
		const rewritten = mapSchemaArray(schema.items, transform);
		if (rewritten !== schema.items) assign("items", rewritten);
	} else if (isPlainObject(schema.items)) {
		const rewritten = transform(schema.items);
		if (rewritten !== schema.items) assign("items", rewritten);
	}
	for (const key of SINGLE_SCHEMA_KEYS) {
		const value = schema[key];
		if (!isPlainObject(value)) continue;
		const rewritten = transform(value);
		if (rewritten !== value) assign(key, rewritten);
	}
	for (const key of ARRAY_SCHEMA_KEYS) {
		const value = schema[key];
		if (!Array.isArray(value)) continue;
		const rewritten = mapSchemaArray(value, transform);
		if (rewritten !== value) assign(key, rewritten);
	}
	for (const key of MAP_SCHEMA_KEYS) {
		const value = schema[key];
		if (!isPlainObject(value)) continue;
		const rewritten = mapSchemaRecord(value, transform);
		if (rewritten !== value) assign(key, rewritten);
	}
	return copy ?? schema;
}

function scrubSchema(schema, spec, memo, active, cycle) {
	if (cycle.hit || !isPlainObject(schema)) return schema;
	if (memo.has(schema)) return memo.get(schema);
	if (active.has(schema)) {
		cycle.hit = true;
		return schema;
	}
	active.add(schema);
	let result;
	try {
		result = rewriteSchemaFields(schema, spec, (child) => scrubSchema(child, spec, memo, active, cycle));
	} finally {
		active.delete(schema);
	}
	if (!cycle.hit) memo.set(schema, result);
	return result;
}

function schemaHasScrubChange(schema, spec, seen) {
	if (!isPlainObject(schema) || seen.has(schema)) return false;
	seen.add(schema);
	if (typeof schema.description === "string" && scrubText(schema.description, spec) !== schema.description) return true;
	let changed = false;
	const probe = (child) => {
		if (!changed && schemaHasScrubChange(child, spec, seen)) changed = true;
		return child;
	};
	rewriteSchemaFields(schema, spec, probe);
	return changed;
}

function cloneCyclicSchema(schema, spec, clones) {
	if (!isPlainObject(schema)) return schema;
	if (clones.has(schema)) return clones.get(schema);
	const copy = { ...schema };
	clones.set(schema, copy);
	return rewriteSchemaFields(schema, spec, (child) => cloneCyclicSchema(child, spec, clones), copy);
}

function scrubParameters(parameters, spec) {
	const cycle = { hit: false };
	const result = scrubSchema(parameters, spec, new Map(), new Set(), cycle);
	if (!cycle.hit) return result;
	return schemaHasScrubChange(parameters, spec, new Set()) ? cloneCyclicSchema(parameters, spec, new Map()) : parameters;
}

function matchesTool(name, matchers) {
	return typeof name === "string" && matchers.some((regex) => regex.test(name));
}

function scrubTool(tool, spec) {
	if (!isPlainObject(tool) || !matchesTool(tool.name, spec.toolMatchers)) return tool;
	let copy = null;
	if (typeof tool.description === "string") {
		const rewritten = scrubText(tool.description, spec);
		if (rewritten !== tool.description) {
			copy ??= { ...tool };
			copy.description = rewritten;
		}
	}
	if (isPlainObject(tool.parameters)) {
		const rewritten = scrubParameters(tool.parameters, spec);
		if (rewritten !== tool.parameters) {
			copy ??= { ...tool };
			copy.parameters = rewritten;
		}
	}
	return copy ?? tool;
}

export function scrubMessages(messages, spec) {
	if (!spec || !Array.isArray(messages) || messages.length === 0) return undefined;
	let next;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (!message) continue;
		const system = message.role === "system";
		if (!system && !(message.role === "user" && spec.scope === "system+user")) continue;
		let copy = null;

		if (system && message.sections && typeof message.sections === "object" && !Array.isArray(message.sections)) {
			let sections = null;
			for (const [name, value] of Object.entries(message.sections)) {
				if (typeof value !== "string") continue;
				const rewritten = scrubText(value, spec);
				if (rewritten === value) continue;
				sections ??= { ...message.sections };
				sections[name] = rewritten;
			}
			if (sections) {
				copy ??= { ...message };
				copy.sections = sections;
			}
		}

		if (system && spec.toolMatchers && Array.isArray(message.toolsAdded)) {
			let tools = null;
			for (let at = 0; at < message.toolsAdded.length; at++) {
				const rewritten = scrubTool(message.toolsAdded[at], spec);
				if (rewritten === message.toolsAdded[at]) continue;
				tools ??= message.toolsAdded.slice();
				tools[at] = rewritten;
			}
			if (tools) {
				copy ??= { ...message };
				copy.toolsAdded = tools;
			}
		}

		const content = message.content;
		if (typeof content === "string") {
			const rewritten = scrubText(content, spec);
			if (rewritten !== content) {
				copy ??= { ...message };
				copy.content = rewritten;
			}
		} else if (Array.isArray(content)) {
			let blocks = null;
			for (let at = 0; at < content.length; at++) {
				const block = content[at];
				if (!block || block.type !== "text" || typeof block.text !== "string") continue;
				const rewritten = scrubText(block.text, spec);
				if (rewritten === block.text) continue;
				blocks ??= content.slice();
				blocks[at] = { ...block, text: rewritten };
			}
			if (blocks) {
				copy ??= { ...message };
				copy.content = blocks;
			}
		}

		if (!copy) continue;
		next ??= messages.slice();
		next[index] = copy;
	}
	return next;
}
