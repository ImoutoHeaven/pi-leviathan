import { failedStop, isCotPairMessage, locateLeadingCot } from "./cot.js";

function escapeTag(name) {
	return String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function emitText(text, name) {
	return `<${name}>\n${text}\n</${name}>`;
}

function isBalancedInner(inner, tag) {
	const pattern = new RegExp(`<(\\/)?${escapeTag(tag)}>`, "gi");
	let depth = 0;
	for (let hit = pattern.exec(inner); hit; hit = pattern.exec(inner)) {
		depth += hit[1] ? -1 : 1;
		if (depth < 0) return false;
	}
	return depth === 0;
}

function matchOuterEmit(text, names) {
	const lead = /^(\s*)<([A-Za-z][A-Za-z0-9_-]*)>/.exec(text);
	if (!lead) return null;
	const tag = lead[2].toLowerCase();
	if (!(names ?? []).some((name) => String(name).toLowerCase() === tag)) return null;
	const tail = new RegExp(`</${escapeTag(tag)}>(\\s*)$`, "i").exec(text.slice(lead[0].length));
	if (!tail) return null;
	const inner = text.slice(lead[0].length, lead[0].length + tail.index);
	return { tag, leading: lead[1], inner, trailing: tail[1] };
}

function hasStandardShell(inner) {
	return inner.length >= 2 && inner.startsWith("\n") && inner.endsWith("\n");
}

function unwrapBody(inner) {
	return hasStandardShell(inner) ? inner.slice(1, -1) : inner;
}

function wrapVisible(text, targetName, emitNames) {
	if (text.trim() === "") return text;
	const outer = matchOuterEmit(text, emitNames);
	if (outer) {
		if (outer.tag === targetName.toLowerCase()) return text;
		if (hasStandardShell(outer.inner) || isBalancedInner(outer.inner, outer.tag)) {
			return `${outer.leading}${emitText(unwrapBody(outer.inner), targetName)}${outer.trailing}`;
		}
	}
	const leading = /^\s*/.exec(text)[0];
	const trailing = /\s*$/.exec(text)[0];
	const core = text.slice(leading.length, text.length - trailing.length);
	return `${leading}${emitText(core, targetName)}${trailing}`;
}

function rewriteBlock(block, text) {
	if (block.text === text) return block;
	const next = { ...block, text };
	delete next.textSignature;
	return next;
}

export function emitOne(message, spec, emitNames = [spec?.name], cotNames = []) {
	if (!spec || message?.role !== "assistant" || !Array.isArray(message.content)) return message;
	if (failedStop(message)) return message;
	if (isCotPairMessage(message, cotNames)) return message;

	const cotEnd = locateLeadingCot(message.content, cotNames, message.stopReason);
	if (cotEnd && !cotEnd.closed) return message;

	let changed = false;
	const out = message.content.slice();
	for (let i = 0; i < out.length; i++) {
		const block = out[i];
		if (block?.type !== "text") continue;
		if (cotEnd && i < cotEnd.blockIndex) continue;
		const raw = String(block.text ?? "");
		let nextText;
		if (cotEnd && i === cotEnd.blockIndex) {
			const prefix = raw.slice(0, cotEnd.end);
			const after = raw.slice(cotEnd.end);
			nextText = after.trim() === "" ? raw : prefix + wrapVisible(after, spec.name, emitNames);
		} else {
			nextText = wrapVisible(raw, spec.name, emitNames);
		}
		if (nextText === raw) continue;
		out[i] = rewriteBlock(block, nextText);
		changed = true;
	}
	return changed ? { ...message, content: out } : message;
}

export function emitHistory(messages, spec, emitNames = [spec?.name], cotNames = []) {
	if (!Array.isArray(messages) || !spec) return messages;
	let changed = false;
	const out = messages.map((message) => {
		const next = emitOne(message, spec, emitNames, cotNames);
		if (next === message) return message;
		changed = true;
		return next;
	});
	return changed ? out : messages;
}
