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
 * back.
 *
 * The three framed actions write their own words instead of marking the ones they found, so each one
 * carries a frame: `replace`, `delimiter` and `prandom` all travel as `U+2060 payload U+2060 U+200B`,
 * and one load-time table maps a frame back to the rule that wrote it. A payload is compiled once at
 * load, so every occurrence of a rule writes the same bytes, and a complete frame is taken out whole
 * before the plain text is scanned. That is what lets a `prandom` payload contain a raw match, or
 * `jitter` duplicate a glyph, without a second pass finding anything inside it.
 *
 * Content-deterministic: the same input always yields the same bytes. A marker action is a function
 * of the matched text alone; a framed payload is a function of the rule's own literal match and its
 * static parameters, drawn from a fixed hash stream. No random marker position, no clock, no session,
 * no message or occurrence index. This is what keeps a prompt-cache prefix stable across turns while
 * the slot is on.
 *
 * Scope is a property of the file, not a second config slot: `scope: system` rewrites the whole
 * system prompt, `scope: system+user` adds user messages. Assistant and toolResult messages are
 * never touched, and neither is a `thinking` block, because a rewritten block loses the signature a
 * cross-model replay depends on.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { cachedFile, parseYamlText } from "./turns.js";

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

/**
 * The format characters a rewrite leaves behind, minus the frame joiner. A code the model echoes back
 * arrives with whatever markers it read, and this is the one place that knows which characters those
 * are; the joiner stays because it is reserved syntax, so a half-frame fails instead of collapsing
 * into the letters it happens to contain.
 */
const FORMAT_CHARS = /[\u200b\u200c\u200d\ufeff\u00ad\u034f\u180e]/g;

/** The text with only the markers this file writes removed. */
export function stripWritten(value) {
	return String(value ?? "").replace(WRITTEN_MARK_ALL, "");
}

/** The text with every format character removed except the frame joiner. */
export function stripMarkers(value) {
	return String(value ?? "").replace(FORMAT_CHARS, "");
}

/**
 * The actions, and what each does to the text it matched.
 *
 * Four of them insert a marker and change no other character. The three framed actions swap the words
 * for a payload compiled at load, which is the only way a rewrite can stay reversible: without the
 * frame, the strip would have no way to tell a replacement from text the prompt itself contained.
 * `drop` is absent because emptying a match lets its neighbours meet, and no marker undoes a join.
 */
export const SCRUB_ACTIONS = Object.freeze(["zw", "first", "soft", "cgj", "replace", "delimiter", "prandom"]);

/** The keys a rule entry may carry: the shared head, then whatever the action needs beside it. */
const RULE_KEYS = Object.freeze(["match", "action", "text", "delimiters", "select", "steps"]);

/** The actions `field` accepts: the four that mark a match without rewriting it. */
const FIELD_ACTIONS = Object.freeze(["zw", "first", "soft", "cgj"]);

/** One payload inside the one frame: `U+2060 payload U+2060 U+200B`. */
function framed(payload) {
	return BJOIN + payload + FRAME_CLOSE;
}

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
 *
 * This is the marker and `replace` table. `delimiter` and `prandom` are absent because their output is
 * compiled once at load, from the rule's static parameters rather than from the bytes it matched; the
 * rewrite reads the compiled output for every framed rule.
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
			return typeof replacement === "string" && replacement.length > 0 ? framed(replacement) : text;
		default:
			return text;
	}
}

/**
 * Graphemes, one cluster at a time.
 *
 * Segmentation is part of what a payload is, so it may not depend on the host's default locale: the
 * same rule file has to compile to the same bytes on every machine this package runs on. A fixed
 * locale gives that; it does not freeze the table itself. `Intl.Segmenter` follows the ICU build
 * bundled with the Node runtime, so a runtime or ICU upgrade may segment a newly assigned sequence
 * differently, and a payload those clusters reach would then be different bytes. That is accepted and
 * deliberate: the cluster table is the platform's, `RANDOM_NAMESPACE` names the algorithm that draws
 * from it, and a change worth pinning is a namespace bump rather than a silent difference.
 *
 * Native, no dependency, and a cluster keeps a combining sequence, a Han variation selector, a Hangul
 * Jamo cluster and an emoji sequence together, so no operation can split one.
 */
const SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

/** The clusters of one string, in order. */
function graphemes(text) {
	return [...SEGMENTER.segment(text)].map((part) => part.segment);
}

/**
 * How many distinct trailing-cluster readings one string may keep before the generated actions give up.
 *
 * Each complete atom contributes up to two readings — the bytes this file wrote, and the text they were
 * written from — and a pathological chain can keep them apart at every step. Two ceilings bound that
 * work: a count of readings, and the total text all of them hold, so one very long multi-mark cluster
 * cannot be copied into dozens of wide variants before the count trips. Past either ceiling the whole
 * input refuses the generated actions, and the four marker actions plus `replace` run exactly as they
 * always did. Both ceilings are internal constants, not configuration.
 */
const MAX_CONTEXTS = 64;
/** How much text all trailing readings together may hold before the same answer applies. */
const MAX_CONTEXT_UNITS = 1_048_576;

/**
 * The text one current atom was written from: a frame names its word, a marker atom keeps its letters.
 *
 * This is the one place a boundary question reads an atom, and it reads it as its source, never as its
 * bytes alone: what decides whether a generated candidate owns a whole cluster is the text the author
 * wrote as well as the text that travels.
 */
function atomSource(atom, spec) {
	if (atom.loose) return stripWritten(atom.atom);
	return spec.atomSourceWord.get(atom.atom) ?? atom.atom;
}

/** Both readings of one complete atom, deduplicated: the bytes that travel, and their source. */
function atomBranches(atom, spec) {
	const bytes = atom.atom;
	const source = atomSource(atom, spec);
	return source === bytes ? [bytes] : [bytes, source];
}

