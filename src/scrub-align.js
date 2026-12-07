import { BJOIN, stripWritten } from "./scrub-codec.js";
import { joinVariant } from "./scrub-generated.js";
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

const CASE_EQUIV_CACHE = new Map();

function caseVariants(ch) {
	const cached = CASE_EQUIV_CACHE.get(ch);
	if (cached) return cached;
	const group = [];
	if (ch.length === 2) {
		group.push(ch);
		const up = ch.toUpperCase();
		if (up !== ch && up.length === 2 && !group.includes(up)) group.push(up);
		const lo = ch.toLowerCase();
		if (lo !== ch && lo.length === 2 && !group.includes(lo)) group.push(lo);
	} else {
		const re = new RegExp(`^(?:${ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})$`, "iu");
		for (let cp = 0; cp <= 0xffff; cp++) {
			if (cp >= 0xd800 && cp <= 0xdfff) continue;
			const candidate = String.fromCharCode(cp);
			if (re.test(candidate)) group.push(candidate);
		}
	}
	const frozen = Object.freeze(group);
	for (const member of frozen) CASE_EQUIV_CACHE.set(member, frozen);
	return frozen;
}

function repairCaseWitness(candidate, editFrom, editTo, head, spec) {
	if (editFrom >= editTo) return undefined;
	const sensitive = spec.rules.filter((rule) => rule.framed && !rule.ignoreCase);
	if (sensitive.length === 0) return undefined;
	const budget = { left: 16 };
	const seen = new Set([candidate]);
	const search = (current) => {
		if (budget.left <= 0) return undefined;
		const positions = new Set();
		for (const rule of sensitive) {
			const len = rule.match.length;
			const minStart = Math.max(0, editFrom - len + 1);
			for (let found = current.indexOf(rule.match, minStart); found >= 0 && found < editTo; found = current.indexOf(rule.match, found + 1)) {
				let pos = Math.max(found, editFrom);
				const to = Math.min(found + len, editTo);
				if (pos > 0 && current.charCodeAt(pos) >= 0xdc00 && current.charCodeAt(pos) <= 0xdfff) pos += 1;
				while (pos < to) {
					const ch = String.fromCodePoint(current.codePointAt(pos));
					if (caseVariants(ch).length > 1) positions.add(pos);
					pos += ch.length;
				}
			}
		}
		if (positions.size === 0) return undefined;
		for (const pos of positions) {
			if (budget.left <= 0) break;
			const ch = String.fromCodePoint(current.codePointAt(pos));
			for (const alt of caseVariants(ch)) {
				if (alt === ch || budget.left <= 0) continue;
				const next = current.slice(0, pos) + alt + current.slice(pos + ch.length);
				if (seen.has(next)) continue;
				seen.add(next);
				budget.left -= 1;
				if (scrubText(next, spec) === head) return next;
				const deeper = search(next);
				if (deeper !== undefined) return deeper;
			}
		}
		return undefined;
	};
	return search(candidate);
}

function witnessedBy(head, spec, starts, compose, mapRange) {
	const verify = (candidate) => (scrubText(candidate, spec) === head ? candidate : undefined);
	for (const at of starts) {
		const hit = verify(compose(head, at));
		if (hit !== undefined) return hit;
	}
	const view = (text, at, length, decoded) => text.slice(0, at) + decoded + text.slice(at + length);
	const viewHoldsHead = (decoded, editStart, editEnd, allowCaseRepair) => {
		for (const position of separatorStarts(decoded)) {
			const candidate = compose(decoded, position);
			const hit = verify(candidate);
			if (hit !== undefined) return hit;
			if (allowCaseRepair && mapRange) {
				const [from, to] = mapRange(editStart, editEnd, position);
				const repaired = repairCaseWitness(candidate, from, to, head, spec);
				if (repaired !== undefined) return repaired;
			}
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
					const found = viewHoldsHead(view(head, start, atom.atom.length, stripWritten(hit)), 0, 0, false);
					if (found !== undefined) return found;
				}
			}
			continue;
		}
		const joined = atom.ignoreCase && spec.generated ? joinVariant(source) : source;
		const variants = joined === source ? [source] : [source, joined];
		for (let start = head.indexOf(atom.atom); start >= 0; start = head.indexOf(atom.atom, start + 1)) {
			for (const decoded of variants) {
				const found = viewHoldsHead(
					view(head, start, atom.atom.length, decoded),
					start,
					start + decoded.length,
					Boolean(atom.ignoreCase),
				);
				if (found !== undefined) return found;
			}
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
	return witnessedBy(
		text,
		spec,
		separatorStarts(text),
		(view, position) => said + view.slice(position),
		(r0, r1, position) => [said.length + Math.max(r0, position) - position, said.length + Math.max(r1, position) - position],
	);
}

export function guidanceWitness(block, existing, spec) {
	const said = String(block ?? "");
	const head = String(existing ?? "");
	const tail = (value) => value === said || value.endsWith(`\n\n${said}`);
	if (tail(head)) return head;
	if (!spec) return undefined;
	const projected = scrubText(said, spec);
	if (projected === head) return said;
	if (head.endsWith(`\n\n${projected}`)) return `${head.slice(0, -projected.length)}${said}`;
	return witnessedBy(
		head,
		spec,
		separatorStarts(head),
		(view, position) => `${view.slice(0, position)}\n\n${said}`,
		(r0, r1, position) => [Math.min(r0, position), Math.min(r1, position)],
	);
}

export function guidanceAligned(block, existing, spec) {
	return guidanceWitness(block, existing, spec) !== undefined;
}
