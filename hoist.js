/**
 * The hoist slot: a request-time layout for the system prompt.
 *
 * Pi renders a structured system message as its `content` followed by every section it declares, so
 * the whole prompt sits in one place at the head of the request. This slot moves the sections out of
 * the head and into the conversation, leaving the head with the kept section and its own text.
 * Nothing here is written to the session: the projection is rebuilt from the transcript on every
 * request, so the same transcript always produces the same bytes and a later request extends the
 * earlier one instead of rewriting it.
 *
 * The projection touches sections and nothing else. `content` is not a section — it is where the
 * persona and an enforced prompt segment live — the tool set stays exactly where the transcript
 * declares it, and no message is added or dropped, so every position-based writer in the request
 * pipeline (`beat`'s turn markers above all) keeps the numbering it already had.
 */

/** The section the head keeps: the identity sentence, and the place pi's own preamble lives. */
export const KEPT_SECTION = "preamble";
/** The tag the moved sections are wrapped in, so the model tells them from the turn's own text. */
export const BLOCK_TAG = "system_context";

/** Roles whose payload entry is a user turn the block can lead. */
const MERGE_ROLES = new Set(["user", "custom"]);

function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/**
 * One later system message with the sections the block carries turned into text.
 *
 * A section the block carries never re-enters a section map: a provider that folds later system
 * messages into the head must not revive a value the block already carries, or keep one it has to
 * drop. The message itself stays where it is — with its tool fields untouched — so the request keeps
 * the shape the rest of the pipeline numbered.
 */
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
	const content = [contentText(message.content), ...notices].filter((part) => part.trim().length > 0).join("\n\n");
	const next = { ...message, content };
	if (Object.keys(sections).length > 0) next.sections = sections;
	else delete next.sections;
	return next;
}

/**
 * Whether `messages` has a hoistable section in `messages[headIndex]` and a turn that can carry the
 * block once that system message sits at index 0.
 */
export function canHoist(messages, headIndex = 0, spec = {}) {
	if (!Array.isArray(messages) || headIndex < 0 || headIndex >= messages.length) return false;
	const head = messages[headIndex];
	if (head?.role !== "system") return false;
	const keep = new Set(spec.keep ?? [KEPT_SECTION]);
	const hasHoistable = Object.entries(head.sections ?? {}).some(
		([name, value]) => typeof value === "string" && value.length > 0 && !keep.has(name),
	);
	if (!hasHoistable) return false;
	return messages.some((message) => MERGE_ROLES.has(message?.role));
}

/**
 * Split a leading hoisted `<system_context>...</system_context>` block from a message's content
 * array, returning `{ prefix, rest }` or `null` when the message does not open with one.
 *
 * Only the exact block shape `hoistSections` writes qualifies: an isolated opening tag text block,
 * one or more non-empty text blocks, and an isolated closing tag text block. When `spec.rewrite` is
 * given, both the raw tag and its rewritten spelling are accepted so a custom `scrub` rule matching
 * the tag text does not hide an already-hoisted block on a second pass.
 */
export function splitHoistPrefix(message, spec = {}) {
	if (!Array.isArray(message?.content) || message.content.length < 3) return null;
	const rawOpen = `<${BLOCK_TAG}>`;
	const rawClose = `</${BLOCK_TAG}>`;
	const openForms = spec.rewrite ? new Set([rawOpen, spec.rewrite(rawOpen)]) : new Set([rawOpen]);
	const closeForms = spec.rewrite ? new Set([rawClose, spec.rewrite(rawClose)]) : new Set([rawClose]);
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

/**
 * The projected transcript, or undefined when there is nothing to hoist, no turn can carry the block,
 * or the transcript already carries the projection.
 *
 * `at` is where a spliced block starts (the `turns` slot's fabricated conversation) and `skip` is how
 * many messages to skip past it: `0` in `"before"` mode (leading the first fabricated `user` turn) or
 * the spliced block's length in `"after"` mode (leading the first real `user` or `custom` turn after
 * it). The block always leads its target turn as its first content blocks and never becomes a message
 * of its own: the target's index is fixed by the transcript, so a turn appended later never moves text
 * that was already sent.
 */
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

	const skip = Math.max(0, spec.skip ?? 0);
	const at = spec.at === undefined ? messages.findIndex((message) => message?.role !== "system") : Math.max(0, spec.at);
	const start = at + skip;
	const target = messages.findIndex((message, index) => index >= start && MERGE_ROLES.has(message?.role));
	// With no turn to carry it the sections stay in the head: a projection that dropped them would
	// lose the prompt, and one that added a turn would move every message after it.
	if (target < 0) return undefined;

	const nextHead = { ...head };
	if (Object.keys(kept).length > 0) nextHead.sections = kept;
	else delete nextHead.sections;

	// Each section keeps its own string: `scrub` rewrites section values one at a time in the head, so
	// the block is one text block per section between two tag blocks. Joining them first would let a
	// rule match across a boundary that does not exist in the head, and enabling this slot would change
	// what the `scrub` slot delivers.
	const host = messages[target];
	const written = hoisted.map((value) => (spec.rewrite ? spec.rewrite(value, host?.role) : value));
	const parts = written.map((text) => ({ type: "text", text }));
	const block = [{ type: "text", text: `<${BLOCK_TAG}>` }, ...parts, { type: "text", text: `</${BLOCK_TAG}>` }];
	const output = [nextHead];

	for (const [index, message] of messages.slice(1).entries()) {
		const position = index + 1;
		if (message?.role === "system") {
			output.push(rewritePatch(message, hoistedNames));
			continue;
		}
		if (position === target) {
			const existing = Array.isArray(message.content) ? message.content : [{ type: "text", text: contentText(message.content) }];
			output.push({ ...message, content: [...block, ...existing] });
			continue;
		}
		output.push(message);
	}

	return output;
}
