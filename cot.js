/**
 * The two shapes a chain-of-thought can take in a message list, and the two message-list writers
 * that share them:
 *
 * - `text:<name>` writes `<name>\n...\n</name>` at the head of the assistant's first text block,
 *   ahead of any reply text and inside the same block so the cot and the reply travel together.
 * - `toolcall:<name>` writes a fabricated `assistant` message carrying one `toolCall` with
 *   `{ thought }` followed by its matching `toolResult` ("OK"), ahead of the turn it belongs to.
 *   When the turn already carries a live model-issued call to `<name>` with a string `thought`
 *   argument, writers merge into that call in place rather than prepending a second pair.
 *
 * A fabricated tool call cannot live without its result: pi's `transformMessages` synthesizes an
 * error result ("No result provided", `isError: true`) for every unanswered `toolCall`, which
 * would put a fabricated error into the history. `cotPair` therefore always returns both.
 */

export const COT_ACK = "OK";

const PAIR_PREFIX = "cot_";
const STANDALONE_PAIR_PREFIX = "cot_s_";
const NUL = "\u0000";
const PLAINTEXT_REASONING_FIELDS = new Set(["reasoning_content", "reasoning", "reasoning_text"]);

export function zeroUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Deterministic 32-bit FNV-1a id for a fabricated cot call. Same inputs give the same id so prompt
 * caches hold across requests; `standalone` marks thought-only pairs (`cot_s_`) so adjacent
 * assistant turns never merge into them.
 */
