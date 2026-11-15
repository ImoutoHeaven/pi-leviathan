/**
 * The eighth slot: the outbound text rewrite.
 *
 * A gateway that pattern-matches a system prompt answers with a fabricated quota error instead of a
 * model reply, and the only thing that changes its mind is the bytes it reads. `scrub` is that byte
 * rewrite: every match in the resolved rule file is obfuscated before the request leaves, and
 * nothing else about the request changes.
 *
 * Three properties make it safe to keep switched on.
 *
 * Pure: the rewrite is computed on the outbound message array and never written back to the
 * transcript. The transcript keeps the original text, so every turn recomputes the same output from
 * the same input and no second pass has anything to accumulate.
 *
 * Idempotent by construction. The four obfuscating actions insert one of three markers and change no
 * other character, and a complete current rule output is atomic, so a second pass lands on the bytes
 * of the first. That holds on the file's own output, not on arbitrary text: an input that already
 * carries a marker of its own is the author's text, and stripping markers from it would not give it
 * back. The fifth action, `replace`, swaps the words, so it carries a frame of its own: the
 * replacement travels as `U+2060 text U+2060 U+200B`, and a load-time table maps that frame back to
 * the word it replaced. Nothing in the set deletes, because a delete lets its neighbours meet and no
 * marker can undo that.
 *
 * Content-deterministic: the same input always yields the same bytes, because every action is a
 * function of the matched text alone. No random marker position, no hash. This is what keeps a
 * prompt-cache prefix stable across turns while the slot is on.
 *
 * Scope is a property of the file, not a second config slot: `scope: system` rewrites the whole
 * system prompt, `scope: system+user` adds user messages. Assistant and toolResult messages are
 * never touched, and neither is a `thinking` block, because a rewritten block loses the signature a
 * cross-model replay depends on.
 */

import { createRequire } from "node:module";
import { basename } from "node:path";
import { cachedFile } from "./turns.js";

/** U+200B, the zero-width space: the marker that survives the widest range of gateways. */
export const ZW = "\u200b";
/** U+00AD, a soft hyphen: an intra-word break a tokenizer keeps inside the word. */
export const SHY = "\u00ad";
/** U+034F, the combining grapheme joiner. Kept because some gateways accept it; not all do. */
export const CGJ = "\u034f";
/**
 * U+2060, the word joiner, and U+200B, the zero-width space.
 *
 * A written replacement travels as `J + text + J + ZW`. The trailing ZW is what makes the frame
 * unambiguous: while unknown markers stay literal, `J + commerce + BUSINESS` and
 * `BUSINESS + commerce + J` would otherwise encode to the same bytes, because the untagged pair cannot
 * tell its own closer from a stray one. The closer is `J + ZW`, which no stray byte pattern produces.
 */
export const BJOIN = "\u2060";
/** The closing half of a replacement frame. */
export const FRAME_CLOSE = `${BJOIN}${ZW}`;

/** Every invisible a text may carry for its own reasons, for matching a code a model typed through a rewrite. */
const INVISIBLES = /[\u200b\u200c\u200d\u2060\ufeff\u00ad\u034f\u180e]/g;

/**
 * The markers this file writes, and only those: U+200B from `zw` and `first`, U+00AD from `soft`,
 * U+034F from `cgj`.
 *
 * A token can carry an invisible for its own reasons: a ZWJ inside an emoji, a BOM at the head of a
 * pasted file. Counting any of those as "already rewritten" would let a real trigger in the same
 * token pass unscrubbed, so only a marker this file could have written counts as evidence that it
 * did.
 */
const WRITTEN_MARK = /[\u200b\u00ad\u034f]/;

/** Every marker a rule can write, for the strip that takes them all off at once. */
const WRITTEN_MARK_ALL = /[\u200b\u00ad\u034f]/g;

/** The text with only the markers this file writes removed. */
export function stripWritten(value) {
	return String(value ?? "").replace(WRITTEN_MARK_ALL, "");
}

