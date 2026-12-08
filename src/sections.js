import { basename } from "node:path";
import { KEPT_SECTION, splitHoistPrefix } from "./hoist.js";
import { guidanceAligned, personaAligned } from "./scrub-align.js";
import { CONTROL } from "./scrub-codec.js";
import { scrubText, stripScrub } from "./scrub.js";
import { cachedFile, parseJsonOrYaml } from "./yaml-cache.js";

export const SECTION_OPS = Object.freeze(["remove", "set", "prepend", "append"]);

const SCALAR_NAMES = Object.freeze(["cwd", "context_files", "model", "provider"]);
const SCALAR_PLACEHOLDERS = new Set(SCALAR_NAMES);
export const SECTION_PLACEHOLDERS = Object.freeze([...SCALAR_NAMES, "section:<name>"]);

const DOC_KEYS = Object.freeze(["sections"]);
const ENTRY_KEYS = Object.freeze(["op", "text"]);
const SECTION_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/**
 * Parse `text` into literal and placeholder tokens in one linear pass.
 * Supports `\{{` literal escape and closed placeholders: `{{cwd}}`, `{{context_files}}`,
 * `{{model}}`, `{{provider}}`, and `{{section:<name>}}`.
 */
function compileTemplate(text, sectionName) {
	const tokens = [];
	const sectionRefs = [];
	let usesCwd = false;
	let cursor = 0;
	let literal = "";
	const flush = () => {
		if (literal.length === 0) return;
		tokens.push(Object.freeze({ kind: "literal", value: literal }));
		literal = "";
	};
	while (cursor < text.length) {
		if (text[cursor] === "\\" && text.startsWith("{{", cursor + 1)) {
			literal += "{{";
			cursor += 3;
			continue;
		}
		if (text.startsWith("{{", cursor)) {
			const close = text.indexOf("}}", cursor + 2);
			if (close < 0) {
				return { error: `section ${sectionName}: unclosed placeholder starting at offset ${cursor}` };
			}
			const raw = text.slice(cursor + 2, close);
			if (SCALAR_PLACEHOLDERS.has(raw)) {
				flush();
				tokens.push(Object.freeze({ kind: "scalar", name: raw }));
				if (raw === "cwd") usesCwd = true;
			} else if (raw.startsWith("section:")) {
				const ref = raw.slice("section:".length);
				if (!SECTION_NAME.test(ref)) {
					return { error: `section ${sectionName}: invalid section placeholder {{${raw}}}` };
				}
				flush();
				tokens.push(Object.freeze({ kind: "section", name: ref }));
				if (!sectionRefs.includes(ref)) sectionRefs.push(ref);
			} else {
				return {
					error: `section ${sectionName}: unknown placeholder {{${raw}}} (allowed: ${SECTION_PLACEHOLDERS.join(", ")})`,
				};
			}
			cursor = close + 2;
			continue;
		}
		literal += text[cursor];
		cursor += 1;
	}
	flush();
	return { tokens: Object.freeze(tokens), sectionRefs: Object.freeze(sectionRefs), usesCwd };
}