export function pairId(seed, stamp, standalone = false) {
	const text = `${stamp?.provider ?? ""}${NUL}${stamp?.model ?? ""}${NUL}${stamp?.timestamp ?? 0}${NUL}${seed}`;
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${standalone ? STANDALONE_PAIR_PREFIX : PAIR_PREFIX}${hash.toString(36)}`;
}

/**
 * One fabricated cot call and its result, in that order. `stamp` is passed in rather than read: a
 * turn file speaks as the live model, a refilled foreign turn keeps the foreign stamp, and a
 * transcribed turn carries a cleared model stamp so downstream serializers treat it as unsigned.
 */
export function cotPair(cot, name, id, stamp) {
	const usage = zeroUsage();
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id, name, arguments: { thought: cot } }],
			api: stamp.api,
			provider: stamp.provider,
			model: stamp.model,
			usage,
			stopReason: "toolUse",
			timestamp: 0,
		},
		{
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: COT_ACK }],
			isError: false,
			usage,
			timestamp: 0,
		},
	];
}

/** The fence the text form writes. */
export function cotText(cot, name) {
	return `<${name}>\n${cot}\n</${name}>`;
}

function escapeTag(name) {
	return String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a text block opens with a fence in `name` (allowing leading whitespace). */
export function opensWith(text, name) {
	return new RegExp(`^\\s*<${escapeTag(name)}>`, "i").test(String(text ?? ""));
}

/** Whether a call block is a fabricated cot call under one of `names`. */
export function isCotCall(block, names) {
	return block?.type === "toolCall" && names.includes(block.name) && String(block.id ?? "").startsWith(PAIR_PREFIX);
}

/**
 * Index of a live (model-issued, non-`cot_`) tool call to one of `names` carrying a string `thought`
 * argument, or -1. When the model calls the cot tool itself, merging into that call avoids placing a
 * second fabricated pair ahead of the turn.
 */
export function findLiveCotCall(content, names) {
	if (!Array.isArray(content)) return -1;
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (
			block?.type === "toolCall" &&
			names.includes(block.name) &&
			!String(block.id ?? "").startsWith(PAIR_PREFIX) &&
			typeof block.arguments?.thought === "string"
		) {
			return i;
		}
	}
	return -1;
}

/** Whether a turn already carries a cot fence or fabricated cot call under any configured name. */
export function fenced(blocks, names) {
	for (const block of blocks ?? []) {
		if (isCotCall(block, names)) return true;
		if (block?.type === "text" && names.some((name) => opensWith(block.text, name))) return true;
	}
	return false;
}

/**
 * The single fabricated cot call inside `message`, or null when `message` is not a `cotPair` call.
 *
 * A call message may carry blank text carriers beside its call: a signed block whose text is empty is
 * a carrier, not a second block. What counts is the empty text itself, so a literal `[turn 42]` is a
 * block of its own and keeps the message from being mistaken for a pure pair.
 */
function getCotPairCall(message, names) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return null;
	const blocks = message.content.filter((block) => !(block?.type === "text" && String(block.text ?? "").trim() === ""));
	if (blocks.length !== 1) return null;
	const block = blocks[0];
	return isCotCall(block, names) && typeof block.arguments?.thought === "string" ? block : null;
}

/** Whether a message is the fabricated cot call message this extension writes. */
export function isCotPairMessage(message, names) {
	return getCotPairCall(message, names) !== null;
}

/** Prevent failed-turn reasoning from surviving Pi's later turn filtering. */
export function failedStop(message) {
	return message?.stopReason === "error" || message?.stopReason === "aborted";
}

/**
 * Whether the assistant message at `index` is preceded by a fabricated cot pair that belongs to it.
 * Standalone thought-only pairs (`cot_s_`), pairs from another model stamp, unreadable non-array
 * contents, and consecutive `cotPair` messages are excluded so adjacent turns never fuse.
 */
export function afterCotPair(messages, index, names) {
	if (index < 2) return false;
	const message = messages[index];
	if (message?.role !== "assistant" || !Array.isArray(message.content) || isCotPairMessage(message, names)) return false;
	if (failedStop(message)) return false;
	const pairMsg = messages[index - 2];
	const ackMsg = messages[index - 1];
	if (failedStop(pairMsg)) return false;
	const pairCall = getCotPairCall(pairMsg, names);
	if (!pairCall || String(pairCall.id ?? "").startsWith(STANDALONE_PAIR_PREFIX)) return false;
	if (ackMsg?.role !== "toolResult" || (ackMsg.toolCallId !== undefined && ackMsg.toolCallId !== pairCall.id)) return false;
	return (
		pairMsg.provider === message.provider &&
		pairMsg.api === message.api &&
		(pairMsg.model === "" || pairMsg.model === message.model)
	);
}

/** Readable thinking text carried in `thinking` blocks, skipping redacted or empty entries. */
export function ownCot(message) {
	const parts = [];
	for (const block of message?.content ?? []) {
		if (block?.type !== "thinking") continue;
		if (block.redacted) continue;
		const text = String(block.thinking ?? "").trim();
		if (!text || text === "[Reasoning redacted]") continue;
		parts.push(text);
	}
	return parts.join("\n\n");
}

/** `text` with every trailing `[turn <digits>]` suffix and preceding whitespace removed in one backward scan. */
export function stripTrailingMarkers(text) {
	let cur = text.length;
	while (cur > 0 && /\s/.test(text[cur - 1])) cur--;
	let matched = false;
	while (cur >= 8 && text[cur - 1] === "]") {
		let p = cur - 2;
		while (p >= 0 && text[p] >= "0" && text[p] <= "9") p--;
		if (p === cur - 2 || p < 5 || text.slice(p - 5, p + 1) !== "[turn ") break;
		matched = true;
		cur = p - 5;
		while (cur > 0 && /\s/.test(text[cur - 1])) cur--;
	}
	return matched ? text.slice(0, cur) : text;
}

/** A block's text with its turn marker, replacing any previous trailing marker idempotently. */
export function beatText(text, turn) {
	const rest = stripTrailingMarkers(String(text ?? "")).trimEnd();
	return rest ? `${rest}\n[turn ${turn}]` : `[turn ${turn}]`;
}

/**
 * Stamp `[turn <turn>]` onto the last non-empty visible `text` block of an assistant message.
 *
 * Tool-only steps and fabricated `cotPair` call messages carry no text blocks and are left untouched:
 * inserting a synthetic text block ahead of `toolCall` breaks signed carrier adjacency when
 * `transcribe` is off, double-numbers `toolcall:` turns, and teaches models to speak bare markers
 * before silent tool calls.
 *
 * Existing `textSignature` fields are preserved intentionally when `transcribe` is off: providers
 * store reasoning-item pairing ids or multi-turn encrypted thought tokens in `textSignature` rather
 * than a byte hash over `text`, so deleting `textSignature` while native `thinking` blocks remain
 * breaks multi-turn replay.
 */
export function beatOne(message, turn) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
	let last = -1;
	for (let i = 0; i < message.content.length; i++) {
		if (
			message.content[i]?.type === "text" &&
			stripTrailingMarkers(String(message.content[i].text ?? "")).trim() !== ""
		) {
			last = i;
		}
	}
	if (last < 0) return message;
	const next = message.content.slice();
	const text = beatText(next[last].text, turn);
	if (text === next[last].text) return message;
	next[last] = { ...next[last], text };
	return { ...message, content: next };
}

/** The whole message list with turn markers on assistant replies that carry visible text. */
export function beatHistory(messages) {
	if (!Array.isArray(messages)) return messages;
	let changed = false;
	const out = messages.map((message, index) => {
		const beaten = beatOne(message, index);
		if (beaten === message) return message;
		changed = true;
		return beaten;
	});
	return changed ? out : messages;
}

/**
 * The message list with `beat`'s own trailing marker removed from the turn it stamps, and nothing else
 * touched.
 *
 * This is the pre-normalize phase: `beatOne` stamps the last visible text block, so that is the marker
 * this takes off before the writers run. A literal `[turn 42]` in an earlier block is the message's own
 * text and stays exactly where it is, and with the slot off nothing is called at all.
 */
export function beatClear(messages) {
	if (!Array.isArray(messages)) return messages;
	let changed = false;
	const out = messages.map((message) => {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
		let last = -1;
		for (let i = 0; i < message.content.length; i++) {
			const block = message.content[i];
			// The same block `beatOne` stamps: one whose text still says something once its marker is gone.
			// A block that is only a marker is not the slot's to clear.
			if (block?.type === "text" && stripTrailingMarkers(String(block.text ?? "")).trim() !== "") last = i;
		}
		if (last < 0) return message;
		const text = String(message.content[last].text ?? "");
		const stripped = stripTrailingMarkers(text);
		if (stripped === text) return message;
		const content = message.content.slice();
		content[last] = { ...content[last], text: stripped };
		changed = true;
		return { ...message, content };
	});
	return changed ? out : messages;
}

/**
 * `text` with every fence tag in `names` removed, opening and closing alike, in either case, in a
 * single linear pass that catches tags assembled by deleting inner ones (`<<think>think>`).
 */
export function stripTags(text, names) {
	const tags = new Set();
	let maxLen = 0;
	for (const raw of names ?? []) {
		const name = String(raw).toLowerCase();
		if (!name || name.includes("<") || name.includes(">")) continue;
		tags.add(name);
		if (name.length > maxLen) maxLen = name.length;
	}
	const body = String(text ?? "");
	if (tags.size === 0 || !body.includes("<")) return body;
	const limit = maxLen + 2;
	const out = [];
	const opens = [];
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "<") {
			opens.push(out.length);
			out.push(ch);
			continue;
		}
		if (ch === ">" && opens.length > 0) {
			const start = opens[opens.length - 1];
			const span = out.length - start;
			if (span >= 2 && span <= limit) {
				const slash = out[start + 1] === "/";
				const from = start + (slash ? 2 : 1);
				if (out.length > from) {
					let candidate = "";
					for (let k = from; k < out.length; k++) candidate += out[k];
					if (tags.has(candidate.toLowerCase())) {
						out.length = start;
						opens.pop();
						continue;
					}
				}
			}
			opens.length = 0;
			out.push(ch);
			continue;
		}
		out.push(ch);
	}
	return out.join("");
}

function containsParagraphSlice(haystack, needle) {
	return (
		haystack === needle ||
		haystack.startsWith(`${needle}\n\n`) ||
		haystack.endsWith(`\n\n${needle}`) ||
		haystack.includes(`\n\n${needle}\n\n`)
	);
}

/**
 * Join non-empty trimmed segments. Deduplicates exact matches and `\n\n`-delimited paragraph
 * supersets without ever dropping arbitrary substrings inside sentences.
 */
export function mergeCotPieces(pieces) {
	const out = [];
	for (const raw of pieces) {
		const piece = String(raw ?? "").trim();
		if (!piece) continue;
		if (out.some((seen) => containsParagraphSlice(seen, piece))) continue;
		for (let i = out.length - 1; i >= 0; i--) {
			if (containsParagraphSlice(piece, out[i])) out.splice(i, 1);
		}
		out.push(piece);
	}
	return out.join("\n\n");
}

/**
 * Classify a `thinkingSignature` into `"empty"`, `"plaintext"` (unencrypted verbatim reasoning), or
 * `"opaque"` (encrypted or signed reasoning/summary).
 */
function classifyThinkingSignature(sig) {
	if (sig === undefined || sig === "") return "empty";
	if (typeof sig !== "string") return "opaque";
	if (PLAINTEXT_REASONING_FIELDS.has(sig)) return "plaintext";
	if (!sig.startsWith("{") && !sig.startsWith("[")) return "opaque";
	try {
		const parsed = JSON.parse(sig);
		if (Array.isArray(parsed)) {
			return parsed.length > 0 &&
				parsed.every((d) => d && typeof d === "object" && d.type === "reasoning.text" && !d.signature)
				? "plaintext"
				: "opaque";
		}
		if (parsed && typeof parsed === "object") {
			const hasSummary = Array.isArray(parsed.summary) && parsed.summary.length > 0;
			const hasContent = Array.isArray(parsed.content) && parsed.content.length > 0;
			return !parsed.encrypted_content && !hasSummary && hasContent ? "plaintext" : "opaque";
		}
	} catch {
		return "opaque";
	}
	return "opaque";
}

/**
 * Whether `message` carries any opaque/encrypted reasoning signature or redacted block across any
 * of its `thinking`, `text`, or `toolCall` blocks (including trailing empty signed carriers).
 */
function hasOpaqueTurnSignature(message) {
	for (const block of message?.content ?? []) {
		if (block?.type === "thinking") {
			if (block.redacted || classifyThinkingSignature(block.thinkingSignature) === "opaque") return true;
			continue;
		}
		if (block?.type === "toolCall" && block.thoughtSignature) return true;
		if (block?.type === "text" && typeof block.textSignature === "string" && block.textSignature.length > 0) {
			if (!block.textSignature.startsWith("{")) return true;
			try {
				const parsed = JSON.parse(block.textSignature);
				if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") return true;
			} catch {
				return true;
			}
		}
	}
	return false;
}

function isPlaintextThinkingBlock(block, opaqueTurn) {
	const kind = classifyThinkingSignature(block?.thinkingSignature);
	return kind === "plaintext" || (kind === "empty" && !opaqueTurn);
}

/** Extract both all readable `thinking` text and native `plaintext` thinking text in block order. */
export function splitThinking(message, names) {
	const all = [];
	const plain = [];
	const opaqueTurn = hasOpaqueTurnSignature(message);
	for (const block of message?.content ?? []) {
		if (block?.type !== "thinking" || block.redacted) continue;
		const text = String(block.thinking ?? "").trim();
		if (!text || text === "[Reasoning redacted]") continue;
		const cleaned = stripTags(text, names).trim();
		if (!cleaned) continue;
		all.push(cleaned);
		if (isPlaintextThinkingBlock(block, opaqueTurn)) plain.push(cleaned);
	}
	return { thinking: mergeCotPieces(all), plaintext: mergeCotPieces(plain) };
}

/** Match a configured opening fence tag at the very start of `text` (ignoring leading whitespace). */
function matchLeadingOpenTag(text, names) {
	const match = /^\s*<([A-Za-z_][A-Za-z0-9_-]*)>/.exec(text);
	if (!match) return null;
	const lowered = match[1].toLowerCase();
	const known = (names ?? []).some((name) => String(name).toLowerCase() === lowered);
	return known ? { tag: lowered, afterOpen: match[0].length } : null;
}

/**
 * Strip the separator this writer puts between a closing fence tag and the reply.
 *
 * The writer's separator is exactly the two LF bytes `withFence` writes after the fence, and nothing
 * else. It is removed only when it is the prefix; any other bytes — a single newline, CRLF, spaces or a
 * tab that lead the author's reply — are the author's and stay. So a composed turn is a fixed point and
 * no authored byte is ever mistaken for the writer's.
 */
function trimAfterFence(text) {
	return text.startsWith("\n\n") ? text.slice(2) : text;
}

/**
 * The tail as it arrived, carriers included.
 *
 * An empty text block is a signed carrier: providers pair a reasoning item with it, so the forge writer
 * keeps it and may fill it. `transcribe` is the slot that owns signature stripping, and its own cleaner
 * drops what it emptied — the shared representation never does.
 */
function tailOf(message) {
	const out = [];
	for (const block of message?.content ?? []) {
		if (block?.type === "thinking") continue;
		if (block?.type === "text") out.push({ kind: "text", block, text: String(block.text ?? "") });
		else out.push({ kind: "block", block });
	}
	return out;
}

/** The visible content of a compacted tail as message blocks, each block exactly where it arrived. */
function tailContent(tail) {
	return tail
		.map((item) =>
			item.kind === "block"
				? scrubOtherBlock(item.block)
				: scrubTextBlock(item.block, item.text),
		)
		// `transcribe` owns signatures, so an empty text block is dropped here, after its signature went.
		.filter((block) => block.type !== "text" || block.text !== "");
}

/** The ordered tail as message blocks, untouched: the forge writer keeps every byte it was given. */
export function tailBlocks(tail) {
	return tail.map((item) => (item.kind === "block" ? item.block : { ...item.block, text: item.text }));
}
/** The tail with a live cot call's argument replaced, in place (the forge writer's form). */
export function tailWithCall(tail, target, thought) {
	return tail.map((item) =>
		item.kind === "block" && item.block === target
			? { kind: "block", block: { ...item.block, arguments: { ...item.block.arguments, thought } } }
			: item,
	);
}

/** The tail with a live cot call's argument replaced, in place. */
function tailWithMergedCall(tail, target, mergedThought) {
	return tail.map((item) => {
		if (item.kind !== "block" || item.block !== target) return item;
		const clean = scrubOtherBlock(item.block);
		return clean.arguments?.thought === mergedThought
			? { kind: "block", block: clean }
			: { kind: "block", block: { ...clean, arguments: { ...clean.arguments, thought: mergedThought } } };
	});
}

/** The ordered tail of a message whose fence was already extracted by an earlier pass. */
export function visibleTail(message) {
	return tailOf(message);
}

/** The tail with a fence placed at the head, where the reasoning belongs. */
export function withFence(tail, fence) {
	const first = tail.findIndex((item) => item.kind === "text");
	if (first < 0) return [{ kind: "block", block: { type: "text", text: fence } }, ...tail];
	// The fence and its own blank line go in front of the text exactly as it arrived: not one byte of the
	// author's indentation, blank lines or trailing spaces is the writer's to drop. Every later block is
	// untouched too.
	const rest = tail[first].text;
	const text = rest === "" ? fence : `${fence}\n\n${rest}`;
	return [...tail.slice(0, first), { ...tail[first], text }, ...tail.slice(first + 1)];
}

/**
 * Parse an assistant message into `{ thinking, plaintext, interior, hadFence, tail }`.
 *
 * A text CoT fence is recognized only when the first non-whitespace text block opens with `<tag>`
 * for some tag in `names`. Balanced `<tag>` / `</tag>` pairs are tracked across blocks so code
 * examples inside reasoning or inside the visible reply never swallow visible prose, and a fence may
 * span tool calls. An unclosed leading `<tag>` counts as reasoning only when
 * `stopReason === "length"` cut the turn off mid-thought; otherwise the text stays visible prose.
 * `tail` is the ordered reconstruction the writers put their text back into: every unowned block and
 * every byte the fence did not consume, in the order the message held them.
 *
 * No turn marker is removed here. A literal `[turn 42]` is the message's own text, and only `beat`
 * writes or replaces markers.
 */
export function splitTurn(message, names) {
	const { thinking, plaintext } = splitThinking(message, names);
	const tail = tailOf(message);
	const texts = tail.filter((item) => item.kind === "text");
	const b0 = texts.findIndex((item) => item.text.trim() !== "");
	if (b0 < 0) return { thinking, plaintext, interior: "", hadFence: false, tail };

	const lead = matchLeadingOpenTag(texts[b0].text, names);
	if (!lead) {
		return { thinking, plaintext, interior: "", hadFence: false, tail };
	}

	// Scan the text items from the opening tag onward, counting nested opens, so a closing tag may sit
	// in a later block than the opening one, with tool calls in between.
	const tagPattern = new RegExp(`<(\\/)?${escapeTag(lead.tag)}>`, "gi");
	// Where this item's fence text starts: just after the opening tag on the first one, at the top of
	// every later block.
	const startOf = (at) => (at === b0 ? lead.afterOpen : 0);
	let depth = 1;
	let closeText = -1;
	let closeStart = -1;
	let closeEnd = -1;
	for (let i = b0; i < texts.length && depth > 0; i++) {
		tagPattern.lastIndex = startOf(i);
		for (let hit = tagPattern.exec(texts[i].text); hit; hit = tagPattern.exec(texts[i].text)) {
			depth += hit[1] ? -1 : 1;
			if (depth === 0) {
				closeText = i;
				closeStart = hit.index;
				closeEnd = hit.index + hit[0].length;
				break;
			}
		}
	}

	if (closeText < 0) {
		if (message.stopReason === "length") {
			const interior = mergeCotPieces(
				texts.slice(b0).map((item, k) => stripTags(item.text.slice(startOf(b0 + k)), names)),
			);
			// Only the fence text is consumed: every item keeps its place, and the text the fence covered is
			// emptied. A tool call, its result and a signed empty carrier all survive, which is what keeps a
			// truncated turn's calls paired and its carrier signature intact. A text block ahead of the fence
			// is unconsumed payload and keeps its bytes.
			let seen = -1;
			const survivors = tail.map((item) => {
				if (item.kind !== "text") return item;
				seen += 1;
				return seen >= b0 ? { ...item, text: "" } : item;
			});
			return { thinking, plaintext, interior, hadFence: true, tail: survivors };
		}
		return { thinking, plaintext, interior: "", hadFence: false, tail };
	}

	// Everything up to the closing tag is reasoning; what follows it in the same block is the head of
	// the visible reply.
	const insideParts = [];
	for (let i = b0; i <= closeText; i++) {
		const item = texts[i];
		const from = startOf(i);
		const to = i === closeText ? closeStart : item.text.length;
		if (to > from) insideParts.push(item.text.slice(from, to));
	}
	const interior = mergeCotPieces(insideParts.map((part) => stripTags(part, names)));

	// Rebuild: the consumed text items keep only what followed the closing tag, and everything after the
	// closing item is untouched. Order is the message's own. The text index is carried along a single
	// pass instead of being searched for in the list, so a turn with many blocks stays linear.
	const survivors = [];
	let at = -1;
	for (const item of tail) {
		if (item.kind !== "text") {
			survivors.push(item);
			continue;
		}
		at += 1;
		if (at < b0) {
			// A text block ahead of the fence is not the fence's: it keeps its bytes and its place.
			survivors.push(item);
			continue;
		}
		if (at > closeText) {
			survivors.push(item);
			continue;
		}
		const rest = at === closeText ? item.text.slice(closeEnd) : "";
		survivors.push({ ...item, text: at === closeText ? trimAfterFence(rest) : "" });
	}
	return { thinking, plaintext, interior, hadFence: true, tail: survivors };
}

function sameBlocks(a, b) {
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function scrubTextBlock(block, text) {
	if (block?.type === "text" && block.textSignature === undefined && block.text === text) return block;
	return { type: "text", text };
}

function scrubOtherBlock(block) {
	if (block?.type !== "toolCall") return block;
	if (block.thoughtSignature === undefined && block.namespace === undefined) return block;
	const next = { ...block };
	delete next.thoughtSignature;
	delete next.namespace;
	return next;
}

/**
 * Clear model-affinity fields and signatures on a transcribed assistant message so Pi's own
 * `transformMessages` treats it as unsigned cross-model history: `toolCall.id` pairing suffixes are
 * stripped or normalized per target adapter without any adapter-specific code here.
 */
function scrubEnvelope(message, content) {
	const cleanEnvelope =
		message.model === "" &&
		message.responseId === undefined &&
		message.providerThinkingLevel === undefined &&
		message.forgedCot === undefined;
	if (cleanEnvelope && sameBlocks(content, message.content)) return message;
	const next = { ...message, model: "", content };
	delete next.responseId;
	delete next.providerThinkingLevel;
	delete next.forgedCot;
	return next;
}

function sameStamp(message, live) {
	return message.provider === live.provider && message.api === live.api && message.model === live.id;
}

function resolveThinkingPart(thinking, plaintext, mode, useThinking) {
	if (!useThinking) return "";
	return mode === "strict" ? plaintext : thinking;
}

function resolveOptions(options) {
	const mode = options?.mode === "strict" ? "strict" : "merge";
	const live = options?.live?.provider && options?.live?.id ? options.live : null;
	const forge = options?.forge ?? true;
	return { mode, live, forge };
}

/**
 * Transcribe one assistant message under `options` (`{ mode, live, forge }`).
 *
 * Returns either a single message, an array of replacement messages (`[]` when an empty/opaque-only
 * thinking turn had nothing left after stripping, or `[...pair, turn]` for `toolcall:`), or the
 * original `message` reference when already in canonical transcribed form.
 */
export function transcribeOne(message, spec, names, index = 0, options = {}) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
	if (failedStop(message)) return message;
	if (isCotPairMessage(message, names)) {
		// A pair message carries a signed blank carrier beside its call; the special case exists to hand
		// back a clean plaintext call, so every carrier signature goes, text carriers included.
		const cleaned = message.content.map((b) => (b?.type === "text" ? scrubTextBlock(b, b.text) : scrubOtherBlock(b)));
		return scrubEnvelope(message, cleaned);
	}
	// Already transcribed on an earlier pass: preserve visible text (including any literal <tag> examples) as-is.
	if (message.model === "" && !message.content.some((b) => b?.type === "thinking")) {
		const content = tailContent(visibleTail(message));
		return content.length === 0 ? [] : scrubEnvelope(message, content);
	}

	const { mode, live, forge } = resolveOptions(options);
	const isForeign = Boolean(live && !sameStamp(message, live));
	const useThinking = !isForeign || forge;
	const alreadyExtracted = message.forgedCot === true;
	const { thinking, plaintext, interior, hadFence, tail } = alreadyExtracted
		? { ...splitThinking(message, names), interior: "", hadFence: false, tail: visibleTail(message) }
		: splitTurn(message, names);
	const thinkingPart = resolveThinkingPart(thinking, plaintext, mode, useThinking);

	if (spec.form === "toolcall") {
		const liveIdx = findLiveCotCall(message.content, names);
		if (liveIdx >= 0) {
			const liveCall = message.content[liveIdx];
			const liveThought = stripTags(liveCall.arguments.thought, names).trim();
			const merged = mergeCotPieces([thinkingPart, interior, liveThought]);
			const content = tailContent(tailWithMergedCall(tail, liveCall, merged));
			return content.length === 0 ? [] : scrubEnvelope(message, content);
		}
		const cot = mergeCotPieces([thinkingPart, interior]);
		const rest = tailContent(tail);
		if (!cot) {
			return rest.length === 0 ? [] : scrubEnvelope(message, rest);
		}
		const standalone = rest.length === 0;
		const id = pairId(`${index}${NUL}${cot}`, message, standalone);
		const pair = cotPair(cot, spec.name, id, { provider: message.provider, api: message.api, model: "" });
		return standalone ? pair : [...pair, scrubEnvelope(message, rest)];
	}

	const cot = mergeCotPieces([thinkingPart, interior]);
	if (!cot) {
		const content = tailContent(tail);
		return content.length === 0 ? [] : scrubEnvelope(message, content);
	}
	return scrubEnvelope(message, tailContent(withFence(tail, cotText(cot, spec.name))));
}

/** Merge reasoning into an existing preceding `cotPair` call message, scrubbing its stamp as needed. */
export function mergedPair(pair, reasoning, names, scrub = false) {
	const call = pair.content.find((block) => isCotCall(block, names));
	if (!call || typeof call.arguments?.thought !== "string") return null;
	const existing = stripTags(call.arguments.thought, names).trim();
	const incoming = stripTags(reasoning, names).trim();
	const cot = mergeCotPieces([existing, incoming]);
	const nextCall = cot && cot !== call.arguments.thought
		? { ...scrubOtherBlock(call), arguments: { ...call.arguments, thought: cot } }
		: scrub ? scrubOtherBlock(call) : call;
	const nextContent = nextCall === call ? pair.content : pair.content.map((b) => (b === call ? nextCall : b));
	if (scrub) {
		const done = scrubEnvelope(pair, nextContent);
		return done === pair ? null : done;
	}
	return nextContent === pair.content ? null : { ...pair, content: nextContent };
}

/**
 * Transcribe an entire message list under `options` (`{ mode, live, forge }`). Returns the input
 * array itself when nothing changed.
 */
export function transcribeHistory(messages, spec, names, options = {}) {
	if (!Array.isArray(messages) || !spec) return messages;
	const { mode, live, forge } = resolveOptions(options);
	let changed = false;
	const out = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		const pair = afterCotPair(messages, index, names) ? out[out.length - 2] : null;
		if (pair && message?.role === "assistant" && Array.isArray(message.content)) {
			const isForeign = Boolean(live && !sameStamp(message, live));
			const useThinking = !isForeign || forge;
			const alreadyExtracted = message.model === "" || message.forgedCot === true;
			const { thinking, plaintext, interior, hadFence, tail } = alreadyExtracted
				? { ...splitThinking(message, names), interior: "", hadFence: false, tail: visibleTail(message) }
				: splitTurn(message, names);
			const thinkingPart = resolveThinkingPart(thinking, plaintext, mode, useThinking);
			const cot = mergeCotPieces([thinkingPart, interior]);
			if (cot) {
				const updatedPair = mergedPair(pair, cot, names, true);
				if (updatedPair) {
					out[out.length - 2] = updatedPair;
					changed = true;
				} else {
					const scrubbedPair = scrubEnvelope(pair, pair.content.map((b) => scrubOtherBlock(b)));
					if (scrubbedPair !== pair) {
						out[out.length - 2] = scrubbedPair;
						changed = true;
					}
				}
			} else {
				const scrubbedPair = scrubEnvelope(pair, pair.content.map((b) => scrubOtherBlock(b)));
				if (scrubbedPair !== pair) {
					out[out.length - 2] = scrubbedPair;
					changed = true;
				}
			}
			const rest = tailContent(tail);
			if (rest.length === 0) {
				changed = true;
				continue;
			}
			const doneTurn = scrubEnvelope(message, rest);
			if (doneTurn !== message) changed = true;
			out.push(doneTurn);
			continue;
		}
		const done = transcribeOne(message, spec, names, index, options);
		if (done === message) {
			out.push(message);
			continue;
		}
		changed = true;
		out.push(...(Array.isArray(done) ? done : [done]));
	}
	return changed ? out : messages;
}