/** The text with every invisible removed, so `N\u200bSFW` and `NSFW` compare equal. */
export function stripInvisible(value) {
	return String(value ?? "").replace(INVISIBLES, "");
}

/**
 * The actions, and what each does to the text it matched.
 *
 * Four of them insert a marker and change no other character. The fifth swaps the words and marks
 * the result with a frame, which is the only way a rewrite can stay reversible: without the frame, the
 * strip would have no way to tell a replacement from text the prompt itself contained.
 * `drop` is absent because emptying a match lets its neighbours meet, and no marker undoes a join.
 */
export const SCRUB_ACTIONS = Object.freeze(["zw", "first", "soft", "cgj", "replace"]);

/** The scopes, in widening order. `system` is the default because it is the whole threat surface. */
export const SCRUB_SCOPES = Object.freeze(["system", "system+user"]);

/** One rune, a marker, then the rest. A match with no word to hold the marker stays as it is. */
function markAfterFirst(text, marker) {
	const runes = [...text];
	if (runes.length < 2) return text;
	// The marker must touch a non-space character, or it stands alone as its own token.
	if (/^\s+$/.test(text)) return text;
	return runes[0] + marker + runes.slice(1).join("");
}

/**
 * Whether every marker in a rewritten string touches a non-space character.
 *
 * A marker with whitespace on both sides is a token on its own. Removing it would join the words
 * around it, so nothing can take it back off cleanly. No action may produce one, and the parser
 * refuses a rule that would: a match made only of whitespace.
 */
function marksTouchWords(marked) {
	const MARKERS = /[\u200b\u00ad\u034f]/;
	for (let at = 0; at < marked.length; at++) {
		if (!MARKERS.test(marked[at])) continue;
		const before = marked[at - 1];
		const after = marked[at + 1];
		if ((before === undefined || /\s/.test(before)) && (after === undefined || /\s/.test(after))) return false;
	}
	return true;
}

/**
 * The text one action produces for one match. Pure and total: an action that cannot apply returns
 * the match unchanged rather than throwing, so a rule file cannot break a run.
 *
 * The obfuscating actions insert a marker, and every marker lands touching a non-space character. A
 * marker of its own between two spaces is a token nothing can take back off cleanly, and the output
 * would no longer be this file's own work: a second pass would find the same match again. Keeping
 * each marker against a word is what makes a rewrite a fixed point.
 *
 * `replace` is the exception that proves the rule: its frame may sit next to whitespace, because a
 * frame is read as a unit rather than removed character by character.
 */
