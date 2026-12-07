import { INHERITS, sessionSettings } from "./config.js";

export const ENV_NAME = "PI_LEVIATHAN";

export function modelKey(model) {
	return JSON.stringify([model?.provider ?? "", model?.id ?? ""]);
}

export function modelLabel(key) {
	if (key === "*") return key;
	const pair = tuple(key);
	return pair ? `${pair[0]}/${pair[1]}` : String(key ?? "");
}

export function isModelKey(value) {
	return value === "*" || tuple(value) !== null;
}

// Require exact canonical JSON spelling so string comparison matches one key per pair.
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

export function encode(value, pid) {
	if (!value) return null;
	const out = { k: value.key, p: pid, i: value.scope };
	const settings = value.settings && typeof value.settings === "object" ? value.settings : null;
	if (settings && Object.keys(settings).length) out.s = { ...settings };
	return JSON.stringify(out);
}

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
	if (!INHERITS.includes(data.i)) return null;
	const read = sessionSettings(data.s === undefined ? {} : data.s);
	if (read.error) return null;
	if (read.settings.inherit !== undefined && read.settings.inherit !== data.i) return null;
	return { key: data.k, self: data.p === pid, scope: data.i, settings: read.settings };
}

export function publish(env, value, pid) {
	const encoded = encode(value, pid);
	if (encoded === null) delete env[ENV_NAME];
	else env[ENV_NAME] = encoded;
}

export function applies(value, key) {
	return value.key === "*" || value.key.toLowerCase() === key.toLowerCase();
}
