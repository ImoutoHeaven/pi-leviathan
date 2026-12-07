import {
	afterCotPair,
	cotPair,
	cotText,
	failedStop,
	findLiveCotCall,
	isCotCall,
	mergeCotPieces,
	ownCot,
	pairId,
	splitThinking,
	splitTurn,
	stripTags,
	tailBlocks,
	tailWithCall,
	visibleTail,
	withFence,
} from "./cot.js";

export { ownCot };

// Mirrors Pi's exact same-model check in pi-ai/dist/api/transform-messages.js.
export function isSameModel(message, live) {
	return message?.provider === live?.provider && message?.api === live?.api && message?.model === live?.id;
}

export function forgeOne(message, live, spec, index = 0, names = [spec?.name]) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return null;
	if (failedStop(message)) return null;
	if (isSameModel(message, live)) return null;
	if (message.content.some((b) => isCotCall(b, names))) return null;

	const alreadyExtracted = message.forgedCot === true;
	const { thinking, interior, hadFence, tail } = alreadyExtracted
		? { ...splitThinking(message, names), interior: "", hadFence: false, tail: visibleTail(message) }
		: splitTurn(message, names);
	if (!thinking) return null;
	const thinkingBlocks = message.content.filter((b) => b?.type === "thinking");

	if (spec.form === "toolcall") {
		const liveIdx = findLiveCotCall(message.content, names);
		if (liveIdx >= 0) {
			const liveCall = message.content[liveIdx];
			const liveThought = stripTags(liveCall.arguments.thought, names).trim();
			const merged = mergeCotPieces([thinking, interior, liveThought]);
			if (!hadFence && merged === liveCall.arguments.thought) return null;
			const content = [...thinkingBlocks, ...tailBlocks(tailWithCall(tail, liveCall, merged))];
			return [{ ...message, content, forgedCot: true }];
		}
		const cot = mergeCotPieces([thinking, interior]);
		if (!cot || (hadFence && cot === interior)) return null;
		const standalone = tail.every((item) => item.kind === "text" && item.text === "" && !item.block?.textSignature);
		const pair = cotPair(cot, spec.name, pairId(`${index}\u0000${cot}`, message, standalone), message);
		if (standalone) return pair;
		return [...pair, hadFence ? { ...message, content: [...thinkingBlocks, ...tailBlocks(tail)], forgedCot: true } : message];
	}

	const cot = mergeCotPieces([thinking, interior]);
	if (!cot || (hadFence && cot === interior)) return null;
	const content = [...thinkingBlocks, ...tailBlocks(withFence(tail, cotText(cot, spec.name)))];
	const nextMsg = { ...message, content };
	delete nextMsg.forgedCot;
	return [nextMsg];
}

export function forgeHistory(messages, live, spec, names = [spec?.name]) {
	if (!Array.isArray(messages) || !live?.provider || !live?.id || !spec) return messages;
	let changed = false;
	const out = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (afterCotPair(messages, index, names)) {
			out.push(message);
			continue;
		}
		const forged = forgeOne(message, live, spec, index, names);
		if (!forged) {
			out.push(message);
			continue;
		}
		changed = true;
		out.push(...forged);
	}
	return changed ? out : messages;
}

export function prefixStable(previous, next) {
	const shared = Math.min(previous.length, next.length);
	for (let i = 0; i < shared; i++) {
		if (JSON.stringify(previous[i]) !== JSON.stringify(next[i])) return i;
	}
	return null;
}