export function applyAction(action, text, replacement) {
	switch (action) {
		case "first":
			// A marker with whitespace on both sides would be a token of its own, which no strip can remove
			// without joining its neighbours, so a match that is only whitespace is left as it is.
			return markAfterFirst(text, ZW);
		case "zw":
			// After the gap when a word follows it, before the gap when the match ends on one. Either way
			// the marker sits against a word, and the gap itself is left exactly as written. A match made
			// only of whitespace has no word to hold the marker, so it stays as it is.
			if (!/\S/.test(text)) return text;
			if (!/\s/.test(text)) return markAfterFirst(text, ZW);
			return text.replace(/\s+/g, (gap, offset, whole) => {
				const followed = offset + gap.length < whole.length;
				return followed ? gap + ZW : ZW + gap;
			});
		case "soft":
			// A token of four runes or fewer has no byte to spare between its letters, so it stays as it is.
			return text.replace(/\S+/g, (token) => {
				const runes = [...token];
				if (runes.length <= 4) return token;
				return runes[0] + runes[1] + SHY + runes.slice(2).join("");
			});
		case "cgj":
			return text.replace(/\S+/g, (token) => markAfterFirst(token, CGJ));
		case "replace":
			// The frame wraps the whole match, whitespace included, and closes with `J + ZW`, so the reverse
			// map is exact and no stray marker can imitate a closer.
			return typeof replacement === "string" && replacement.length > 0 ? BJOIN + replacement + FRAME_CLOSE : text;
		default:
			return text;
	}
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * One parsed file. `rules` keeps the compiled order for reporting; `regex`, `matchers` and the
 * atom table carry the actual work, so a request is one scan with no per-turn compilation.
 */
function build(scope, rules) {
	const sorted = [...rules].sort((a, b) => {
		const length = b.match.length - a.match.length;
		if (length !== 0) return length;
		return a.match < b.match ? -1 : a.match > b.match ? 1 : 0;
	});
	// `(?!)` never matches, so a file with no rules rewrites nothing instead of matching every gap.
	const source = sorted.map((rule) => escapeRegExp(rule.match)).join("|") || "(?!)";
	const regex = new RegExp(source, "giu");
	const anyMatch = new RegExp(source, "iu");
	// One anchored, case-insensitive test per rule, in the same order the scan uses. The lookup cannot be
	// keyed by a lowered string: `/iu` folds a match to its rule through Unicode case folding, and
	// lowercasing is not that relation — `\u017fCOPE` folds to `Scope` while lowering to `\u017fcope`.
	// Asking each rule whether it is the spelling at hand keeps one definition of sameness.
	const matchers = sorted.map((rule) => ({ rule, test: new RegExp(`^(?:${escapeRegExp(rule.match)})$`, "iu") }));
	// Replacement text back to the word it replaced, keyed by the exact spelling the file wrote. The
	// request inverse reads it exactly, because a frame is only reversible at the spelling its own rule
	// produced; the gate folds case on its side, where a code the model echoed back is expected to
	// arrive in any case. One entry per `replace` rule; the parser refuses a file where two of them name
	// the same text, because then the answer would not be a function.
	const reverse = new Map();
	for (const rule of sorted) if (rule.action === "replace") reverse.set(rule.text, rule.match);
	// The complete canonical output of every current rule, spelled once at load, as the shape the rule
	// leaves behind. A span equal to one of these is the file's own work, so it is atomic: a raw match
	// never crosses into it and nothing rewrites it again.
	//
	// The four obfuscating actions fire on any spelling (`/iu`) and keep the letters they found, so
	// their output is recognised in every case the rule can produce. `replace` fires only on the exact
	// spelling the file wrote, so its frame is atomically recognised only at that spelling.
	const atomSourceWord = new Map();
	const atoms = [];
	for (const rule of sorted) {
		const atom = applyAction(rule.action, rule.match, rule.text);
		if (typeof atom !== "string" || atom === rule.match) continue;
		const loose = rule.action !== "replace";
		if (!loose && !atomSourceWord.has(atom)) atomSourceWord.set(atom, rule.match);
		// Deduplicated by bytes only. `Scope` and `ſCOPE` are two exact replacement outputs of two rules,
		// and `/iu` calls them one spelling; folding them here would leave the second frame with no inverse.
		if (atoms.some((known) => known.atom === atom)) continue;
		atoms.push({ atom, loose, test: new RegExp(`^(?:${escapeRegExp(atom)})$`, "iu") });
	}
	// Longest first, so a shorter rule can never claim the head of a longer rule's canonical output.
	const atomPattern = atoms
		.slice()
		.sort((a, b) => b.atom.length - a.atom.length)
		.map((entry) => escapeRegExp(entry.atom))
		.join("|") || "(?!)";
	return {
		scope,
		rules: sorted,
		regex,
		anyMatch,
		matchers,
		reverse,
		atomSourceWord,
		atoms,
		atomRegex: new RegExp(atomPattern, "giu"),
	};
}

/**
 * Every rule applied once, in one alternation scan.
 *
 * Longest match first, for correctness inside this pass: `NSFW_CSAM` and `CSAM` both match at one
 * position, and the longer spelling has to win there or the output reads as a half-rewritten code.
 * What makes a second pass a no-op is upstream: a complete output of a current rule is atomic, so the
 * scan never sees the bytes it wrote.
 *
 * The scan is case-insensitive. An obfuscating action survives that, because a marker is the same work
 * in any case and it keeps the letters it read. A swap loses the spelling it read, since the reverse
 * table holds a replacement and the one word the file named, and nothing about case. So a swap fires
 * only on the spelling the file wrote.
 */
function rewriteIn(text, spec) {
	return text.replace(spec.regex, (matched) => {
		// A swap fires only on the spelling the file wrote; an obfuscating rule fires on any case-folded
		// spelling, because the marker is the same work there and the letters it found are kept.
		const found = spec.matchers.find((entry) => (entry.rule.action === "replace" ? matched === entry.rule.match : entry.test.test(matched)));
		if (!found) return matched;
		return applyAction(found.rule.action, matched, found.rule.text);
	});
}

/**
 * The text cut into the spans the rewrite works on: plain bytes, and complete canonical spans.
 *
 * A span that equals a current rule's own canonical output is atomic — it comes out before the plain
 * text is scanned, so a raw match can never cross into it and rewrite a byte the file wrote. Anything
 * else, joiners included, is plain text kept exactly where it sits.
 */
function spans(text, spec) {
	const out = [];
	let at = 0;
	const regex = spec.atomRegex;
	regex.lastIndex = 0;
	for (let hit = regex.exec(text); hit; hit = regex.exec(text)) {
		// The exact spelling wins; a case-folded variant is this file's own work only for an action that
		// keeps the letters it read.
		const entry = spec.atoms.find((known) => known.atom === hit[0]) ?? spec.atoms.find((known) => known.loose && known.test.test(hit[0]));
		// A `replace` frame is this file's own only at the spelling its rule wrote; any other case is the
		// author's text and is scanned as plain bytes.
		if (!entry || (!entry.loose && hit[0] !== entry.atom)) continue;
		if (hit.index > at) out.push({ text: text.slice(at, hit.index) });
		out.push({ atom: hit[0], loose: entry.loose });
		at = hit.index + hit[0].length;
	}
	if (at < text.length) out.push({ text: text.slice(at) });
	return out;
}

/**
 * One string, rewritten once. Complete canonical spans come out untouched and every other byte is
 * scanned by the rules.
 *
 * A span already equal to a current rule's own output is the whole reason a second pass is the first:
 * the marker actions and the frames are that output, and nothing inside them is left to find. A span
 * the current file does not produce is treated as plain text, so an unknown joiner keeps its bytes.
 *
 * The scan never strips a marker before matching, so an authored invisible stays exactly where the
 * author put it and a word beside it is still rewritten.
 */
export function scrubText(text, spec) {
	if (!spec || typeof text !== "string" || text.length === 0) return text;
	const parts = spans(text, spec);
	if (parts.length === 1 && parts[0].text !== undefined) return rewriteIn(parts[0].text, spec);
	return parts.map((span) => (span.text !== undefined ? rewriteIn(span.text, spec) : span.atom)).join("");
}
/** Whitespace, for the runs a separator may sit in. */
const WHITESPACE = /\s/;

/**
 * Every position inside a whitespace run that contains an LF.
 *
 * A separator between the persona and the text after it is one of these: the writer's two LFs, a
 * single LF, or spaces before an LF. The run is scanned once, so a candidate is enumerated without
 * rescanning the whitespace for every newline in it.
 */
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
	// Nearest to the persona's own end first: the writer's separator is the likely one.
	return starts;
}

