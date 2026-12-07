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

export function beatText(text, turn) {
	const rest = stripTrailingMarkers(String(text ?? "")).trimEnd();
	return rest ? `${rest}\n[turn ${turn}]` : `[turn ${turn}]`;
}

function lastVisibleTextIndex(content) {
	let last = -1;
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (block?.type === "text" && stripTrailingMarkers(String(block.text ?? "")).trim() !== "") last = i;
	}
	return last;
}

export function beatOne(message, turn) {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
	const last = lastVisibleTextIndex(message.content);
	if (last < 0) return message;
	const next = message.content.slice();
	const text = beatText(next[last].text, turn);
	if (text === next[last].text) return message;
	next[last] = { ...next[last], text };
	return { ...message, content: next };
}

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

export function beatClear(messages) {
	if (!Array.isArray(messages)) return messages;
	let changed = false;
	const out = messages.map((message) => {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
		const last = lastVisibleTextIndex(message.content);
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
