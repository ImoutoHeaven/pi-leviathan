import { basename } from "node:path";
import { KEPT_SECTION, splitHoistPrefix } from "./hoist.js";
import { guidanceAligned, personaAligned } from "./scrub-align.js";
import { CONTROL } from "./scrub-codec.js";
import { scrubText, stripScrub } from "./scrub.js";
import { cachedFile, parseJsonOrYaml } from "./yaml-cache.js";

export const SECTION_OPS = Object.freeze(["remove", "set", "prepend", "append"]);

const DOC_KEYS = Object.freeze(["sections"]);
const ENTRY_KEYS = Object.freeze(["op", "text"]);
const SECTION_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function readEntry(name, entry) {
	if (!SECTION_NAME.test(name)) {
		return { error: `section ${JSON.stringify(name)} must match ${SECTION_NAME.source}` };
	}
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
		return { error: `section ${name} must be an object` };
	}
	for (const key of Object.keys(entry)) {
		if (!ENTRY_KEYS.includes(key)) {
			return { error: `section ${name}: ${key} is not one of ${ENTRY_KEYS.join(", ")}` };
		}
	}
	if (!SECTION_OPS.includes(entry.op)) {
		return { error: `section ${name}: op must be one of ${SECTION_OPS.join(", ")}` };
	}
	if (entry.op === "remove") {
		if (entry.text !== undefined) return { error: `section ${name}: remove takes no text` };
		return { rule: Object.freeze({ name, op: "remove", text: null }) };
	}
	if (typeof entry.text !== "string" || entry.text.trim().length === 0) {
		return { error: `section ${name}: ${entry.op} needs a non-empty text` };
	}
	if (!entry.text.isWellFormed()) {
		return { error: `section ${name}: text is not well-formed Unicode` };
	}
	if (CONTROL.test(entry.text)) {
		return { error: `section ${name}: text carries a structural control character` };
	}
	return { rule: Object.freeze({ name, op: entry.op, text: entry.text.trim() }) };
}

function readDocument(data) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!DOC_KEYS.includes(key)) return { error: `${key} is not a sections key (${DOC_KEYS.join(", ")})` };
	}
	if (!data.sections || typeof data.sections !== "object" || Array.isArray(data.sections)) {
		return { error: "sections must be an object" };
	}
	const rules = [];
	const byName = new Map();
	for (const [name, entry] of Object.entries(data.sections)) {
		const read = readEntry(name, entry);
		if (read.error) return { error: read.error };
		rules.push(read.rule);
		byName.set(name, read.rule);
	}
	return { spec: Object.freeze({ rules: Object.freeze(rules), byName }) };
}

export function parseSections(text) {
	const parsed = parseJsonOrYaml(text);
	if (parsed.error) return { error: parsed.error };
	return readDocument(parsed.data);
}

export function loadSections(path) {
	const hit = cachedFile(path, "sections", (text) => {
		const parsed = parseSections(text);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.spec };
	});
	return hit.error ? { error: hit.error } : { spec: hit.value };
}

function tagShell(name, raw, scrubSpec) {
	if (name === KEPT_SECTION) return { wrapped: false, body: raw, openTag: "", closeTag: "" };
	const rawOpen = `<${name}>`;
	const rawClose = `</${name}>`;
	const opens = scrubSpec ? [rawOpen, scrubText(rawOpen, scrubSpec)] : [rawOpen];
	const closes = scrubSpec ? [rawClose, scrubText(rawClose, scrubSpec)] : [rawClose];
	const trimmed = raw.trim();
	for (const openTag of opens) {
		if (!trimmed.startsWith(openTag)) continue;
		for (const closeTag of closes) {
			if (!trimmed.endsWith(closeTag) || trimmed.length < openTag.length + closeTag.length) continue;
			const inner = trimmed
				.slice(openTag.length, trimmed.length - closeTag.length)
				.replace(/^\r?\n/, "")
				.replace(/\r?\n$/, "");
			// Reject sibling blocks like `<tag>a</tag>\n<tag>b</tag>` that close before the end.
			if (inner.includes(rawClose) || inner.includes(closeTag)) continue;
			return { wrapped: true, body: inner, openTag, closeTag };
		}
	}
	return { wrapped: false, body: raw, openTag: rawOpen, closeTag: rawClose };
}