/**
 * Whether an existing system head still says the persona this request would write.
 *
 * The first answer is the raw boundary: the head is the persona, or the persona followed by
 * whitespace that includes an LF. That covers every head this file writes unscrubbed.
 *
 * With `scrub` on, the head is a projection, and the inverse cannot answer instead: with authored
 * partial markers `stripScrub(scrubText(x))` need not return `x`, so undoing twice reports a
 * duplicate where there is none. Every answer below is therefore forward-verified: the persona plus
 * some candidate suffix is put through `scrubText` and has to reproduce the head exactly.
 *
 * The suffixes tried are the head's own separator runs, held both raw and selectively decoded one
 * current atom at a time. The decoded view keeps the rest of the head, so the encoded tail stays
 * byte-exact when only the join was consumed by a rule. A candidate is never taken as proof on its
 * own; only the forward comparison is.
 *
 * The common case — the head the persona alone produces, with a separator and the text the writer put
 * after it — is answered first: the head's own suffix is forwarded through the rules once. On a long
 * persona that is one scan instead of one per separator position. It is still a forward verification,
 * not a prefix test: the separator shape must hold and the produced bytes must equal the head.
 */
export function personaAligned(persona, existing, spec) {
	const said = String(persona ?? "");
	const head = String(existing ?? "");
	if (head === said) return true;
	if (ownsEnd(head, said)) return true;
	if (!spec) return false;
	// A projected head starts with the persona's first rune, or with a frame where a replacement rule
	// rewrote the persona's first word.
	if (head[0] !== said[0] && head[0] !== BJOIN) return false;
	const projected = scrubText(said, spec);
	if (projected === head) return true;
	// The head this file writes is the persona followed by its own two LFs and what came after it, so one
	// forward pass over that suffix answers the steady case. A rule that consumed the join rewrites the
	// joined text differently from the persona alone, and this pass fails for it — the searches below are
	// what handle that, and they stay exactly as they were.
	if (head.startsWith(projected)) {
		const suffix = head.slice(projected.length);
		if (/^\s*\n/.test(suffix) && scrubText(said + suffix, spec) === head) return true;
	}
	// The join may be rewritten as one match with what follows it, so the suffix comes from the head.
	return personaWitness(said, head, spec) !== undefined;
}

