/** U+200B, the zero-width space: the marker that survives the widest range of gateways. */
export const ZW = "\u200b";
/** U+00AD, a soft hyphen: an intra-word break a tokenizer keeps inside the word. */
export const SHY = "\u00ad";
/** U+034F, the combining grapheme joiner. Kept because some gateways accept it; not all do. */
export const CGJ = "\u034f";
/**
 * U+2060, the word joiner, and U+200B, the zero-width space.
 * A written replacement travels as `J + text + J + ZW`.
 */
export const BJOIN = "\u2060";
/** The closing half of a replacement frame. */
export const FRAME_CLOSE = `${BJOIN}${ZW}`;

/** The markers this file writes: U+200B (`zw`/`first`), U+00AD (`soft`), U+034F (`cgj`). */
export const WRITTEN_MARK = /[\u200b\u00ad\u034f]/;
const WRITTEN_MARK_ALL = /[\u200b\u00ad\u034f]/g;
export const WRITTEN_MARK_SPLIT = /([\u200b\u00ad\u034f])/u;

/** Every format character removed from echoed gate codes except the reserved frame joiner. */
const FORMAT_CHARS = /[\u200b\u200c\u200d\ufeff\u00ad\u034f\u180e]/g;

/** Structural control bytes no payload may carry (C0/C1 minus TAB, LF, CR). */
export const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export const SCRUB_ACTIONS = Object.freeze(["zw", "first", "soft", "cgj", "replace", "delimiter", "prandom"]);
export const SCRUB_SCOPES = Object.freeze(["system", "system+user"]);

/** Locale-pinned native grapheme segmenter so rule payloads compile identically across hosts. */
export const SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

export function graphemes(text) {
	return [...SEGMENTER.segment(text)].map((part) => part.segment);
}

export function framed(payload) {
	return BJOIN + payload + FRAME_CLOSE;
}

export function stripWritten(value) {
	return String(value ?? "").replace(WRITTEN_MARK_ALL, "");
}

export function stripMarkers(value) {
	return String(value ?? "").replace(FORMAT_CHARS, "");
}

export function isOwnedMark(text) {
	return text.length === 1 && WRITTEN_MARK.test(text);
}

/** Shared validation for literal payload atoms (delimiters and typo choices). */
export function validatePayloadAtom(entry, label, at) {
	if (typeof entry !== "string" || entry.length === 0) return `${at}: every ${label} must be a nonempty string`;
	if (!entry.isWellFormed()) return `${at}: ${label} ${JSON.stringify(entry)} is not well-formed Unicode`;
	if (CONTROL.test(entry)) return `${at}: ${label} ${JSON.stringify(entry)} carries a structural control character`;
	if (WRITTEN_MARK.test(entry)) return `${at}: ${label} ${JSON.stringify(entry)} carries a marker this file writes`;
	if (entry.includes(BJOIN)) return `${at}: ${label} ${JSON.stringify(entry)} carries a joiner`;
	return null;
}

function markAfterFirst(text, marker) {
	const runes = [...text];
	if (runes.length < 2) return text;
	if (/^\s+$/.test(text)) return text;
	return runes[0] + marker + runes.slice(1).join("");
}

export function marksTouchWords(marked) {
	for (let at = 0; at < marked.length; at++) {
		if (!WRITTEN_MARK.test(marked[at])) continue;
		const before = marked[at - 1];
		const after = marked[at + 1];
		if ((before === undefined || /\s/.test(before)) && (after === undefined || /\s/.test(after))) return false;
	}
	return true;
}

export function applyAction(action, text, replacement) {
	switch (action) {
		case "first":
			return markAfterFirst(text, ZW);
		case "zw":
			if (!/\S/.test(text)) return text;
			if (!/\s/.test(text)) return markAfterFirst(text, ZW);
			return text.replace(/\s+/g, (gap, offset, whole) => {
				const followed = offset + gap.length < whole.length;
				return followed ? gap + ZW : ZW + gap;
			});
		case "soft":
			return text.replace(/\S+/g, (token) => {
				const runes = [...token];
				if (runes.length <= 4) return token;
				return runes[0] + runes[1] + SHY + runes.slice(2).join("");
			});
		case "cgj":
			return text.replace(/\S+/g, (token) => markAfterFirst(token, CGJ));
		case "replace":
			return typeof replacement === "string" && replacement.length > 0 ? framed(replacement) : text;
		default:
			return text;
	}
}
