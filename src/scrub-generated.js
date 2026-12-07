import { createHash } from "node:crypto";
import {
	BJOIN,
	CONTROL,
	framed,
	graphemes,
	isOwnedMark,
	SEGMENTER,
	stripWritten,
	validatePayloadAtom,
	WRITTEN_MARK,
	WRITTEN_MARK_SPLIT,
} from "./scrub-codec.js";

const MAX_CONTEXTS = 64;
const MAX_CONTEXT_UNITS = 1_048_576;

const LATIN_LETTER = /^\p{Script=Latin}/u;
const CJK_LETTER = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
const LETTER = /^\p{L}/u;

const RANDOM_NAMESPACE = "pi-leviathan/scrub/v1";

function atomSource(atom, spec) {
	if (atom.loose) return stripWritten(atom.atom);
	return spec.atomSourceWord.get(atom.atom) ?? atom.atom;
}

export function joinVariant(source) {
	return source.replace(/[\u0399\u03b9\u1fbe]/g, "\u0345").replace(/\u24dc/g, "\u24c2");
}

function atomBranches(atom, spec) {
	const bytes = atom.atom;
	const source = atomSource(atom, spec);
	const branches = source === bytes ? [bytes] : [bytes, source];
	if (!atom.loose && spec.atomIgnoreCase?.has(bytes)) {
		const joined = joinVariant(source);
		if (joined !== source) branches.push(joined);
	}
	return branches;
}

function overBudget(tails) {
	if (tails.length > MAX_CONTEXTS) return true;
	let held = 0;
	for (const tail of tails) held += tail.length;
	return held > MAX_CONTEXT_UNITS;
}

function walkChunk(chunk, tails, marks, base) {
	const rows = tails.map((tail) => {
		const starts = new Set();
		for (const piece of SEGMENTER.segment(tail + chunk)) starts.add(piece.index - tail.length);
		return { tail, broken: -1, starts };
	});
	let joined = 0;
	for (const row of rows) if (row.starts.has(0)) joined += 1;
	const joins = joined === rows.length;
	for (let at = 0; ; ) {
		const seen = new Set();
		let held = 0;
		let all = true;
		for (const row of rows) {
			if (!row.starts.has(at)) all = false;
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

function atomWalk(part, tails, spec) {
	const branches = part.loose ? null : atomBranches(part, spec);
	const pieces = branches ?? part.atom.split(WRITTEN_MARK_SPLIT).filter((piece) => piece.length > 0);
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

/** Cluster-boundary eligibility map across every native reading of `parts`, or `null` if over budget. */
export function eligibility(parts, spec) {
	const total = parts.reduce((sum, part) => sum + (part.text !== undefined ? part.text.length : part.atom.length), 0);
	const marks = new Uint8Array(total + 1);
	marks[0] = 1;
	let tails = [""];
	let base = 0;
	for (const part of parts) {
		if (part.text !== undefined) {
			const walked = walkChunk(part.text, tails, marks, base);
			if (!walked) return null;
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

function writingFamily(cluster) {
	if (!cluster || !LETTER.test(cluster)) return undefined;
	if (LATIN_LETTER.test(cluster)) return "latin";
	if (CJK_LETTER.test(cluster)) return "cjk";
	return undefined;
}

export function seedOf(parts) {
	return createHash("sha256").update(RANDOM_NAMESPACE).update("\u0000").update(JSON.stringify(parts)).digest();
}

export function streamOf(seed) {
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

function eligibleGaps(clusters) {
	const gaps = [];
	for (let at = 0; at + 1 < clusters.length; at++) {
		const left = writingFamily(clusters[at]);
		if (left !== undefined && left === writingFamily(clusters[at + 1])) gaps.push(at);
	}
	return gaps;
}

export function insertDelimiters(clusters, delimiters, select, stream) {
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

function swappable(clusters, at) {
	if (at + 1 >= clusters.length) return false;
	const family_ = writingFamily(clusters[at]);
	return family_ !== undefined && family_ === writingFamily(clusters[at + 1]) && clusters[at] !== clusters[at + 1];
}

function pairPlan(clusters) {
	const best = new Array(clusters.length + 2).fill(0);
	for (let at = clusters.length - 1; at >= 0; at--) {
		best[at] = best[at + 1];
		if (swappable(clusters, at)) best[at] = Math.max(best[at], 1 + best[at + 2]);
	}
	return best;
}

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

function sameFamilyChoice(cluster, choices) {
	const family_ = writingFamily(cluster);
	if (family_ === undefined) return false;
	return choices.some((choice) => choice !== cluster && writingFamily(choice) === family_);
}

function typoPick(cluster, choices, stream) {
	const family_ = writingFamily(cluster);
	const pool = choices.filter((choice) => choice !== cluster && writingFamily(choice) === family_);
	return pool[stream.int(pool.length)];
}

export function runStep(clusters, step, stream) {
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

export function framedRule(match, action, payload, params, at) {
	const label = action === "replace" ? "replace text" : `${action} payload`;
	if (payload.length === 0) return { error: `${at}: ${label} is empty` };
	if (payload === match) return { error: `${at}: ${label} leaves ${JSON.stringify(match)} unchanged, so the rule would never fire` };
	if (!payload.isWellFormed()) return { error: `${at}: ${label} is not well-formed Unicode` };
	if (CONTROL.test(payload)) return { error: `${at}: ${label} carries a structural control character` };
	if (WRITTEN_MARK.test(payload)) return { error: `${at}: ${label} carries a marker this file writes` };
	if (payload.includes(BJOIN)) return { error: `${at}: ${label} carries a joiner` };
	return { rule: { match, action, ...params, framed: true, payload, output: framed(payload) } };
}

export function readDelimiters(value, at) {
	const delimiters = value.delimiters;
	if (!Array.isArray(delimiters) || delimiters.length === 0) return { error: `${at}: delimiters must be a nonempty array` };
	for (const entry of delimiters) {
		const problem = validatePayloadAtom(entry, "delimiter", at);
		if (problem) return { error: problem };
	}
	const select = value.select === undefined ? "cycle" : value.select;
	if (select !== "cycle" && select !== "prng") return { error: `${at}: select must be cycle or prng` };
	return { delimiters: [...delimiters], select };
}

export function readSteps(value, at) {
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
			const problem = validatePayloadAtom(choice, "choice", where);
			if (problem) return { error: problem };
			if (graphemes(choice).length !== 1) return { error: `${where}: choice ${JSON.stringify(choice)} is not a single grapheme` };
		}
		out.push({ op, count: step.count, choices: [...step.choices] });
	}
	return { steps: out };
}