/**
 * Whether a head that begins with `said` ends the persona at a boundary this file owns: the end of the
 * head itself, or whitespace that includes an LF. A bare prefix is another word — `P` is a prefix of `PX`,
 * and a persona written inside that word would split it.
 */
function ownsEnd(text, said) {
	return text.startsWith(said) && (text.length === said.length || /^\s*\n/.test(text.slice(said.length)));
}

/**
 * The current text a head was written from, when that text begins with the known persona — or `undefined`.
 *
 * This is the whole known-persona answer: the persona plus a suffix taken from the head, put through the
 * rules, has to reproduce the head exactly. What comes back is that candidate, so a caller can compose at
 * the persona's own boundary and let the rewrite of the request finish the job. The tail is taken from the
 * head as it stands, never decoded wholesale, so an authored marker there is not merged into its
 * neighbours.
 *
 * A head that merely starts with the persona's projection is not an answer: the projection of the persona
 * alone is not the persona's own boundary, and a rule may have rewritten a longer span that happens to
 * begin the same way. Neither is a candidate whose own end is a bare prefix of the next word: a rule that
 * roundtrips through a frame does not make `PX` into `P` followed by something.
 */
export function personaWitness(persona, head, spec) {
	const said = String(persona ?? "");
	const text = String(head ?? "");
	if (said.length === 0) return undefined;
	if (text === said) return text;
	if (!spec) return ownsEnd(text, said) ? text : undefined;
	// A current atom that straddles the persona's own end comes first: the visible prefix is that atom's
	// own letters, and composing inside them would split it and leave a stale marker in the tail.
	const crossing = decodeCrossing(text, said.length, spec);
	if (crossing !== undefined && ownsEnd(crossing, said) && scrubText(crossing, spec) === text) return crossing;
	if (ownsEnd(text, said)) return text;
	// The head may be the persona's own projection with nothing after it, which leaves no separator to
	// enumerate: the persona is what it was written from.
	if (scrubText(said, spec) === text) return said;
	return witnessedBy(text, spec, separatorStarts(text), (view, position) => said + view.slice(position));
}
/**
 * The head with the one current atom that covers `at` read back to its source word, or `undefined`.
 *
 * A rule may write an atom over a span that holds the persona's own end, and then the bytes on both sides
 * belong to that one atom: the head's own text shows the persona only because the atom happens to keep its
 * letters. Reading that atom back — and no other byte — says where the persona ended when the head was
 * written, while every other span stays exactly as it is.
 */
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

