import {
	afterCotPair,
	cotPair,
	cotText,
	failedStop,
	findLiveCotCall,
	isCotCall,
	isCotPairMessage,
	mergeCotPieces,
	pairId,
	splitThinking,
	splitTurn,
	stripTags,
	toStandalonePair,
	visibleTail,
	withFence,
} from "./cot.js";
import { isSameModel } from "./forge.js";

const NUL = "\u0000";

function sameBlocks(a, b) {
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function scrubTextBlock(block, text) {
	if (block?.type === "text" && block.textSignature === undefined && block.text === text) return block;
	const next = block?.type === "text" ? { ...block, text } : { type: "text", text };
	delete next.textSignature;
	return next;
}

function scrubOtherBlock(block) {
	if (block?.type !== "toolCall") return block;
	if (block.thoughtSignature === undefined && block.namespace === undefined) return block;
	const next = { ...block };
	delete next.thoughtSignature;
	delete next.namespace;
	return next;
}

function tailContent(tail) {
	return tail
		.map((item) => (item.kind === "block" ? scrubOtherBlock(item.block) : scrubTextBlock(item.block, item.text)))
		.filter((block) => block.type !== "text" || block.text !== "");
}

function tailWithMergedCall(tail, target, mergedThought) {
	return tail.map((item) => {
		if (item.kind !== "block" || item.block !== target) return item;
		const clean = scrubOtherBlock(item.block);
		return clean.arguments?.thought === mergedThought
			? { kind: "block", block: clean }
			: { kind: "block", block: { ...clean, arguments: { ...clean.arguments, thought: mergedThought } } };
	});
}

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

export function transcribeOne(message, spec, names, index = 0, options = {}) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
	if (failedStop(message)) return message;
	if (isCotPairMessage(message, names)) {
		const cleaned = message.content.map((b) => (b?.type === "text" ? scrubTextBlock(b, b.text) : scrubOtherBlock(b)));
		return scrubEnvelope(message, cleaned);
	}
	if (message.model === "" && !message.content.some((b) => b?.type === "thinking")) {
		const content = tailContent(visibleTail(message));
		return content.length === 0 ? [] : scrubEnvelope(message, content);
	}

	const { mode, live, forge } = resolveOptions(options);
	const isForeign = Boolean(live && !isSameModel(message, live));
	const useThinking = !isForeign || forge;
	const alreadyExtracted = message.forgedCot === true;
	const { thinking, plaintext, interior, tail } = alreadyExtracted
		? { ...splitThinking(message, names), interior: "", tail: visibleTail(message) }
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
		if (!cot) return rest.length === 0 ? [] : scrubEnvelope(message, rest);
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

function mergeIntoPair(pair, reasoning, names) {
	const call = pair.content.find((block) => isCotCall(block, names));
	if (!call || typeof call.arguments?.thought !== "string") return null;
	const existing = stripTags(call.arguments.thought, names).trim();
	const incoming = stripTags(reasoning, names).trim();
	const cot = mergeCotPieces([existing, incoming]);
	const nextCall =
		cot && cot !== call.arguments.thought
			? { ...scrubOtherBlock(call), arguments: { ...call.arguments, thought: cot } }
			: scrubOtherBlock(call);
	const nextContent = nextCall === call ? pair.content : pair.content.map((b) => (b === call ? nextCall : b));
	const done = scrubEnvelope(pair, nextContent);
	return done === pair ? null : done;
}

export function transcribeHistory(messages, spec, names, options = {}) {
	if (!Array.isArray(messages) || !spec) return messages;
	const { mode, live, forge } = resolveOptions(options);
	let changed = false;
	const out = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		const pair = afterCotPair(messages, index, names) ? out[out.length - 2] : null;
		if (pair && message?.role === "assistant" && Array.isArray(message.content)) {
			const isForeign = Boolean(live && !isSameModel(message, live));
			const useThinking = !isForeign || forge;
			const alreadyExtracted = message.model === "" || message.forgedCot === true;
			const { thinking, plaintext, interior, tail } = alreadyExtracted
				? { ...splitThinking(message, names), interior: "", tail: visibleTail(message) }
				: splitTurn(message, names);
			const thinkingPart = resolveThinkingPart(thinking, plaintext, mode, useThinking);
			const cot = mergeCotPieces([thinkingPart, interior]);
			const updatedPair = cot ? mergeIntoPair(pair, cot, names) : null;
			const nextPair =
				updatedPair ??
				scrubEnvelope(
					pair,
					pair.content.map((b) => (b?.type === "text" ? scrubTextBlock(b, b.text) : scrubOtherBlock(b))),
				);
			if (nextPair !== pair) {
				out[out.length - 2] = nextPair;
				changed = true;
			}
			const rest = tailContent(tail);
			if (rest.length === 0) {
				const promoted = toStandalonePair(out[out.length - 2], out[out.length - 1], names);
				if (promoted) {
					out[out.length - 2] = promoted[0];
					out[out.length - 1] = promoted[1];
				}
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
