import { BJOIN, stripWritten } from "./scrub-codec.js";
import { scrubText, spans } from "./scrub.js";

const WHITESPACE = /\s/;

function separatorStarts(text) {
	const starts = [];
	let at = 0;
	while (at < text.length) {
		if (!WHITESPACE.test(text[at])) {
			at += 1;
			continue;
		}
		const from = at;
		let holdsLF = false;
		while (at < text.length && WHITESPACE.test(text[at])) {
			if (text[at] === "\n") holdsLF = true;
			at += 1;
		}
		if (holdsLF) for (let position = from; position < at; position++) starts.push(position);
	}
	return starts;
}

function ownsEnd(text, said) {
	return text.startsWith(said) && (text.length === said.length || /^\s*\n/.test(text.slice(said.length)));
}

function decodeCrossing(text, at, spec) {
	let cursor = 0;
	let out = "";
	let found = false;
	for (const span of spans(text, spec)) {
		if (span.text !== undefined) {
			out += span.text;
			cursor += span.text.length;
			continue;
		}
		const end = cursor + span.atom.length;
		if (!found && cursor < at && at < end) {
			const source = span.loose ? stripWritten(span.atom) : spec.atomSourceWord.get(span.atom);
			if (typeof source !== "string") return undefined;
			out += source;
			found = true;
		} else out += span.atom;
		cursor = end;
	}
	return found ? out : undefined;
}

function witnessedBy(head, spec, starts, compose) {
	const verify = (candidate) => (scrubText(candidate, spec) === head ? candidate : undefined);
	for (const at of starts) {
		const hit = verify(compose(head, at));
		if (hit !== undefined) return hit;
	}
	const view = (text, at, length, decoded) => text.slice(0, at) + decoded + text.slice(at + length);
	const viewHoldsHead = (decoded) => {
		for (const position of separatorStarts(decoded)) {
			const hit = verify(compose(decoded, position));
			if (hit !== undefined) return hit;
		}
		return undefined;
	};
	for (const atom of spec.atoms) {
		const source = atom.loose ? stripWritten(atom.atom) : spec.atomSourceWord.get(atom.atom);
		if (typeof source !== "string" || !source.includes("\n")) continue;
		if (atom.loose) {
			for (let offset = 0; offset < atom.atom.length; offset++) {
				if (atom.atom[offset] !== "\n") continue;
				for (const at of starts) {
					const start = at - offset;
					if (start < 0 || start + atom.atom.length > head.length) continue;
					const hit = head.slice(start, start + atom.atom.length);
					if (!atom.test.test(hit)) continue;
					const found = viewHoldsHead(view(head, start, atom.atom.length, stripWritten(hit)));
					if (found !== undefined) return found;
				}
			}
			continue;
		}
		for (let start = head.indexOf(atom.atom); start >= 0; start = head.indexOf(atom.atom, start + 1)) {
			const found = viewHoldsHead(view(head, start, atom.atom.length, source));
			if (found !== undefined) return found;
		}
	}
	return undefined;
}

export function personaAligned(persona, existing, spec) {
	const said = String(persona ?? "");
	const head = String(existing ?? "");
	if (head === said) return true;
	if (ownsEnd(head, said)) return true;
	if (!spec) return false;
	if (head[0] !== said[0] && head[0] !== BJOIN) return false;
	const projected = scrubText(said, spec);
	if (projected === head) return true;
	if (head.startsWith(projected)) {
		const suffix = head.slice(projected.length);
		if (/^\s*\n/.test(suffix) && scrubText(said + suffix, spec) === head) return true;
	}
	return personaWitness(said, head, spec) !== undefined;
}

export function personaWitness(persona, head, spec) {
	const said = String(persona ?? "");
	const text = String(head ?? "");
	if (said.length === 0) return undefined;
	if (text === said) return text;
	if (!spec) return ownsEnd(text, said) ? text : undefined;
	const crossing = decodeCrossing(text, said.length, spec);
	if (crossing !== undefined && ownsEnd(crossing, said) && scrubText(crossing, spec) === text) return crossing;
	if (ownsEnd(text, said)) return text;
	if (scrubText(said, spec) === text) return said;
	return witnessedBy(text, spec, separatorStarts(text), (view, position) => said + view.slice(position));
}

export function guidanceAligned(block, existing, spec) {
	const said = String(block ?? "");
	const head = String(existing ?? "");
	const tail = (value) => value === said || value.endsWith(`\n\n${said}`);
	if (tail(head)) return true;
	if (!spec) return false;
	const projected = scrubText(said, spec);
	if (projected === head || head.endsWith(`\n\n${projected}`)) return true;
	return witnessedBy(head, spec, separatorStarts(head), (view, position) => `${view.slice(0, position)}\n\n${said}`) !== undefined;
}