/**
 * The forward witness both identity tests share: split a view of the head at a separator position, put
 * the two halves back together the way the writer would, and let the rules decide whether that is the
 * head. A view is the head with one current atom decoded, because a rule may have consumed the join
 * itself, and the split then exists only inside that atom.
 *
 * Nothing here is an inverse: `stripScrub` only ever reads one atom's source word, and the answer is a
 * forward pass over a candidate. With authored partial markers an inverse is not a normalization, so an
 * inverse can never stand in for identity.
 */
function witnessedBy(head, spec, starts, compose) {
	const verify = (candidate) => (scrubText(candidate, spec) === head ? candidate : undefined);
	// Stream candidates to avoid retaining every composed string.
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
			// An obfuscating atom keeps the letters it read, so every newline inside it is a place the same
			// atom could have started. Stream these pairs to avoid a product-sized array.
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

/**
 * Whether a system string still carries the block this request would append — the cotprompt text, after
 * the persona or after pi's own preamble.
 *
 * The raw answers are exact: the string is the block, or the block after the writer's own two LFs. With
 * `scrub` on the string is a projection, so the projection of the block is tested in the same places,
 * and the join itself is answered forward: every separator position is a place the writer's two LFs
 * could have stood, and a rule that ate them leaves the split inside the atom it wrote, which the shared
 * witness reads back one atom at a time. Both sites put the block last, so only the tail is answered.
 */
export function guidanceAligned(block, existing, spec) {
	const said = String(block ?? "");
	const head = String(existing ?? "");
	// The writer's separator is two LFs, and nothing shorter: a bare suffix match would read
	// `BASEFORMAT` as carrying `FORMAT`.
	const tail = (value) => value === said || value.endsWith(`\n\n${said}`);
	if (tail(head)) return true;
	if (!spec) return false;
	const projected = scrubText(said, spec);
	if (projected === head || head.endsWith(`\n\n${projected}`)) return true;
	return witnessedBy(head, spec, separatorStarts(head), (view, position) => `${view.slice(0, position)}\n\n${said}`) !== undefined;
}

/**
 * The text as it was before this file rewrote it — the one inverse in the module, and the last resort.
 *
 * Identity is not decided with it: with authored partial markers an inverse is not a normalization,
 * so what compares two renderings is the forward pass instead. It is here for the two places that
 * genuinely need the source words: the gate mapping a complete current frame back to a code, and a
 * persona witness reading one decoded view as a candidate.
 *
 * Plain text keeps every byte: a byte the rules did not write is the author's, so nothing is stripped
 * from it. A complete current frame maps back to the word the file named, which is exact because a
 * swap fires only on the spelling the file wrote; a frame the table does not name keeps its bytes,
 * closer included.
 *
 * Without a spec there is no table, so the text comes back as it is.
 */
export function stripScrub(value, spec) {
	const text = String(value ?? "");
	if (!spec) return text;
	return spans(text, spec)
		.map((span) => {
			if (span.text !== undefined) {
				// Plain bytes are the author's: this file's own work is always a complete canonical span, so
				// nothing here is stripped or rewritten.
				return span.text;
			}
			const source = span.loose ? stripWritten(span.atom) : spec.atomSourceWord.get(span.atom);
			// An obfuscating atom keeps the letters it found, so stripping its markers is the exact inverse.
			// A frame the table does not name keeps every byte: it is reserved syntax of some other rule.
			return source === undefined ? span.atom : source;
		})
		.join("");
}

/**
 * One rule entry, or the reason it is not one. A match that already carries an invisible could
 * never match the same way twice, so it is refused rather than quietly never firing.
 */
function readRule(value, at, matches) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	for (const key of Object.keys(value)) {
		if (!["match", "action", "text"].includes(key)) return { error: `${at}: ${key} is not one of match, action, text` };
	}
	const match = value.match;
	if (typeof match !== "string" || match.length === 0) return { error: `${at}: match must be a non-empty string` };
	if (stripInvisible(match) !== match) return { error: `${at}: match already carries an invisible character` };
	if (!SCRUB_ACTIONS.includes(value.action)) return { error: `${at}: action must be one of ${SCRUB_ACTIONS.join(", ")}` };
	if (value.action === "replace") {
		const text = value.text;
		if (typeof text !== "string" || text.length === 0) return { error: `${at}: replace needs a non-empty text` };
		// A marker inside a frame would be stripped on the next pass, so the third pass would differ from
		// the second. A joiner inside one would make "which joiner is the outer one" a question.
		if (WRITTEN_MARK.test(text)) return { error: `${at}: replace text carries a marker this file writes` };
		if (text.includes(BJOIN)) return { error: `${at}: replace text carries a joiner` };
		const rule = { match, action: "replace", text };
		matches.push(rule);
		return { rule };
	}
	if (value.text !== undefined) return { error: `${at}: ${value.action} takes no text` };
	// A rule that cannot write a marker would leave the match exactly as it found it: the footer would
	// report the slot delivered and the trigger would travel anyway. It is refused rather than kept as
	// a rule that quietly does nothing.
	if (applyAction(value.action, match) === match) {
		return { error: `${at}: ${value.action} cannot mark ${JSON.stringify(match)}, so the rule would never fire` };
	}
	if (!marksTouchWords(applyAction(value.action, match))) {
		return { error: `${at}: ${value.action} on ${JSON.stringify(match)} would leave a marker with no word to sit against` };
	}
	const rule = { match, action: value.action };
	matches.push(rule);
	return { rule };
}