/** A marker this file writes, one at a time: the bytes a marker atom's surface carries. */
const OWNED_MARK = /[\u200b\u00ad\u034f]/;

/** Whether a text is one owned marker on its own. */
function isOwnedMark(text) {
	return text.length === 1 && OWNED_MARK.test(text);
}

/** Whether one retained-tail set is past what the walk will carry. */
function overBudget(tails) {
	if (tails.length > MAX_CONTEXTS) return true;
	let held = 0;
	for (const tail of tails) held += tail.length;
	return held > MAX_CONTEXT_UNITS;
}

/**
 * One literal chunk walked from every possible trailing cluster.
 *
 * Unicode breaking needs only the cluster before the position, so each reading is a row: the tail it
 * started from, the last offset inside this chunk where it broke, and where its breaks fall. Two facts
 * come out of one pass.
 *
 * The first is the boundary answer per offset of the chunk: an offset is a boundary only when every row
 * breaks there, which is the intersection both guarantees need.
 *
 * The second is the peak the budget measures, and it is computed exactly rather than sampled. After
 * consuming `i` code units of the chunk, a row that has not broken yet holds its own tail plus the first
 * `i` units, and a row that broke at `r` holds only the units from `r` on — so rows sharing that `r` hold
 * one and the same string and are counted once. That sum is taken before the break at `i` is recorded,
 * because the break can only shrink what follows: the peak is the moment just before it.
 */
