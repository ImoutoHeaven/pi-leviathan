import { basename } from "node:path";
import { CONTROL } from "./scrub-codec.js";
import { cachedFile, parseJsonOrYaml } from "./yaml-cache.js";

const DOC_KEYS = Object.freeze(["rules"]);

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern) {
	const body = pattern.split(/\*+/).map(escapeRegExp).join(".*");
	const regex = new RegExp(`^${body}$`, "i");
	regex.test("");
	regex.test("\u0100");
	return regex;
}

function readDocument(data) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!DOC_KEYS.includes(key)) return { error: `${key} is not a prune key (${DOC_KEYS.join(", ")})` };
	}
	if (!Array.isArray(data.rules)) return { error: "rules must be an array" };
	const rules = [];
	for (const [index, entry] of data.rules.entries()) {
		const at = `rule ${index + 1}`;
		if (typeof entry !== "string" || entry.length === 0 || entry.trim() !== entry) {
			return { error: `${at}: pattern must be a non-empty string without leading or trailing whitespace` };
		}
		if (!entry.isWellFormed()) {
			return { error: `${at}: pattern ${JSON.stringify(entry)} is not well-formed Unicode` };
		}
		if (CONTROL.test(entry) || /[\r\n\t]/.test(entry)) {
			return { error: `${at}: pattern ${JSON.stringify(entry)} carries a control character` };
		}
		const keep = entry.startsWith("!");
		const pattern = keep ? entry.slice(1) : entry;
		if (pattern.length === 0 || pattern.trim() !== pattern) {
			return { error: `${at}: negated pattern must be non-empty without whitespace after !` };
		}
		rules.push(Object.freeze({ raw: entry, keep, pattern, regex: compilePattern(pattern) }));
	}
	return { spec: Object.freeze({ rules: Object.freeze(rules) }) };
}

export function parsePrune(text) {
	const parsed = parseJsonOrYaml(text);
	if (parsed.error) return { error: parsed.error };
	try {
		return readDocument(parsed.data);
	} catch (error) {
		if (error instanceof SyntaxError && /^Invalid regular expression/.test(error.message)) {
			return { error: "a rule pattern is too large for this runtime's regular-expression compiler" };
		}
		throw error;
	}
}

export function loadPrune(path) {
	const hit = cachedFile(path, "prune", (text) => {
		const parsed = parsePrune(text);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.spec };
	});
	return hit.error ? { error: hit.error } : { spec: hit.value };
}

/** Last-match-wins predicate over ordered prune rules (`!` prefix keeps, bare pattern prunes). */
export function shouldPrune(name, spec) {
	if (!spec || typeof name !== "string" || name.length === 0) return false;
	let pruned = false;
	for (const rule of spec.rules) {
		if (rule.regex.test(name)) pruned = !rule.keep;
	}
	return pruned;
}