function matchesSkeleton(skeleton, body) {
	if (!skeleton) return false;
	const text = body.trim();
	const { chunks, anchorStart, anchorEnd, startBoundary, endBoundary } = skeleton;
	const n = chunks.length;

	const matchRest = (startIdx, cursor) => {
		const endLimit = anchorEnd || endBoundary ? n - 1 : n;
		for (let i = startIdx; i < endLimit; i++) {
			const hit = text.indexOf(chunks[i], cursor);
			if (hit < 0) return false;
			cursor = hit + chunks[i].length;
		}
		if (anchorEnd) {
			const last = chunks[n - 1];
			const endAt = text.length - last.length;
			return endAt >= cursor && text.endsWith(last);
		}
		if (endBoundary) {
			const last = chunks[n - 1];
			for (let hit = text.indexOf(last, cursor); hit >= 0; hit = text.indexOf(last, hit + 1)) {
				const after = hit + last.length;
				if (after === text.length || text.startsWith("\n\n", after)) return true;
			}
			return false;
		}
		return true;
	};

	if (anchorStart) {
		if (!text.startsWith(chunks[0])) return false;
		if (n === 1) {
			if (anchorEnd) return text === chunks[0];
			if (endBoundary) return text.length === chunks[0].length || text.startsWith("\n\n", chunks[0].length);
			return true;
		}
		return matchRest(1, chunks[0].length);
	}
	if (startBoundary) {
		const first = chunks[0];
		if (n === 1 && anchorEnd) {
			const endAt = text.length - first.length;
			return endAt >= 0 && text.endsWith(first) && (endAt === 0 || (endAt >= 2 && text.startsWith("\n\n", endAt - 2)));
		}
		for (let hit = text.indexOf(first, 0); hit >= 0; hit = text.indexOf(first, hit + 1)) {
			if (hit > 0 && !(hit >= 2 && text.startsWith("\n\n", hit - 2))) continue;
			// matchRest is monotonic in cursor: if the earliest boundary hit fails, no later hit can succeed.
			return matchRest(1, hit + first.length);
		}
		return false;
	}
	return matchRest(0, 0);
}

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
		return {
			rule: Object.freeze({
				name,
				op: "remove",
				text: null,
				tokens: null,
				sectionRefs: Object.freeze([]),
				usesCwd: false,
			}),
		};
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
	const trimmed = entry.text.trim();
	const compiled = compileTemplate(trimmed, name);
	if (compiled.error) return { error: compiled.error };
	return {
		rule: Object.freeze({
			name,
			op: entry.op,
			text: trimmed,
			tokens: compiled.tokens,
			sectionRefs: compiled.sectionRefs,
			usesCwd: compiled.usesCwd,
		}),
	};
}

