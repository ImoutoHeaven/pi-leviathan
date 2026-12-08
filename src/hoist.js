export const KEPT_SECTION = "preamble";
export const BLOCK_TAG = "system_context";

const OPEN_TAG = `<${BLOCK_TAG}>`;
const CLOSE_TAG = `</${BLOCK_TAG}>\n\n`;
const LEGACY_CLOSE_TAG = `</${BLOCK_TAG}>`;
const MERGE_ROLES = new Set(["user", "custom"]);

function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

function rewritePatch(message, hoistedNames) {
	const notices = [];
	const sections = {};
	for (const [name, value] of Object.entries(message.sections ?? {})) {
		if (hoistedNames.has(name)) {
			notices.push(value === null ? `Removed system prompt section "${name}".` : `Updated system prompt section "${name}":\n\n${value}`);
			continue;
		}
		sections[name] = value;
	}
	if (notices.length === 0) return message;
	const content = Array.isArray(message.content)
		? [...message.content, { type: "text", text: notices.join("\n\n") }]
		: [contentText(message.content), ...notices].filter((part) => part.trim().length > 0).join("\n\n");
	const next = { ...message, content };
	if (Object.keys(sections).length > 0) next.sections = sections;
	else delete next.sections;
	return next;
}

function hoistStart(messages, spec) {
	const skip = Math.max(0, spec.skip ?? 0);
	const at = spec.at === undefined ? messages.findIndex((message) => message?.role !== "system") : Math.max(0, spec.at);
	return at < 0 ? messages.length : at + skip;
}

export function canHoist(messages, headIndex = 0, spec = {}) {
	if (!Array.isArray(messages) || headIndex < 0 || headIndex >= messages.length) return false;
	const head = messages[headIndex];
	if (head?.role !== "system") return false;
	const keep = new Set(spec.keep ?? [KEPT_SECTION]);
	const hasHoistable = Object.entries(head.sections ?? {}).some(
		([name, value]) => typeof value === "string" && value.length > 0 && !keep.has(name),
	);
	if (!hasHoistable) return false;
	const start = spec.at === undefined && spec.skip === undefined ? 0 : hoistStart(messages, spec);
	return messages.some((message, index) => index >= start && MERGE_ROLES.has(message?.role));
}

function normalizeCloseBlock(closePart, matcher) {
	if (closePart.text === CLOSE_TAG) return closePart;
	if (matcher) {
		const rewrittenClose = matcher(CLOSE_TAG);
		if (closePart.text === rewrittenClose) return closePart;
		if (closePart.text === LEGACY_CLOSE_TAG) return { ...closePart, text: CLOSE_TAG };
		return { ...closePart, text: rewrittenClose };
	}
	return { ...closePart, text: CLOSE_TAG };
}

export function splitHoistPrefix(message, spec = {}) {
	if (!Array.isArray(message?.content) || message.content.length < 3) return null;
	const openForms = spec.rewrite ? new Set([OPEN_TAG, spec.rewrite(OPEN_TAG)]) : new Set([OPEN_TAG]);
	const closeForms = spec.rewrite
		? new Set([CLOSE_TAG, LEGACY_CLOSE_TAG, spec.rewrite(CLOSE_TAG), spec.rewrite(LEGACY_CLOSE_TAG)])
		: new Set([CLOSE_TAG, LEGACY_CLOSE_TAG]);
	const open = message.content[0];
	if (open?.type !== "text" || !openForms.has(open.text)) return null;
	const closeIndex = message.content.findIndex(
		(part, index) => index > 0 && part?.type === "text" && closeForms.has(part.text),
	);
	if (closeIndex < 2) return null;
	for (let i = 1; i < closeIndex; i++) {
		const part = message.content[i];
		if (part?.type !== "text" || typeof part.text !== "string" || part.text.length === 0) return null;
	}
	return {
		prefix: message.content.slice(0, closeIndex + 1),
		rest: message.content.slice(closeIndex + 1),
	};
}

export function hoistSections(messages, spec = {}) {
	if (!Array.isArray(messages) || messages.length === 0) return undefined;
	const head = messages[0];
	if (head?.role !== "system") return undefined;

	const keep = new Set(spec.keep ?? [KEPT_SECTION]);
	const kept = {};
	const hoisted = [];
	const hoistedNames = new Set();
	for (const [name, value] of Object.entries(head.sections ?? {})) {
		if (typeof value !== "string" || value.length === 0) continue;
		if (keep.has(name)) {
			kept[name] = value;
			continue;
		}
		hoisted.push(value);
		hoistedNames.add(name);
	}
	if (hoisted.length === 0) return undefined;

	const start = hoistStart(messages, spec);
	const target = messages.findIndex((message, index) => index >= start && MERGE_ROLES.has(message?.role));
	if (target < 0) return undefined;

	const nextHead = { ...head };
	if (Object.keys(kept).length > 0) nextHead.sections = kept;
	else delete nextHead.sections;

	// Preserve one text block per section so scrub rules never match across section boundaries.
	const host = messages[target];
	const written = hoisted.map((value) => (spec.rewrite ? spec.rewrite(value, host?.role) : value));
	const parts = written.map((text) => ({ type: "text", text }));
	const block = [{ type: "text", text: OPEN_TAG }, ...parts, { type: "text", text: CLOSE_TAG }];
	const output = [nextHead];

	for (const [index, message] of messages.slice(1).entries()) {
		const position = index + 1;
		if (message?.role === "system") {
			output.push(rewritePatch(message, hoistedNames));
			continue;
		}
		if (position === target) {
			const existing = Array.isArray(message.content) ? message.content : [{ type: "text", text: contentText(message.content) }];
			const matcher = spec.matchRewrite ?? (spec.rewrite ? (text) => spec.rewrite(text, message.role) : undefined);
			const split = splitHoistPrefix(message, matcher ? { rewrite: matcher } : undefined);
			if (split) {
				const close = normalizeCloseBlock(split.prefix.at(-1), matcher);
				output.push({ ...message, content: [...split.prefix.slice(0, -1), ...parts, close, ...split.rest] });
			} else {
				output.push({ ...message, content: [...block, ...existing] });
			}
			continue;
		}
		output.push(message);
	}

	return output;
}