/**
 * The file, or the reason it is not one. A file with one bad rule is rejected whole: a table that
 * silently dropped what it could not read would rewrite text nobody asked it to rewrite.
 */
export function parseScrub(text) {
	let parsed;
	try {
		parsed = { data: JSON.parse(text) };
	} catch (jsonError) {
		parsed = parseYaml(text);
		if (parsed.error) return { error: parsed.error };
	}
	return readDocument(parsed.data);
}

function parseYaml(text) {
	let YAML;
	try {
		YAML = createRequire(import.meta.url)("yaml");
	} catch {
		return { error: "invalid JSON, and the yaml package is not installed for a YAML file" };
	}
	try {
		return { data: YAML.parse(text) };
	} catch (error) {
		return { error: `invalid YAML: ${String(error?.message ?? error).split("\n")[0]}` };
	}
}

function readDocument(data) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!["scope", "rules"].includes(key)) return { error: `${key} is not a scrub key (scope, rules)` };
	}
	// Only an absent key takes the default; a written `null` is rejected by the closed set below.
	const scope = data.scope === undefined ? "system" : data.scope;
	if (!SCRUB_SCOPES.includes(scope)) return { error: `scope must be ${SCRUB_SCOPES.join(", ")}` };
	if (!Array.isArray(data.rules)) return { error: "rules must be an array" };
	const rules = [];
	for (const [index, value] of data.rules.entries()) {
		const read = readRule(value, `rule ${index + 1}`, rules);
		if (read.error) return { error: read.error };
	}
	const spec = build(scope, rules);
	// A replacement that contains a match would be rewritten by another rule on the next pass, so the
	// output would drift. Brackets stop a replacement from touching its neighbours, and this stops it
	// from containing one of its own.
	for (const rule of spec.rules) {
		if (rule.action !== "replace") continue;
		if (spec.anyMatch.test(rule.text)) {
			return { error: `replace text ${JSON.stringify(rule.text)} contains a match from this file, so a second pass would rewrite it` };
		}
	}
	const named = new Map();
	for (const rule of spec.rules) {
		if (rule.action !== "replace") continue;
		const key = rule.text.toLowerCase();
		const taken = named.get(key);
		if (taken !== undefined) {
			return {
				error: `replace text ${JSON.stringify(rule.text)} is used by two rules (${JSON.stringify(taken)} and ${JSON.stringify(rule.match)}), so the strip cannot tell which word it replaced`,
			};
		}
		named.set(key, rule.match);
	}
	// Matches are matched case-insensitively through Unicode case folding, so two rules whose spellings
	// fold to one another are one match and the later one would quietly replace the earlier — `Scope`
	// and `\u017fCOPE`, `\u039f\u03a3` and `\u03bf\u03c3`. A file that names both loses a rule, and the footer
	// would still report the slot working.
	for (const [index, rule] of spec.rules.entries()) {
		for (const other of spec.rules.slice(0, index)) {
			const test = new RegExp(`^(?:${escapeRegExp(other.match)})$`, "iu");
			if (!test.test(rule.match)) continue;
			return {
				error: `match ${JSON.stringify(rule.match)} and ${JSON.stringify(other.match)} differ only in case, so one rule would silently replace the other`,
				// The same message names both spellings, because a case-folded pair may look nothing alike.
			};
		}
	}
	return { spec };
}