function findSectionCycle(rules, byName) {
	const state = new Map();
	const visit = (name) => {
		const status = state.get(name);
		if (status === 1) return name;
		if (status === 2) return null;
		state.set(name, 1);
		const rule = byName.get(name);
		if (rule) {
			for (const ref of rule.sectionRefs) {
				const hit = visit(ref);
				if (hit) return hit;
			}
		}
		state.set(name, 2);
		return null;
	};
	for (const rule of rules) {
		const hit = visit(rule.name);
		if (hit) return hit;
	}
	return null;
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
	const cycle = findSectionCycle(rules, byName);
	if (cycle) return { error: `section ${cycle}: cyclic section placeholder reference` };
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

function formatContextFiles(contextFiles) {
	if (!Array.isArray(contextFiles) || contextFiles.length === 0) return "";
	const parts = [];
	for (const file of contextFiles) {
		if (!file || typeof file.path !== "string" || typeof file.content !== "string") continue;
		if (file.content.trim().length === 0) continue;
		parts.push(`<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`);
	}
	return parts.join("\n\n");
}

function findHoistedSectionBody(hoisted, name, scrubSpec) {
	if (!hoisted || hoisted.size === 0) return null;
	for (const block of hoisted) {
		const shell = tagShell(name, block, scrubSpec);
		if (shell.wrapped) return shell.body;
		if (scrubSpec) {
			const decoded = stripScrub(block, scrubSpec);
			if (decoded !== block && scrubText(decoded, scrubSpec) === block) {
				const decodedShell = tagShell(name, decoded, null);
				if (decodedShell.wrapped) return decodedShell.body;
			}
		}
	}
	return null;
}

function buildScalars(vars, rawSections, hoisted, scrubSpec) {
	const hasExplicitCwd = typeof vars?.cwd === "string" && vars.cwd.length > 0;
	const fallbackCwd =
		rawSections && typeof rawSections.cwd === "string"
			? tagShell("cwd", rawSections.cwd, scrubSpec).body
			: findHoistedSectionBody(hoisted, "cwd", scrubSpec) ?? "";
	const rawCwd = (hasExplicitCwd ? vars.cwd : fallbackCwd).replace(/\\/g, "/");
	return {
		hasExplicitCwd,
		values: {
			cwd: rawCwd,
			context_files: formatContextFiles(vars?.contextFiles),
			model: typeof vars?.model === "string" ? vars.model : "",
			provider: typeof vars?.provider === "string" ? vars.provider : "",
		},
	};
}

function resolveRuleText(rule, scalarValues, rawSections, scrubSpec) {
	if (!rule.tokens) return "";
	let out = "";
	for (const token of rule.tokens) {
		if (token.kind === "literal") {
			out += token.value;
		} else if (token.kind === "scalar") {
			out += scalarValues[token.name] ?? "";
		} else if (token.kind === "section") {
			const raw = rawSections?.[token.name];
			out += typeof raw === "string" ? tagShell(token.name, raw, scrubSpec).body : "";
		}
	}
	return out.trim();
}

function hoistedHasNamedSection(hoisted, name, scrubSpec) {
	return findHoistedSectionBody(hoisted, name, scrubSpec) !== null;
}

function isConsumedSection(name, rawSections, spec, hoisted, scrubSpec) {
	if (rawSections && typeof rawSections[name] === "string") return false;
	return spec.byName.get(name)?.op === "remove" || hoistedHasNamedSection(hoisted, name, scrubSpec);
}

function hasConsumedSectionRef(rule, rawSections, spec, hoisted, scrubSpec, hasExplicitCwd) {
	const refs = rule.usesCwd && !hasExplicitCwd ? [...rule.sectionRefs, "cwd"] : rule.sectionRefs;
	if (refs.length === 0) return false;
	return refs.some((ref) => isConsumedSection(ref, rawSections, spec, hoisted, scrubSpec));
}

function makeSkeleton(chunks, op, startsFixed, endsFixed) {
	return {
		chunks,
		anchorStart: op !== "append" && startsFixed,
		anchorEnd: op !== "prepend" && endsFixed,
		startBoundary: op === "append" && startsFixed,
		endBoundary: op === "prepend" && endsFixed,
	};
}

function buildRuntimeSkeletons(rule, scalarValues, rawSections, spec, hoisted, scrubSpec, hasExplicitCwd) {
	if (!rule.tokens) return null;
	const segments = [""];
	let decodedRetained = false;
	for (const token of rule.tokens) {
		if (token.kind === "literal") {
			segments[segments.length - 1] += token.value;
		} else if (token.kind === "scalar") {
			if (token.name === "cwd" && !hasExplicitCwd && isConsumedSection("cwd", rawSections, spec, hoisted, scrubSpec)) {
				segments.push("");
			} else {
				segments[segments.length - 1] += scalarValues[token.name] ?? "";
			}
		} else if (token.kind === "section") {
			if (rawSections && typeof rawSections[token.name] === "string") {
				const raw = rawSections[token.name];
				const decoded = scrubSpec ? stripScrub(raw, scrubSpec) : raw;
				const usedDecoded = Boolean(scrubSpec) && decoded !== raw && scrubText(decoded, scrubSpec) === raw;
				if (usedDecoded) decodedRetained = true;
				segments[segments.length - 1] += tagShell(token.name, usedDecoded ? decoded : raw, scrubSpec).body;
			} else if (isConsumedSection(token.name, rawSections, spec, hoisted, scrubSpec)) {
				segments.push("");
			}
		}
	}
	segments[0] = segments[0].trimStart();
	segments[segments.length - 1] = segments[segments.length - 1].trimEnd();

	const chunks = segments.filter((seg) => seg.trim().length > 0);
	if (chunks.length === 0) return null;
	const startsFixed = segments[0].trim().length > 0;
	const endsFixed = segments[segments.length - 1].trim().length > 0;
	const leadTrim = !startsFixed && chunks[0].trimStart() !== chunks[0];
	const trailTrim = !endsFixed && chunks[chunks.length - 1].trimEnd() !== chunks[chunks.length - 1];

	const variants = [];
	for (const leadEmpty of leadTrim ? [false, true] : [false]) {
		for (const trailEmpty of trailTrim ? [false, true] : [false]) {
			const next = chunks.slice();
			if (leadEmpty) next[0] = next[0].trimStart();
			if (trailEmpty) next[next.length - 1] = next[next.length - 1].trimEnd();
			variants.push(makeSkeleton(next, rule.op, startsFixed || leadEmpty, endsFixed || trailEmpty));
		}
	}
	return { variants, decodedRetained };
}

function matchesPriorExpansion(rule, value, scalars, rawSections, spec, hoisted, scrubSpec, guidanceBlock = "") {
	const built = buildRuntimeSkeletons(rule, scalars.values, rawSections, spec, hoisted, scrubSpec, scalars.hasExplicitCwd);
	if (!built) return false;
	const { variants, decodedRetained } = built;
	const detached = rule.name === KEPT_SECTION ? detachTrailingGuidance(value, guidanceBlock, scrubSpec).body : value;
	const shell = tagShell(rule.name, detached, scrubSpec);
	if (variants.some((skeleton) => matchesSkeleton(skeleton, shell.body))) return true;
	if (scrubSpec) {
		if (variants.some((skeleton) => matchesSkeleton({ ...skeleton, chunks: skeleton.chunks.map((c) => scrubText(c, scrubSpec)) }, shell.body))) {
			return true;
		}
		const decoded = stripScrub(detached, scrubSpec);
		const targetDecoded = decoded !== detached && scrubText(decoded, scrubSpec) === detached;
		const hasIgnoreCase = Boolean(scrubSpec.rules?.some((entry) => entry.framed && entry.ignoreCase));
		if (targetDecoded) {
			const decodedBody = tagShell(rule.name, decoded, null).body;
			if (variants.some((skeleton) => matchesSkeleton(skeleton, decodedBody))) return true;
			if (hasIgnoreCase) {
				const lowerBody = decodedBody.toLowerCase();
				if (variants.some((skeleton) => matchesSkeleton({ ...skeleton, chunks: skeleton.chunks.map((c) => c.toLowerCase()) }, lowerBody))) {
					return true;
				}
			}
		} else if (decodedRetained && hasIgnoreCase) {
			const lowerBody = shell.body.toLowerCase();
			if (variants.some((skeleton) => matchesSkeleton({ ...skeleton, chunks: skeleton.chunks.map((c) => c.toLowerCase()) }, lowerBody))) {
				return true;
			}
		}
	}
	return false;
}

function matchesDelivered(desired, actual, scrubSpec) {
	return actual === desired || (Boolean(scrubSpec) && scrubText(desired, scrubSpec) === actual);
}

function detachTrailingGuidance(value, guidanceBlock, scrubSpec) {
	if (!guidanceBlock) return { body: value, suffix: "" };
	const rawSuffix = `\n\n${guidanceBlock}`;
	if (value.endsWith(rawSuffix)) return { body: value.slice(0, -rawSuffix.length), suffix: rawSuffix };
	if (scrubSpec) {
		const scrubbed = scrubText(guidanceBlock, scrubSpec);
		const scrubbedSuffix = `\n\n${scrubbed}`;
		if (value.endsWith(scrubbedSuffix)) return { body: value.slice(0, -scrubbedSuffix.length), suffix: scrubbedSuffix };
		const decoded = stripScrub(value, scrubSpec);
		if (decoded.endsWith(rawSuffix) && scrubText(decoded, scrubSpec) === value) {
			return { body: decoded.slice(0, -rawSuffix.length), suffix: rawSuffix };
		}
	}
	return { body: value, suffix: "" };
}

function forwardAlignedThroughScrub(rule, resolvedText, raw, scrubSpec) {
	if (!scrubSpec) return false;
	const decoded = stripScrub(raw, scrubSpec);
	if (decoded === raw || scrubText(decoded, scrubSpec) !== raw) return false;
	const shell = tagShell(rule.name, decoded, null);
	if (rule.op === "prepend") return personaAligned(resolvedText, shell.body, null);
	if (rule.op === "append") return guidanceAligned(resolvedText, shell.body, null);
	return false;
}

function applyRuleToValue(rule, resolvedText, value, scrubSpec, guidanceBlock = "") {
	if (!resolvedText) return value;
	const detached = rule.name === KEPT_SECTION ? detachTrailingGuidance(value, guidanceBlock, scrubSpec) : { body: value, suffix: "" };
	const target = detached.body;

	if (rule.op === "set") {
		const desired = wrapSection(rule.name, resolvedText);
		if (matchesDelivered(desired, target, scrubSpec)) return value;
		return detached.suffix ? `${desired}${detached.suffix}` : desired;
	}
	if (forwardAlignedThroughScrub(rule, resolvedText, target, scrubSpec)) return value;
	const shell = tagShell(rule.name, target, scrubSpec);
	if (rule.op === "prepend") {
		if (personaAligned(resolvedText, shell.body, scrubSpec)) return value;
		const nextBody = shell.body ? `${resolvedText}\n\n${shell.body}` : resolvedText;
		const written = shell.wrapped ? `${shell.openTag}\n${nextBody}\n${shell.closeTag}` : wrapSection(rule.name, nextBody);
		return detached.suffix ? `${written}${detached.suffix}` : written;
	}
	if (rule.op === "append") {
		if (guidanceAligned(resolvedText, shell.body, scrubSpec)) return value;
		const nextBody = shell.body ? `${shell.body}\n\n${resolvedText}` : resolvedText;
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

function patchLeadingSystem(message, spec, scrubSpec, hoisted, guidanceBlock, scalars) {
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
			// If a referenced source section was already consumed on an earlier pass AND the target
			// already matches this rule's template skeleton, keep it intact for idempotence.
			if (
				hasConsumedSectionRef(rule, existing, spec, hoisted, scrubSpec, scalars.hasExplicitCwd) &&
				matchesPriorExpansion(rule, value, scalars, existing, spec, hoisted, scrubSpec, guidanceBlock)
			) {
				nextSections[name] = value;
				continue;
			}
			const resolved = resolveRuleText(rule, scalars.values, existing, scrubSpec);
			const updated = applyRuleToValue(rule, resolved, value, scrubSpec, guidanceBlock);
			if (updated !== value) changed = true;
			nextSections[name] = updated;
		}
	}

	for (const rule of spec.rules) {
		if (rule.op !== "set") continue;
		if (existing && typeof existing[rule.name] === "string") continue;
		if (
			rule.name !== KEPT_SECTION &&
			hasConsumedSectionRef(rule, existing, spec, hoisted, scrubSpec, scalars.hasExplicitCwd) &&
			hoistedHasNamedSection(hoisted, rule.name, scrubSpec)
		) {
			continue;
		}
		const resolved = resolveRuleText(rule, scalars.values, existing, scrubSpec);
		if (!resolved) continue;
		const desired = wrapSection(rule.name, resolved);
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

function patchLaterSystem(message, spec, scrubSpec, rawHeadSections, scalars, hoisted) {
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
		if (
			hasConsumedSectionRef(rule, rawHeadSections, spec, hoisted, scrubSpec, scalars.hasExplicitCwd) &&
			matchesPriorExpansion(rule, value, scalars, rawHeadSections, spec, hoisted, scrubSpec)
		) {
			nextSections[name] = value;
			continue;
		}
		const resolved = resolveRuleText(rule, scalars.values, rawHeadSections, scrubSpec);
		const updated = applyRuleToValue(rule, resolved, value, scrubSpec);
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

export function applySections(
	messages,
	spec,
	scrubSpec = null,
	{ checkHoisted = false, extraHoistPrefix = null, guidanceBlock = "", vars = null } = {},
) {
	if (!spec || !Array.isArray(messages) || messages.length === 0) return { messages: undefined, delivered: false };
	const head = messages.findIndex((message) => message?.role === "system");
	if (head < 0) return { messages: undefined, delivered: false };
	if (spec.rules.length === 0) return { messages: undefined, delivered: true };

	const rawHeadSections =
		messages[head].sections && typeof messages[head].sections === "object" && !Array.isArray(messages[head].sections)
			? messages[head].sections
			: null;
	const hoisted = checkHoisted ? hoistedSectionTexts(messages, scrubSpec, extraHoistPrefix) : null;
	const scalars = buildScalars(vars, rawHeadSections, hoisted, scrubSpec);
	const out = [];
	let changed = false;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (i === head) {
			const patched = patchLeadingSystem(message, spec, scrubSpec, hoisted, guidanceBlock, scalars);
			if (patched !== message) changed = true;
			out.push(patched);
			continue;
		}
		if (i > head && message?.role === "system") {
			const patched = patchLaterSystem(message, spec, scrubSpec, rawHeadSections, scalars, hoisted);
			if (patched !== message) changed = true;
			if (patched !== null) out.push(patched);
			continue;
		}
		out.push(message);
	}
	return { messages: changed ? out : undefined, delivered: true };
}