function walkChunk(chunk, tails, marks, base) {
	const rows = tails.map((tail) => {
		const starts = new Set();
		for (const piece of SEGMENTER.segment(tail + chunk)) starts.add(piece.index - tail.length);
		return { tail, broken: -1, starts };
	});
	// The chunk's own first offset is the join out of whatever came before it.
	let joined = 0;
	for (const row of rows) if (row.starts.has(0)) joined += 1;
	const joins = joined === rows.length;
	for (let at = 0; ; ) {
		const seen = new Set();
		let held = 0;
		let all = true;
		for (const row of rows) {
			if (!row.starts.has(at)) all = false;
			// A row that has not broken holds its tail plus everything read so far; one that broke at
			// `broken` holds only what follows that offset, and rows sharing it hold the same string.
			if (row.broken < 0) held += row.tail.length + at;
			else if (!seen.has(row.broken)) {
				seen.add(row.broken);
				held += at - row.broken;
			}
		}
		if (marks && at < chunk.length) marks[base + at] = all ? 1 : 0;
		if (held > MAX_CONTEXT_UNITS) return null;
		if (at >= chunk.length) break;
		for (const row of rows) if (row.starts.has(at)) row.broken = at;
		at += (chunk.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
	}
	const next = [];
	const known = new Set();
	for (const row of rows) {
		const tail = row.broken < 0 ? row.tail + chunk : chunk.slice(row.broken);
		if (known.has(tail)) continue;
		known.add(tail);
		next.push(tail);
	}
	if (overBudget(next)) return null;
	return { tails: next, joins };
}

/**
 * One complete atom walked from every possible trailing cluster, without reading inside it.
 *
 * A marker atom keeps its letters, so each marker it carries is optional on its own: a reading may hold
 * the bytes this file wrote, or read that one marker away, and every combination of those choices is a
 * reading some later pass can be holding. The literals between markers are walked like any other text, so
 * a break inside the atom is still accounted for even though the atom's bytes travel whole.
 *
 * A framed atom has exactly two readings — the frame and the word it was written from — and both are
 * walked, because a later pass judges the word and an earlier one judged the frame.
 *
 * The answer is the union of every reading's retained tails, plus whether every one of them breaks at the
 * atom's own first offset: that is the join out of the piece before it.
 */
function atomWalk(part, tails, spec) {
	const branches = part.loose ? null : atomBranches(part, spec);
	const pieces = branches ?? part.atom.split(/([\u200b\u00ad\u034f])/u).filter((piece) => piece.length > 0);
	const next = [];
	const known = new Set();
	let joins = true;
	const take = (set) => {
		for (const tail of set) {
			if (known.has(tail)) continue;
			known.add(tail);
			next.push(tail);
		}
	};
	for (const piece of branches ?? [pieces]) {
		const steps = Array.isArray(piece) ? piece : [piece];
		let states = tails;
		let first = true;
		for (const step of steps) {
			if (Array.isArray(piece) && isOwnedMark(step)) {
				const present = walkChunk(step, states, null, 0);
				if (!present) return null;
				const union = [];
				const seen = new Set();
				for (const tail of [...states, ...present.tails]) {
					if (seen.has(tail)) continue;
					seen.add(tail);
					union.push(tail);
				}
				if (overBudget(union)) return null;
				states = union;
				continue;
			}
			const walked = walkChunk(step, states, null, 0);
			if (!walked) return null;
			if (first) {
				joins = joins && walked.joins;
				first = false;
			}
			states = walked.tails;
		}
		take(states);
	}
	if (overBudget(next)) return null;
	return { tails: next, joins };
}

/**
 * Which offsets of one string fall on a cluster boundary, over every native reading of that string.
 *
 * A generated payload is owned by whole clusters, and the same string changes shape as it is rewritten:
 * this pass sees raw text where the next pass sees a complete atom. A decision therefore has to hold in
 * every reading an atom can take — its own bytes, which break the text where the framing sits, and its
 * source, which is the context the next pass will judge the same characters in again.
 *
 * The walk runs left to right over the actual bytes and carries only what Unicode breaking needs from
 * the past: the set of possible trailing clusters, in the compact form `walkChunk` keeps. A raw piece is
 * segmented once per reading and an offset survives only if every reading breaks there. An atom
 * contributes its readings without any of its bytes being rewritten, and the join out of a piece is
 * answered by the next piece's own first offset rather than assumed — a marker atom begins with a letter
 * that can still belong to the cluster before it.
 *
 * Every partial interpretation the input can take is in that set, not just the two ends of it: a marker
 * whose bytes a later pass no longer sees is one more reading, and those are the ones a mid-rewrite
 * request actually holds. Requiring the intersection across all of them is what makes both guarantees
 * hold at once. The readings that keep the framing bytes keep an accepted candidate from cutting a
 * cluster the text really has, and the readings that read an atom as its source keep a candidate refused
 * inside a source cluster refused on later projections, so the rewrite is a fixed point.
 *
 * `null` is the budget answer: the set grew past what this walk will carry, so no generated rule may fire
 * anywhere in this string. The peak is measured at every offset of every piece and before every break, so
 * the answer cannot depend on where this pass happened to cut its pieces — which is what the previous
 * end-of-piece check got wrong, because the rewrite itself moves those cuts.
 */
function eligibility(parts, spec) {
	const total = parts.reduce((sum, part) => sum + (part.text !== undefined ? part.text.length : part.atom.length), 0);
	// One answer per actual offset, and every offset starts refused: an offset becomes a boundary only
	// when every reading puts it there.
	const marks = new Uint8Array(total + 1);
	marks[0] = 1;
	let tails = [""];
	let base = 0;
	for (const part of parts) {
		if (part.text !== undefined) {
			const walked = walkChunk(part.text, tails, marks, base);
			if (!walked) return null;
			// The offset after this piece is the next piece's first offset, whoever answers it.
			tails = walked.tails;
			base += part.text.length;
			continue;
		}
		const walked = atomWalk(part, tails, spec);
		if (!walked) return null;
		if (base > 0) marks[base] = walked.joins ? 1 : 0;
		tails = walked.tails;
		base += part.atom.length;
	}
	marks[total] = 1;
	return marks;
}

/**
 * The writing families, as the scripts whose letters one run mixes freely.
 *
 * Script_Extensions is the relation, not Script: the prolonged sound mark, the kana repeat marks and
 * the other shared CJK letters carry `Common` as their script and are still CJK text, and a cluster's
 * base is what decides, so a mark with a combining suffix keeps the family of the glyph it sits on.
 */
const LATIN_LETTER = /^\p{Script=Latin}/u;
const CJK_LETTER = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
/** A letter, by the Unicode general category, whatever script it belongs to. */
const LETTER = /^\p{L}/u;
/**
 * Structural control bytes no payload may carry: C0 and C1 minus tab, LF and CR, because a delimiter
 * entry that is "one string" may legitimately be a CRLF.
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * The writing family of one cluster, or `undefined` when it is not a letter a rule may edit.
 *
 * Two families only: Latin, and the CJK scripts. Han beside Kana is one Japanese run, so a gap in it is
 * a gap; a Latin letter beside a CJK one is a boundary and stays one.
 *
 * The base of the cluster has to be a letter before the script test runs, because Script_Extensions
 * reaches the CJK scripts from shared punctuation: the ideographic comma and stop, the middle dots and
 * fullwidth digits would otherwise be read as editable text. Whitespace, punctuation, digits and emoji
 * belong to neither family, so no operation splits or edits them.
 */
function writingFamily(cluster) {
	if (!cluster || !LETTER.test(cluster)) return undefined;
	if (LATIN_LETTER.test(cluster)) return "latin";
	if (CJK_LETTER.test(cluster)) return "cjk";
	return undefined;
}

/**
 * The PRNG: SHA-256 in counter mode, under a versioned namespace.
 *
 * The seed is the rule's own literal match plus the static parameters of the step, so a payload is a
 * function of the rule file alone. No `Math.random`, no clock, no session, no provider or model, no
 * message index, no occurrence index, no other rule and no history. The version in the namespace is
 * what makes a later change of algorithm a deliberate bump rather than a silent difference.
 */
const RANDOM_NAMESPACE = "pi-leviathan/scrub/v1";

/** The digest one seed is built from: the namespace, then the parts in a fixed order. */
function seedOf(parts) {
	return createHash("sha256").update(RANDOM_NAMESPACE).update("\u0000").update(JSON.stringify(parts)).digest();
}

/** One deterministic stream of 32-bit values, drawn from a seed. */
function streamOf(seed) {
	let block = Buffer.alloc(0);
	let at = 0;
	let counter = 0;
	const next = () => {
		if (at + 4 > block.length) {
			const label = Buffer.alloc(4);
			label.writeUInt32BE(counter++);
			block = createHash("sha256").update(seed).update(label).digest();
			at = 0;
		}
		const value = block.readUInt32BE(at);
		at += 4;
		return value;
	};
	return {
		/** An unbiased integer in [0, bound). */
		int(bound) {
			if (!(bound > 1)) return 0;
			const limit = Math.floor(0x100000000 / bound) * bound;
			for (;;) {
				const value = next();
				if (value < limit) return value % bound;
			}
		},
	};
}

/** The eligible gaps of one payload: a place a delimiter may sit, as an index into the clusters. */
function eligibleGaps(clusters) {
	const gaps = [];
	for (let at = 0; at + 1 < clusters.length; at++) {
		const left = writingFamily(clusters[at]);
		if (left !== undefined && left === writingFamily(clusters[at + 1])) gaps.push(at);
	}
	return gaps;
}

/**
 * The clusters with a delimiter between every eligible gap.
 *
 * `cycle` walks the delimiters in file order and starts again from zero for every occurrence of the
 * rule, which the compiled payload gives for free: one match, one payload. `prng` draws each gap from
 * the step's own stream. Either way the separators the text already had are left exactly where the
 * author put them.
 */
function insertDelimiters(clusters, delimiters, select, stream) {
	const gaps = new Map(eligibleGaps(clusters).map((at, ordinal) => [at, ordinal]));
	if (gaps.size === 0) return clusters;
	const out = [];
	for (let at = 0; at < clusters.length; at++) {
		out.push(clusters[at]);
		if (!gaps.has(at)) continue;
		out.push(delimiters[select === "prng" ? stream.int(delimiters.length) : gaps.get(at) % delimiters.length]);
	}
	return out;
}

/** Whether the two clusters at `at` can trade places: adjacent, same family, and not the same glyph. */
function swappable(clusters, at) {
	if (at + 1 >= clusters.length) return false;
	const family_ = writingFamily(clusters[at]);
	return family_ !== undefined && family_ === writingFamily(clusters[at + 1]) && clusters[at] !== clusters[at + 1];
}

/**
 * The most pairs a payload can give up without overlap, as `best[at]` for every starting position.
 *
 * This plan is what makes `count` a promise: a pair is taken only where taking it still leaves enough
 * pairs behind, so a choice can never block the rest of the count. On `abcd` with two swaps it finds
 * both pairs instead of picking the middle and stopping.
 */
function pairPlan(clusters) {
	const best = new Array(clusters.length + 2).fill(0);
	for (let at = clusters.length - 1; at >= 0; at--) {
		best[at] = best[at + 1];
		if (swappable(clusters, at)) best[at] = Math.max(best[at], 1 + best[at + 2]);
	}
	return best;
}

/** `count` non-overlapping pairs, left to right, or `undefined` when the payload cannot hold them. */
function selectPairs(clusters, count, stream) {
	const best = pairPlan(clusters);
	if (count > best[0]) return undefined;
	const chosen = [];
	let remaining = count;
	let at = 0;
	while (remaining > 0 && at + 1 < clusters.length) {
		if (!swappable(clusters, at)) {
			at += 1;
			continue;
		}
		const canTake = 1 + best[at + 2] >= remaining;
		const canSkip = best[at + 1] >= remaining;
		if (canTake && (!canSkip || stream.int(2) === 0)) {
			chosen.push(at);
			remaining -= 1;
			at += 2;
			continue;
		}
		at += 1;
	}
	return remaining === 0 ? chosen : undefined;
}

/** `count` positions taken from `sites`, without replacement, in ascending order. */
function selectSites(sites, count, stream) {
	if (count > sites.length) return undefined;
	const pool = sites.slice();
	for (let at = 0; at < count; at++) {
		const pick = at + stream.int(pool.length - at);
		const held = pool[at];
		pool[at] = pool[pick];
		pool[pick] = held;
	}
	return pool.slice(0, count).sort((a, b) => a - b);
}

/** Whether `choices` holds a glyph this cluster could be mistyped as: another glyph of its family. */
function sameFamilyChoice(cluster, choices) {
	const family_ = writingFamily(cluster);
	if (family_ === undefined) return false;
	return choices.some((choice) => choice !== cluster && writingFamily(choice) === family_);
}

/** The glyph a typo writes over one cluster: a different glyph of the same family from `choices`. */
function typoPick(cluster, choices, stream) {
	const family_ = writingFamily(cluster);
	const pool = choices.filter((choice) => choice !== cluster && writingFamily(choice) === family_);
	return pool[stream.int(pool.length)];
}

/**
 * One stage of a `prandom` pipeline, applied to the payload the previous stage produced.
 *
 * Sites are read from the payload the stage received, so a site this stage does not edit is the only
 * thing it can still see: a glyph the same stage just inserted is never selected again. A glyph an
 * earlier stage inserted is ordinary text by now, because the payload is re-segmented between stages
 * (see `readRule`) — a deletion can leave two Jamo clusters that were separate marks joined into one
 * cluster, and the next stage has to see that one cluster rather than the pieces it came from.
 *
 * Every operation touches only an eligible letter cluster. A count the payload cannot hold is refused
 * at load rather than quietly shortened, because a rule that promised four edits and made two would
 * leave the same text a second pass could find again.
 */
function runStep(clusters, step, stream) {
	const eligible = [];
	for (let at = 0; at < clusters.length; at++) if (writingFamily(clusters[at]) !== undefined) eligible.push(at);
	switch (step.op) {
		case "swap": {
			const chosen = selectPairs(clusters, step.count, stream);
			if (!chosen) return { error: `${step.count} swaps do not fit the payload` };
			const out = clusters.slice();
			for (const at of chosen) {
				out[at] = clusters[at + 1];
				out[at + 1] = clusters[at];
			}
			return { clusters: out };
		}
		case "typo": {
			const sites = eligible.filter((at) => sameFamilyChoice(clusters[at], step.choices));
			const chosen = selectSites(sites, step.count, stream);
			if (!chosen) return { error: `${step.count} typos do not fit the payload` };
			const out = clusters.slice();
			for (const at of chosen) out[at] = typoPick(clusters[at], step.choices, stream);
			return { clusters: out };
		}
		case "jitter": {
			const chosen = selectSites(eligible, step.count, stream);
			if (!chosen) return { error: `${step.count} duplications do not fit the payload` };
			const marked = new Set(chosen);
			const out = [];
			for (let at = 0; at < clusters.length; at++) {
				out.push(clusters[at]);
				if (marked.has(at)) out.push(clusters[at]);
			}
			return { clusters: out };
		}
		case "lost": {
			const chosen = selectSites(eligible, step.count, stream);
			if (!chosen) return { error: `${step.count} deletions do not fit the payload` };
			const marked = new Set(chosen);
			return { clusters: clusters.filter((_, at) => !marked.has(at)) };
		}
		case "delimiter":
			return { clusters: insertDelimiters(clusters, step.delimiters, step.select, stream) };
		default:
			return { error: `${step.op} is not a step this file runs` };
	}
}

/**
 * A framed rule, or the reason its payload cannot be one.
 *
 * Every framed payload has to say something: it is nonempty, it differs from the match, and it carries
 * no byte of the framing itself. The frame is the only thing that marks the output as this file's own
 * work, so a payload that closed it early would leave text no later pass could read back.
 */
function framedRule(match, action, payload, params, at) {
	const label = action === "replace" ? "replace text" : `${action} payload`;
	if (payload.length === 0) return { error: `${at}: ${label} is empty` };
	if (payload === match) return { error: `${at}: ${label} leaves ${JSON.stringify(match)} unchanged, so the rule would never fire` };
	// A payload that is not well-formed text could not be read back byte for byte, and a structural
	// control byte inside one would be a second framing channel beside the frame itself.
	if (!payload.isWellFormed()) return { error: `${at}: ${label} is not well-formed Unicode` };
	if (CONTROL.test(payload)) return { error: `${at}: ${label} carries a structural control character` };
	if (WRITTEN_MARK.test(payload)) return { error: `${at}: ${label} carries a marker this file writes` };
	if (payload.includes(BJOIN)) return { error: `${at}: ${label} carries a joiner` };
	return { rule: { match, action, ...params, framed: true, payload, output: framed(payload) } };
}

/** The delimiter set and mode one rule or step names, or the reason it names none. */
function readDelimiters(value, at) {
	const delimiters = value.delimiters;
	if (!Array.isArray(delimiters) || delimiters.length === 0) return { error: `${at}: delimiters must be a nonempty array` };
	for (const entry of delimiters) {
		if (typeof entry !== "string" || entry.length === 0) return { error: `${at}: every delimiter must be a nonempty string` };
		if (!entry.isWellFormed()) return { error: `${at}: delimiter ${JSON.stringify(entry)} is not well-formed Unicode` };
		if (CONTROL.test(entry)) return { error: `${at}: delimiter ${JSON.stringify(entry)} carries a structural control character` };
		// Only the framing syntax is reserved: an authored ZWJ or ZWNJ inside a separator is the author's
		// own byte and travels as written.
		if (WRITTEN_MARK.test(entry)) return { error: `${at}: delimiter ${JSON.stringify(entry)} carries a marker this file writes` };
		if (entry.includes(BJOIN)) return { error: `${at}: delimiter ${JSON.stringify(entry)} carries a joiner` };
	}
	const select = value.select === undefined ? "cycle" : value.select;
	if (select !== "cycle" && select !== "prng") return { error: `${at}: select must be cycle or prng` };
	return { delimiters: [...delimiters], select };
}

/** The steps of a `prandom` pipeline, or the reason they are not a pipeline. */
function readSteps(value, at) {
	const steps = value.steps;
	if (!Array.isArray(steps) || steps.length === 0) return { error: `${at}: steps must be a nonempty array` };
	const out = [];
	for (const [index, step] of steps.entries()) {
		const where = `${at}.steps[${index + 1}]`;
		if (!step || typeof step !== "object" || Array.isArray(step)) return { error: `${where} is not an object` };
		const op = step.op;
		if (op === "delimiter") {
			for (const key of Object.keys(step)) if (!["op", "delimiters", "select"].includes(key)) return { error: `${where}: ${key} is not one of op, delimiters, select` };
			if (index !== steps.length - 1) return { error: `${where}: delimiter is only allowed as the final step` };
			const read = readDelimiters(step, where);
			if (read.error) return { error: read.error };
			out.push({ op, delimiters: read.delimiters, select: read.select });
			continue;
		}
		if (!["swap", "typo", "jitter", "lost"].includes(op)) return { error: `${where}: op must be swap, typo, jitter, lost or delimiter` };
		for (const key of Object.keys(step)) if (!["op", "count", "choices"].includes(key)) return { error: `${where}: ${key} is not one of op, count, choices` };
		if (!Number.isInteger(step.count) || step.count <= 0) return { error: `${where}: count must be a positive integer` };
		if (op !== "typo") {
			if (step.choices !== undefined) return { error: `${where}: ${op} takes no choices` };
			out.push({ op, count: step.count });
			continue;
		}
		if (!Array.isArray(step.choices) || step.choices.length === 0) return { error: `${where}: typo needs a nonempty choices array` };
		for (const choice of step.choices) {
			if (typeof choice !== "string" || choice.length === 0) return { error: `${where}: every choice must be a nonempty string` };
			if (!choice.isWellFormed()) return { error: `${where}: choice ${JSON.stringify(choice)} is not well-formed Unicode` };
			if (CONTROL.test(choice)) return { error: `${where}: choice ${JSON.stringify(choice)} carries a structural control character` };
			if (WRITTEN_MARK.test(choice)) return { error: `${where}: choice ${JSON.stringify(choice)} carries a marker this file writes` };
			if (choice.includes(BJOIN)) return { error: `${where}: choice ${JSON.stringify(choice)} carries a joiner` };
			if (graphemes(choice).length !== 1) return { error: `${where}: choice ${JSON.stringify(choice)} is not a single grapheme` };
		}
		out.push({ op, count: step.count, choices: [...step.choices] });
	}
	return { steps: out };
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A regular expression the runtime has really compiled, or the failure it raised trying.
 *
 * Constructing a `RegExp` is lazy in V8: the source is checked at construction, and the compiled code
 * is made on the first match attempt. So construction alone says nothing about whether a pattern will
 * work, and a pattern large enough to exceed the native code budget throws at the first `test` — which
 * is exactly when a request is already in flight. Both representations are forced here, one-byte and
 * two-byte, because the two-byte form is compiled separately and has a budget of its own.
 *
 * Every pattern built from a rule's own text goes through this, so a file that cannot be compiled is
 * refused at load rather than at the first outbound string.
 */
function nativeRegExp(pattern, flags) {
	const regex = new RegExp(pattern, flags);
	regex.lastIndex = 0;
	regex.test("");
	regex.lastIndex = 0;
	regex.test("\u0100");
	regex.lastIndex = 0;
	return regex;
}

/**
 * One parsed file. `rules` keeps the compiled order for reporting; the two scanners and the atom table
 * carry the actual work, so a request is one pass with no per-turn compilation.
 *
 * Two scanners, because eligibility differs between the two kinds of rule. A marker rule fires on any
 * case-folded spelling, so its scanner is `/iu`. A framed rule fires only on the spelling the file
 * wrote, so its scanner is literal. Keeping them apart is not tidiness: one union regex lets a longer,
 * ineligible framed candidate swallow the span a shorter eligible marker rule would have taken, and
 * then the shorter rule never fires on that request.
 */
function build(scope, rules) {
	const sorted = [...rules].sort((a, b) => {
		const length = b.match.length - a.match.length;
		if (length !== 0) return length;
		return a.match < b.match ? -1 : a.match > b.match ? 1 : 0;
	});
	// `(?!)` never matches, so a scanner with no rules rewrites nothing instead of matching every gap.
	const alternation = (entries) => entries.map((rule) => escapeRegExp(rule.match)).join("|") || "(?!)";
	const anyMatch = nativeRegExp(alternation(sorted), "iu");
	const loose = sorted.filter((rule) => !rule.framed);
	const exact = sorted.filter((rule) => rule.framed);
	// The lookup cannot be keyed by a lowered string: `/iu` folds a match to its rule through Unicode case
	// folding, and lowercasing is not that relation — `\u017fCOPE` folds to `Scope` while lowering to
	// `\u017fcope`. Asking each rule whether it is the spelling at hand keeps one definition of sameness.
	const matchers = loose.map((rule) => ({ rule, test: nativeRegExp(`^(?:${escapeRegExp(rule.match)})$`, "iu") }));
	// A framed scan is literal, so the matched bytes name their own rule directly.
	const exactRules = new Map(exact.map((rule) => [rule.match, rule]));
	// The same rules, one anchored test each, for the case where a candidate's own span cuts a cluster:
	// the longer candidate is refused and a shorter rule at the same start may still be whole.
	const sticky = exact.map((rule) => ({ rule, test: nativeRegExp(escapeRegExp(rule.match), "yu") }));
	const scans = [
		{ regex: nativeRegExp(alternation(loose), "giu"), lookup: (hit) => matchers.find((entry) => entry.test.test(hit))?.rule },
		{
			regex: nativeRegExp(alternation(exact), "gu"),
			lookup: (hit) => exactRules.get(hit),
			// Longest first, so the answer stays the one this scan would have given at that position.
			shorterAt(index, value, accept) {
				for (const entry of sticky) {
					entry.test.lastIndex = index;
					const hit = entry.test.exec(value);
					if (!hit) continue;
					const candidate = { index, length: hit[0].length, rule: entry.rule };
					if (accept(candidate)) return candidate;
				}
				return undefined;
			},
		},
	];
	// Framed payload back to the word the rule replaced, keyed by the exact spelling the file wrote. The
	// request inverse reads it exactly, because a frame is only reversible at the spelling its own rule
	// produced; the gate folds case on its side, where a code the model echoed back is expected to
	// arrive in any case. One entry per framed rule — `replace`, `delimiter` and `prandom` — because the
	// inverse names a source word for every frame this file can write, whatever action wrote it.
	const reverse = new Map();
	for (const rule of sorted) if (rule.framed) reverse.set(rule.payload, rule.match);
	// The complete canonical output of every current rule, spelled once at load, as the shape the rule
	// leaves behind. A span equal to one of these is the file's own work, so it is atomic: a raw match
	// never crosses into it and nothing rewrites it again.
	//
	// The four obfuscating actions fire on any spelling (`/iu`) and keep the letters they found, so
	// their output is recognised in every case the rule can produce. A framed action fires only on the
	// exact spelling the file wrote, so its frame is atomically recognised only at that spelling.
	const atomSourceWord = new Map();
	const atoms = [];
	for (const rule of sorted) {
		const atom = rule.framed ? rule.output : applyAction(rule.action, rule.match);
		if (typeof atom !== "string" || atom === rule.match) continue;
		const loose = !rule.framed;
		if (!loose && !atomSourceWord.has(atom)) atomSourceWord.set(atom, rule.match);
		// Deduplicated by bytes only. `Scope` and `ſCOPE` are two exact replacement outputs of two rules,
		// and `/iu` calls them one spelling; folding them here would leave the second frame with no inverse.
		if (atoms.some((known) => known.atom === atom)) continue;
		atoms.push({ atom, loose, test: nativeRegExp(`^(?:${escapeRegExp(atom)})$`, "iu") });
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
		anyMatch,
		scans,
		// Whether any rule needs the cluster walk at all. A file of markers and replacements never pays for
		// it, which is what keeps the old actions exactly as cheap as they were.
		generated: sorted.some((rule) => rule.generated),
		reverse,
		atomSourceWord,
		atoms,
		atomRegex: nativeRegExp(atomPattern, "giu"),
	};
}

/**
 * Every rule applied once, left to right.
 *
 * Longest match first, for correctness inside this pass: `NSFW_CSAM` and `CSAM` both match at one
 * position, and the longer spelling has to win there or the output reads as a half-rewritten code.
 * What makes a second pass a no-op is upstream: a complete output of a current rule is atomic, so the
 * pass never sees the bytes it wrote.
 *
 * Each scanner reports its own leftmost candidate and the pass keeps the earlier one, the longer one at
 * a tie, and the earlier rule in the file's own longest-first order after that. Neither scanner can hide
 * the other's rule, because each holds only rules that are eligible inside it: a framed rule at its
 * literal spelling, a marker rule at any case-folded one.
 *
 * A generated payload is owned by whole clusters. A candidate from `delimiter` or `prandom` whose span
 * cuts a cluster of the string being rewritten is not this file's work to do, so it is passed over — but
 * passing over it is not enough, because it would swallow a whole candidate that starts where it does.
 * The shorter rules are asked at that same position, and only then does the walk move on by one code point.
 *
 * Each scanner keeps its own next candidate and seeks again only once the cursor has passed it, so the
 * whole pass is one walk over the text: a scanner that has run out is never rescanned, and a candidate
 * already found is never looked for twice.
 */
function rewriteIn(text, spec, native, base) {
	const state = spec.scans.map((scan) => ({ scan, at: 0, hit: null, done: false }));
	// A generated candidate is owned by whole clusters of the whole string, in every reading it can take;
	// the answer comes from the one walk done before any of them ran, at this span's own offset.
	const whole_ = (candidate) => {
		if (!candidate.rule.generated) return true;
		const marks = native();
		if (!marks) return false;
		return marks[base + candidate.index] === 1 && marks[base + candidate.index + candidate.length] === 1;
	};
	const seek = (entry) => {
		for (;;) {
			entry.scan.regex.lastIndex = entry.at;
			const found = entry.scan.regex.exec(text);
			if (!found) {
				entry.done = true;
				entry.hit = null;
				return;
			}
			const rule = entry.scan.lookup(found[0]);
			// A candidate no rule in this scan owns is not a match here; step past it and keep looking.
			if (!rule) {
				entry.at = found.index + found[0].length;
				continue;
			}
			const hit = { index: found.index, length: found[0].length, rule };
			if (whole_(hit)) {
				entry.hit = hit;
				return;
			}
			const shorter = entry.scan.shorterAt?.(found.index, text, whole_);
			if (shorter) {
				entry.hit = shorter;
				return;
			}
			// Nothing at this start is whole, so the next candidate can only begin after it. The walk moves on
			// by exactly one code point, and never by one UTF-16 unit: a unit would land inside a surrogate
			// pair, and a sticky regex backs such a position down to the start of the pair, which would find
			// the same candidate forever. It does not jump to the next cluster boundary either, because the
			// exact scan also holds `replace` rules, whose eligibility is not measured in clusters.
			entry.at = found.index + ((text.codePointAt(found.index) ?? 0) > 0xffff ? 2 : 1);
		}
	};
	let out = "";
	let cursor = 0;
	for (;;) {
		let best;
		for (const entry of state) {
			if (!entry.done && (!entry.hit || entry.hit.index < cursor)) {
				entry.at = cursor;
				seek(entry);
			}
			const hit = entry.hit;
			if (!hit) continue;
			if (best && (hit.index > best.index || (hit.index === best.index && hit.length <= best.length))) continue;
			best = hit;
		}
		if (!best) break;
		out += text.slice(cursor, best.index);
		out += best.rule.framed ? best.rule.output : applyAction(best.rule.action, text.slice(best.index, best.index + best.length));
		cursor = best.index + best.length;
	}
	return cursor === 0 ? text : out + text.slice(cursor);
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
		// A framed output is this file's own only at the spelling its rule wrote; any other case is the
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
	// The eligibility map covers the whole string and is built once, before any generated rule runs: a
	// budget that runs out anywhere disables every generated match in this string, including the ones
	// earlier in it, or a later projection could disagree with this one. A resolved `null` is cached too,
	// so a refused string never walks its parts again. A file with no generated rule never asks.
	let resolved = false;
	let marks;
	const native = () => {
		if (!resolved) {
			resolved = true;
			marks = spec.generated ? eligibility(parts, spec) : null;
		}
		return marks;
	};
	if (parts.length === 1 && parts[0].text !== undefined) return rewriteIn(parts[0].text, spec, native, 0);
	// Each plain span carries its own offset in the actual string, which is what makes a candidate's
	// answer the same on every projection: the atoms around it only carve that span out of itself.
	let base = 0;
	const out = [];
	for (const part of parts) {
		if (part.text !== undefined) {
			out.push(rewriteIn(part.text, spec, native, base));
			base += part.text.length;
			continue;
		}
		out.push(part.atom);
		base += part.atom.length;
	}
	return out.join("");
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

/** A parsed rule, kept in the file's order, so the scan and the reporting see the same list. */
function kept(read, matches) {
	if (read.error) return read;
	matches.push(read.rule);
	return read;
}

/**
 * One rule entry, or the reason it is not one. A match that carries framing syntax this file reserves
 * could not survive its own rewrite, so it is refused rather than quietly never firing.
 */
function readRule(value, at, matches) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	for (const key of Object.keys(value)) {
		if (!RULE_KEYS.includes(key)) return { error: `${at}: ${key} is not one of ${RULE_KEYS.join(", ")}` };
	}
	const match = value.match;
	if (typeof match !== "string" || match.length === 0) return { error: `${at}: match must be a non-empty string` };
	if (!match.isWellFormed()) return { error: `${at}: match is not well-formed Unicode` };
	// A match may carry an authored invisible of its own — a ZWJ inside an emoji sequence, a ZWNJ inside a
	// Persian word — and a framed rule transforms that text rather than stripping it, so those stay. What
	// is refused is the framing syntax this file reserves: a written marker would read as this file's own
	// work, and a joiner would make the frame boundary ambiguous.
	if (WRITTEN_MARK.test(match)) return { error: `${at}: match carries a marker this file writes` };
	if (match.includes(BJOIN)) return { error: `${at}: match carries a joiner` };
	if (!SCRUB_ACTIONS.includes(value.action)) return { error: `${at}: action must be one of ${SCRUB_ACTIONS.join(", ")}` };
	if (value.action === "replace") {
		if (value.delimiters !== undefined || value.select !== undefined || value.steps !== undefined) {
			return { error: `${at}: replace takes no delimiters, select or steps` };
		}
		const text = value.text;
		if (typeof text !== "string" || text.length === 0) return { error: `${at}: replace needs a non-empty text` };
		return kept(framedRule(match, "replace", text, { text }, at), matches);
	}
	if (value.action === "delimiter") {
		if (value.text !== undefined || value.steps !== undefined) return { error: `${at}: delimiter takes delimiters and select, not text or steps` };
		const read = readDelimiters(value, at);
		if (read.error) return { error: read.error };
		const stream = streamOf(seedOf({ match, delimiters: read.delimiters, select: read.select }));
		const payload = insertDelimiters(graphemes(match), read.delimiters, read.select, stream).join("");
		return kept(framedRule(match, "delimiter", payload, { delimiters: read.delimiters, select: read.select, generated: true }, at), matches);
	}
	if (value.action === "prandom") {
		if (value.text !== undefined || value.delimiters !== undefined || value.select !== undefined) {
			return { error: `${at}: prandom takes steps, not text, delimiters or select` };
		}
		const read = readSteps(value, at);
		if (read.error) return { error: read.error };
		// The seed is the rule's own literal match plus the pipeline, in the order the file wrote it: the
		// static parameters and nothing about the request. Each step draws from its own stream, so an earlier
		// stage's draws can never shift a later stage's.
		const seed = seedOf({ match, steps: read.steps });
		let clusters = graphemes(match);
		for (const [index, step] of read.steps.entries()) {
			const stream = streamOf(createHash("sha256").update(seed).update(`\u0000${index}`).digest());
			const stepped = runStep(clusters, step, stream);
			if (stepped.error) return { error: `${at}: ${stepped.error}` };
			// The next stage reads the payload as text, not as the clusters this one held: a deletion can let
			// two clusters meet into one, and splitting that again would edit half a grapheme.
			clusters = graphemes(stepped.clusters.join(""));
		}
		return kept(framedRule(match, "prandom", clusters.join(""), { steps: read.steps, generated: true }, at), matches);
	}
	if (value.text !== undefined || value.delimiters !== undefined || value.select !== undefined || value.steps !== undefined) {
		return { error: `${at}: ${value.action} takes no text, delimiters, select or steps` };
	}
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
export function parseScrub(text, codes = []) {
	let parsed;
	try {
		parsed = { data: JSON.parse(text) };
	} catch (jsonError) {
		parsed = parseYamlText(text);
		if (parsed.error) return { error: parsed.error };
	}
	try {
		return readDocument(parsed.data, codes);
	} catch (error) {
		// The one failure a document can cause at load is a pattern the runtime will not compile. It is
		// reported as a rule-file error, without the pattern itself, so a huge literal does not turn a
		// rejected file into an exception. Anything else stays a programming error and stays visible.
		if (error instanceof SyntaxError && /^Invalid regular expression/.test(error.message)) {
			return { error: "a rule pattern is too large for this runtime's regular-expression compiler" };
		}
		throw error;
	}
}

function readDocument(data, codes) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!["scope", "rules", "field"].includes(key)) return { error: `${key} is not a scrub key (scope, rules, field)` };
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
	// `field` obfuscates the category codes the session's gate file declares, one rule per code, through
	// the same reader as a written rule: a code this action cannot mark is a rejected file, not a rule
	// that quietly never fires. The caller passes the codes in, so a field name is spelled once, in
	// `gate.yml`, and this file never lists a table it does not own.
	if (data.field !== undefined) {
		if (!FIELD_ACTIONS.includes(data.field)) return { error: `field must be one of ${FIELD_ACTIONS.join(", ")}` };
		for (const code of codes) {
			const read = readRule({ match: code, action: data.field }, `field ${code}`, rules);
			if (read.error) return { error: read.error };
		}
	}
	const spec = build(scope, rules);
	// `replace` keeps its original conservative validation: a text that contains a match would be rewritten
	// by another rule if it ever travelled outside a frame. A generated `delimiter` or `prandom` payload may
	// contain one — a `jitter` stage duplicates a glyph, and the duplicate can read as a match — and that is
	// safe, because a complete frame is taken out whole before the plain text is scanned, so nothing inside
	// it is ever found. The check therefore stays with `replace` alone rather than being generalised.
	for (const rule of spec.rules) {
		if (rule.action === "replace" && spec.anyMatch.test(rule.payload)) {
			return { error: `replace text ${JSON.stringify(rule.payload)} contains a match from this file, so a second pass would rewrite it` };
		}
	}
	// The inverse is a function only when each payload names one source. Two framed rules whose payloads
	// fold to one spelling share a frame, so the parser refuses the pair rather than letting the later one
	// silently own the answer.
	const named = new Map();
	for (const rule of spec.rules) {
		if (!rule.framed) continue;
		const key = rule.payload.toLowerCase();
		const taken = named.get(key);
		if (taken !== undefined) {
			return {
				error: `payload ${JSON.stringify(rule.payload)} is written by two rules (${JSON.stringify(taken)} and ${JSON.stringify(rule.match)}), so the strip cannot tell which word it replaced`,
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
			const test = nativeRegExp(`^(?:${escapeRegExp(other.match)})$`, "iu");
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
export function loadScrub(path, codes = []) {
	// The spec depends on the declared codes as well as on the bytes, so the code list is part of the
	// revision key: a gate file that gained a category rebuilds the rules that obfuscate it.
	const hit = cachedFile(path, `scrub\u0000${codes.join(" ")}`, (text) => {
		const parsed = parseScrub(text, codes);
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