function wrapSection(name, text) {
	if (name === KEPT_SECTION) return text;
	if (tagShell(name, text, null).wrapped) return text.trim();
	return `<${name}>\n${text}\n</${name}>`;
}

function matchesDelivered(desired, actual, scrubSpec) {
	return actual === desired || (Boolean(scrubSpec) && scrubText(desired, scrubSpec) === actual);
}

function detachTrailingCot(value, cotBlock, scrubSpec) {
	if (!cotBlock) return { body: value, suffix: "" };
	const rawSuffix = `\n\n${cotBlock}`;
	if (value.endsWith(rawSuffix)) return { body: value.slice(0, -rawSuffix.length), suffix: rawSuffix };
	if (scrubSpec) {
		const scrubbed = scrubText(cotBlock, scrubSpec);
		const scrubbedSuffix = `\n\n${scrubbed}`;
		if (value.endsWith(scrubbedSuffix)) return { body: value.slice(0, -scrubbedSuffix.length), suffix: scrubbedSuffix };
		const decoded = stripScrub(value, scrubSpec);
		if (decoded.endsWith(rawSuffix) && scrubText(decoded, scrubSpec) === value) {
			return { body: decoded.slice(0, -rawSuffix.length), suffix: rawSuffix };
		}
	}
	return { body: value, suffix: "" };
}

function forwardAlignedThroughScrub(rule, raw, scrubSpec) {
	if (!scrubSpec) return false;
	const decoded = stripScrub(raw, scrubSpec);
	if (decoded === raw || scrubText(decoded, scrubSpec) !== raw) return false;
	const shell = tagShell(rule.name, decoded, null);
	if (rule.op === "prepend") return personaAligned(rule.text, shell.body, null);
	if (rule.op === "append") return guidanceAligned(rule.text, shell.body, null);
	return false;
}

function applyRuleToValue(rule, value, scrubSpec, cotBlock = "") {
	const detached = rule.name === KEPT_SECTION ? detachTrailingCot(value, cotBlock, scrubSpec) : { body: value, suffix: "" };
	const target = detached.body;

	if (rule.op === "set") {
		const desired = wrapSection(rule.name, rule.text);
		if (matchesDelivered(desired, target, scrubSpec)) return value;
		return detached.suffix ? `${desired}${detached.suffix}` : desired;
	}
	if (forwardAlignedThroughScrub(rule, target, scrubSpec)) return value;
	const shell = tagShell(rule.name, target, scrubSpec);
	if (rule.op === "prepend") {
		if (personaAligned(rule.text, shell.body, scrubSpec)) return value;
		const nextBody = shell.body ? `${rule.text}\n\n${shell.body}` : rule.text;
		const written = shell.wrapped ? `${shell.openTag}\n${nextBody}\n${shell.closeTag}` : wrapSection(rule.name, nextBody);
		return detached.suffix ? `${written}${detached.suffix}` : written;
	}
	if (rule.op === "append") {
		if (guidanceAligned(rule.text, shell.body, scrubSpec)) return value;
		const nextBody = shell.body ? `${shell.body}\n\n${rule.text}` : rule.text;
		const written = shell.wrapped ? `${shell.openTag}\n${nextBody}\n${shell.closeTag}` : wrapSection(rule.name, nextBody);
		return detached.suffix ? `${written}${detached.suffix}` : written;
	}
	return value;
}

function collectHoistBlocks(prefix, texts) {
	if (!Array.isArray(prefix) || prefix.length < 3) return;
	for (let i = 1; i < prefix.length - 1; i++) {
		const block = prefix[i];
		if (block?.type === "text" && typeof block.text === "string") texts.add(block.text);
	}
}

function hoistedSectionTexts(messages, scrubSpec, extraPrefix) {
	const texts = new Set();
	collectHoistBlocks(extraPrefix, texts);
	const opts = scrubSpec ? { rewrite: (text) => scrubText(text, scrubSpec) } : undefined;
	for (const message of messages) {
		if (message?.role !== "user" && message?.role !== "custom") continue;
		let cur = message;
		for (;;) {
			const split = splitHoistPrefix(cur, opts);
			if (!split) break;
			collectHoistBlocks(split.prefix, texts);
			cur = { ...cur, content: split.rest };
		}
	}
	return texts;
}