/**
 * The file at `path`, read once per revision. The cache is keyed by the bytes, so an edited file is
 * picked up on the next request and an untouched one costs no parse.
 */
export function loadScrub(path) {
	const hit = cachedFile(path, "scrub", (text) => {
		const parsed = parseScrub(text);
		return parsed.error ? { error: `${basename(path)}: ${parsed.error}` } : { value: parsed.spec };
	});
	return hit.error ? { error: hit.error } : { spec: hit.value };
}

/**
 * The rewritten messages, or `undefined` when the rewrite changes nothing.
 *
 * `undefined` is the no-op answer the guard expects: it means "this slot has nothing to say about
 * this request", so the array the caller built is passed through untouched and never copied.
 */
export function scrubMessages(messages, spec) {
	if (!spec || !Array.isArray(messages) || messages.length === 0) return undefined;
	let next;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (!message) continue;
		const system = message.role === "system";
		if (!system && !(message.role === "user" && spec.scope === "system+user")) continue;
		let copy = null;

		if (system && message.sections && typeof message.sections === "object" && !Array.isArray(message.sections)) {
			let sections = null;
			for (const [name, value] of Object.entries(message.sections)) {
				if (typeof value !== "string") continue;
				const rewritten = scrubText(value, spec);
				if (rewritten === value) continue;
				sections ??= { ...message.sections };
				sections[name] = rewritten;
			}
			if (sections) {
				copy ??= { ...message };
				copy.sections = sections;
			}
		}

		const content = message.content;
		if (typeof content === "string") {
			const rewritten = scrubText(content, spec);
			if (rewritten !== content) {
				copy ??= { ...message };
				copy.content = rewritten;
			}
		} else if (Array.isArray(content)) {
			let blocks = null;
			for (let at = 0; at < content.length; at++) {
				const block = content[at];
				// Only plain text travels to a gateway. A thinking block carries a signature, and a
				// rewrite would invalidate it without saying so.
				if (!block || block.type !== "text" || typeof block.text !== "string") continue;
				const rewritten = scrubText(block.text, spec);
				if (rewritten === block.text) continue;
				blocks ??= content.slice();
				blocks[at] = { ...block, text: rewritten };
			}
			if (blocks) {
				copy ??= { ...message };
				copy.content = blocks;
			}
		}

		if (!copy) continue;
		next ??= messages.slice();
		next[index] = copy;
	}
	return next;
}
