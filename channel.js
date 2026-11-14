/**
 * The one value a session hands to the processes it starts.
 *
 * A pi session is an OS process, and a process it spawns inherits its environment. That is the
 * channel: the parent writes its decision, the child reads it.
 *
 * Only a pi process writes it. A value is accepted when its publisher pid is this process's parent
 * (a direct child reading what its session wrote) or this process itself (a reload reading back its
 * own mirror). Anything else is discarded and overwritten. A wrapper that puts a shell between the
 * two changes the parent pid, so that path falls back to the config.
 *
 * JSON, because model ids carry `@`, `/` and `.`, and any single-character separator would split
 * them.
 */

import { sessionSettings } from "./config.js";

export const ENV_NAME = "PI_LEVIATHAN";

/**
 * The key a value is published under: the model's provider and id as one JSON array.
 *
 * A joined string cannot say where one component ends, and both components are free text: `a/b` + `c`
 * and `a` + `b/c` would spell one key, and a value written for one model would govern the other.
 * JSON quotes both components, so the pair is what the key says.
 */
export function modelKey(model) {
	return JSON.stringify([model?.provider ?? "", model?.id ?? ""]);
}

/** The key as a reader sees it: `provider/id`, or `*`. A value that names no model is shown as it
 * stands, with no attempt to read a provider and an id out of it. */
export function modelLabel(key) {
	if (key === "*") return key;
	const pair = tuple(key);
	return pair ? `${pair[0]}/${pair[1]}` : String(key ?? "");
}

/**
 * Whether a value is a key this file could have written: the tree scope, or a provider and an id.
 *
 * Every way a key arrives — the payload, the process answer — passes through here, so a spelling this
 * file never wrote names no model instead of being read as one.
 */
export function isModelKey(value) {
	return value === "*" || tuple(value) !== null;
}

/**
 * The pair a key spells, or null when it is not a key this file writes.
 *
 * The spelling is checked, not only the shape: a pair is accepted when `JSON.stringify` of it gives
 * back the bytes exactly. A key arrives from another process or from a cached answer, and string
 * comparison is what decides whether a value governs a model, so a second spelling of one pair would
 * be a second key. Anything else — another spacing, an escape, `*` — names no model.
 */
function tuple(key) {
	if (typeof key !== "string" || key === "*") return null;
	let pair;
	try {
		pair = JSON.parse(key);
	} catch {
		return null;
	}
	if (!Array.isArray(pair) || pair.length !== 2) return null;
	if (!pair.every((part) => typeof part === "string")) return null;
	return JSON.stringify(pair) === key ? pair : null;
}

/** The payload for `value`, or null when the process holds no decision. An empty settings object
 * writes no `s`, so a session that set nothing publishes the bytes it always published. */
export function encode(value, pid) {
	if (!value) return null;
	const out = { k: value.key, p: pid };
	const settings = value.settings && typeof value.settings === "object" ? value.settings : null;
	if (settings && Object.keys(settings).length) out.s = { ...settings };
	return JSON.stringify(out);
}

/**
 * Parse a value, or null when it is malformed or came from outside this process tree. `self`
 * marks a value this process wrote, which survives its own next session.
 *
 * The settings travel with the answer: an absent `s` is an empty set, and a malformed one rejects the
 * whole payload, because a half-applied answer would publish a decision nobody wrote.
 */
export function decode(raw, { ppid, pid }) {
	if (!raw) return null;
	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!data || typeof data !== "object") return null;
	if (!isModelKey(data.k)) return null;
	if (data.p !== ppid && data.p !== pid) return null;
	const read = sessionSettings(data.s === undefined ? {} : data.s);
	if (read.error) return null;
	return { key: data.k, self: data.p === pid, settings: read.settings };
}

/** Write the process mirror: the decision, or nothing at all. */
export function publish(env, value, pid) {
	const encoded = encode(value, pid);
	if (encoded === null) delete env[ENV_NAME];
	else env[ENV_NAME] = encoded;
}

/** Whether a value governs this model. `*` governs every model in the tree. */
export function applies(value, key) {
	return value.key === "*" || value.key.toLowerCase() === key.toLowerCase();
}