function isEmptySystemShell(message) {
	if (message.sections && Object.keys(message.sections).length > 0) return false;
	if (Array.isArray(message.toolsAdded) && message.toolsAdded.length > 0) return false;
	if (Array.isArray(message.toolsRemoved) && message.toolsRemoved.length > 0) return false;
	const content = message.content;
	if (typeof content === "string") return content.length === 0;
	if (Array.isArray(content)) return content.length === 0;
	return content === undefined || content === null;
}

function patchLeadingSystem(message, spec, scrubSpec, hoisted, cotBlock) {
	const existing = message.sections && typeof message.sections === "object" && !Array.isArray(message.sections) ? message.sections : null;
	const nextSections = {};
	let changed = false;

	if (existing) {
		for (const [name, value] of Object.entries(existing)) {
			const rule = spec.byName.get(name);
			if (!rule) {
				nextSections[name] = value;
				continue;
			}
			if (rule.op === "remove") {
				changed = true;
				continue;
			}
			if (typeof value !== "string") {
				nextSections[name] = value;
				continue;
			}
			const updated = applyRuleToValue(rule, value, scrubSpec, cotBlock);
			if (updated !== value) changed = true;
			nextSections[name] = updated;
		}
	}

	for (const rule of spec.rules) {
		if (rule.op !== "set") continue;
		if (existing && typeof existing[rule.name] === "string") continue;
		const desired = wrapSection(rule.name, rule.text);
		if (
			rule.name !== KEPT_SECTION &&
			hoisted &&
			(hoisted.has(desired) || (scrubSpec && hoisted.has(scrubText(desired, scrubSpec))))
		) {
			continue;
		}
		nextSections[rule.name] = desired;
		changed = true;
	}

	if (!changed) return message;
	if (Object.keys(nextSections).length === 0) {
		const rest = { ...message };
		delete rest.sections;
		return rest;
	}
	return { ...message, sections: nextSections };
}

function patchLaterSystem(message, spec, scrubSpec) {
	const existing = message.sections && typeof message.sections === "object" && !Array.isArray(message.sections) ? message.sections : null;
	if (!existing) return message;
	const nextSections = {};
	let changed = false;
	for (const [name, value] of Object.entries(existing)) {
		const rule = spec.byName.get(name);
		if (!rule) {
			nextSections[name] = value;
			continue;
		}
		if (rule.op === "remove" || rule.op === "set") {
			changed = true;
			continue;
		}
		if (typeof value !== "string") {
			nextSections[name] = value;
			continue;
		}
		const updated = applyRuleToValue(rule, value, scrubSpec);
		if (updated !== value) changed = true;
		nextSections[name] = updated;
	}
	if (!changed) return message;
	let out;
	if (Object.keys(nextSections).length === 0) {
		out = { ...message };
		delete out.sections;
	} else {
		out = { ...message, sections: nextSections };
	}
	return isEmptySystemShell(out) ? null : out;
}

export function applySections(messages, spec, scrubSpec = null, { checkHoisted = false, extraHoistPrefix = null, cotBlock = "" } = {}) {
	if (!spec || !Array.isArray(messages) || messages.length === 0) return { messages: undefined, delivered: false };
	const head = messages.findIndex((message) => message?.role === "system");
	if (head < 0) return { messages: undefined, delivered: false };
	if (spec.rules.length === 0) return { messages: undefined, delivered: true };

	const hoisted = checkHoisted ? hoistedSectionTexts(messages, scrubSpec, extraHoistPrefix) : null;
	const out = [];
	let changed = false;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (i === head) {
			const patched = patchLeadingSystem(message, spec, scrubSpec, hoisted, cotBlock);
			if (patched !== message) changed = true;
			out.push(patched);
			continue;
		}
		if (i > head && message?.role === "system") {
			const patched = patchLaterSystem(message, spec, scrubSpec);
			if (patched !== message) changed = true;
			if (patched !== null) out.push(patched);
			continue;
		}
		out.push(message);
	}
	return { messages: changed ? out : undefined, delivered: true };
}
