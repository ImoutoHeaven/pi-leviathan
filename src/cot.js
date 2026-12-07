export const COT_ACK = "OK";

// Mirrors Pi's exact same-model check in pi-ai/dist/api/transform-messages.js.
export function isSameModel(message, live) {
	return message?.provider === live?.provider && message?.api === live?.api && message?.model === live?.id;
}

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

export function pairId(seed, stamp, standalone = false) {
	const text = `${stamp?.provider ?? ""}${NUL}${stamp?.model ?? ""}${NUL}${stamp?.timestamp ?? 0}${NUL}${seed}`;
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${standalone ? STANDALONE_PAIR_PREFIX : PAIR_PREFIX}${hash.toString(36)}`;
}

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

export function cotText(cot, name) {
	return `<${name}>\n${cot}\n</${name}>`;
}

function escapeTag(name) {
	return String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function opensWith(text, name) {
	return new RegExp(`^\\s*<${escapeTag(name)}>`, "i").test(String(text ?? ""));
}

export function isCotCall(block, names) {
	return block?.type === "toolCall" && names.includes(block.name) && String(block.id ?? "").startsWith(PAIR_PREFIX);
}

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

export function fenced(blocks, names) {
	for (const block of blocks ?? []) {
		if (isCotCall(block, names)) return true;
		if (block?.type === "text" && names.some((name) => opensWith(block.text, name))) return true;
	}
	return false;
}

function getCotPairCall(message, names) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return null;
	const blocks = message.content.filter((block) => !(block?.type === "text" && String(block.text ?? "").trim() === ""));
	if (blocks.length !== 1) return null;
	const block = blocks[0];
	return isCotCall(block, names) && typeof block.arguments?.thought === "string" ? block : null;
}

export function isCotPairMessage(message, names) {
	return getCotPairCall(message, names) !== null;
}

export function toStandalonePair(pairMsg, ackMsg, names) {
	const call = getCotPairCall(pairMsg, names);
	if (!call) return null;
	const id = String(call.id ?? "");
	if (!id.startsWith(PAIR_PREFIX) || id.startsWith(STANDALONE_PAIR_PREFIX)) return null;
	const nextId = `${STANDALONE_PAIR_PREFIX}${id.slice(PAIR_PREFIX.length)}`;
	const nextPair = {
		...pairMsg,
		content: pairMsg.content.map((b) => (b === call ? { ...b, id: nextId } : b)),
	};
	const nextAck = ackMsg?.role === "toolResult" ? { ...ackMsg, toolCallId: nextId } : ackMsg;
	return [nextPair, nextAck];
}

export function failedStop(message) {
	return message?.stopReason === "error" || message?.stopReason === "aborted";
}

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

export function ownCot(message) {
	const parts = [];
	for (const block of message?.content ?? []) {
		if (block?.type !== "thinking" || block.redacted) continue;
		const text = String(block.thinking ?? "").trim();
		if (!text || text === "[Reasoning redacted]") continue;
		parts.push(text);
	}
	return parts.join("\n\n");
}

// Linear-pass tag stripper that also catches nested constructs like `<<think>think>`.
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
			return !parsed.encrypted_content && !parsed.signature && !hasSummary && hasContent ? "plaintext" : "opaque";
		}
	} catch {
		return "opaque";
	}
	return "opaque";
}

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

function matchLeadingOpenTag(text, names) {
	const match = /^\s*<([A-Za-z_][A-Za-z0-9_-]*)>/.exec(text);
	if (!match) return null;
	const lowered = match[1].toLowerCase();
	const known = (names ?? []).some((name) => String(name).toLowerCase() === lowered);
	return known ? { tag: lowered, afterOpen: match[0].length } : null;
}

export function locateLeadingCot(content, names, stopReason) {
	if (!Array.isArray(content)) return null;
	const textIndices = [];
	for (let i = 0; i < content.length; i++) {
		if (content[i]?.type === "text") textIndices.push(i);
	}
	const b0 = textIndices.findIndex((idx) => String(content[idx].text ?? "").trim() !== "");
	if (b0 < 0) return null;
	const lead = matchLeadingOpenTag(String(content[textIndices[b0]].text ?? ""), names);
	if (!lead) return null;
	const tagPattern = new RegExp(`<(\\/)?${escapeTag(lead.tag)}>`, "gi");
	let depth = 1;
	for (let k = b0; k < textIndices.length && depth > 0; k++) {
		const idx = textIndices[k];
		const text = String(content[idx].text ?? "");
		tagPattern.lastIndex = k === b0 ? lead.afterOpen : 0;
		for (let hit = tagPattern.exec(text); hit; hit = tagPattern.exec(text)) {
			depth += hit[1] ? -1 : 1;
			if (depth === 0) return { blockIndex: idx, end: hit.index + hit[0].length, closed: true };
		}
	}
	return stopReason === "length" ? { blockIndex: textIndices[b0], end: -1, closed: false } : null;
}

function trimAfterFence(text) {
	return text.startsWith("\n\n") ? text.slice(2) : text;
}

export function visibleTail(message) {
	const out = [];
	for (const block of message?.content ?? []) {
		if (block?.type === "thinking") continue;
		if (block?.type === "text") out.push({ kind: "text", block, text: String(block.text ?? "") });
		else out.push({ kind: "block", block });
	}
	return out;
}

export function tailBlocks(tail) {
	return tail.map((item) => (item.kind === "block" ? item.block : { ...item.block, text: item.text }));
}

export function tailWithCall(tail, target, thought) {
	return tail.map((item) =>
		item.kind === "block" && item.block === target
			? { kind: "block", block: { ...item.block, arguments: { ...item.block.arguments, thought } } }
			: item,
	);
}

export function withFence(tail, fence) {
	const first = tail.findIndex((item) => item.kind === "text");
	if (first < 0) return [{ kind: "block", block: { type: "text", text: fence } }, ...tail];
	const rest = tail[first].text;
	const text = rest === "" ? fence : `${fence}\n\n${rest}`;
	return [...tail.slice(0, first), { ...tail[first], text }, ...tail.slice(first + 1)];
}

export function splitTurn(message, names) {
	const { thinking, plaintext } = splitThinking(message, names);
	const tail = visibleTail(message);
	const texts = tail.filter((item) => item.kind === "text");
	const b0 = texts.findIndex((item) => item.text.trim() !== "");
	if (b0 < 0) return { thinking, plaintext, interior: "", hadFence: false, tail };

	const lead = matchLeadingOpenTag(texts[b0].text, names);
	if (!lead) return { thinking, plaintext, interior: "", hadFence: false, tail };

	const tagPattern = new RegExp(`<(\\/)?${escapeTag(lead.tag)}>`, "gi");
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

	const insideParts = [];
	for (let i = b0; i <= closeText; i++) {
		const item = texts[i];
		const from = startOf(i);
		const to = i === closeText ? closeStart : item.text.length;
		if (to > from) insideParts.push(item.text.slice(from, to));
	}
	const interior = mergeCotPieces(insideParts.map((part) => stripTags(part, names)));

	const survivors = [];
	let at = -1;
	for (const item of tail) {
		if (item.kind !== "text") {
			survivors.push(item);
			continue;
		}
		at += 1;
		if (at < b0 || at > closeText) {
			survivors.push(item);
			continue;
		}
		const rest = at === closeText ? item.text.slice(closeEnd) : "";
		survivors.push({ ...item, text: at === closeText ? trimAfterFence(rest) : "" });
	}
	return { thinking, plaintext, interior, hadFence: true, tail: survivors };
}
