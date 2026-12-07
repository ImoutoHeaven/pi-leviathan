import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const RULES_DIR = join(PACKAGE_DIR, "rules");

export const CONFIG_NAME = "leviathan.json";
export const DEFAULT_PROMPT = "prompt.md";
export const DEFAULT_TURNS = "turn0.yml";
export const DEFAULT_SCRUB = "scrub.yml";
export const DEFAULT_GATE = "gate.yml";
export const DEFAULT_PRUNE = "prune.yml";
export const DEFAULT_SECTIONS = "sections.yml";

export const SHIPPED_FILES = Object.freeze({
	persona: DEFAULT_PROMPT,
	turns: DEFAULT_TURNS,
	scrub: DEFAULT_SCRUB,
	gate: DEFAULT_GATE,
	prune: DEFAULT_PRUNE,
	sections: DEFAULT_SECTIONS,
});

export const INHERITS = Object.freeze(["keyed", "tree", "none"]);
export const TRANSCRIBE_MODES = Object.freeze([false, true, "strict"]);
export const HOIST_MODES = Object.freeze([false, true, "before", "after"]);
export const COT_FORMS = Object.freeze(["text", "toolcall"]);
export const DEFAULT_COT = "text:think";
export const DEFAULT_EMIT_TAG = "output";
export const DEFAULT_EMIT = `text:${DEFAULT_EMIT_TAG}`;

export const RESERVED_COT_NAMES = Object.freeze([
	"read",
	"write",
	"edit",
	"bash",
	"powershell",
	"ls",
	"find",
	"grep",
	"glob",
	"codemode",
	"tool_search",
	"ask_authorize_gate",
	"team",
	"subagent",
	"checkpoint",
	"history_read",
	"history_search",
	"history_list_items",
	"history_list_windows",
	"get_context_remaining",
]);

export const SLOTS = Object.freeze(["persona", "gate", "turns", "forge", "cot", "transcribe", "beat", "scrub", "cotprompt", "hoist", "prune", "sections", "emit", "emitprompt"]);
export const SWITCHES = Object.freeze(["persona", "gate", "turns", "forge", "transcribe", "beat", "scrub", "cotprompt", "hoist", "prune", "sections", "emit", "emitprompt"]);
export const SETTINGS_KEYS = Object.freeze([...SLOTS, "inherit"]);

const CONFIG_KEYS = Object.freeze(["default", "inherit", "rules"]);
const RULE_KEYS = Object.freeze(["provider", "model", ...SLOTS]);
const LAYERS = Object.freeze(["session", "rule", "default", "builtin"]);
const LEGACY_KEYS = new Set(["mode", "prompt", "forgeMaxChars", "cotTag"]);
const OFF = new Set(["off", "false", "no"]);
const ON = new Set(["on", "true", "yes"]);

const COT_ERROR = `cot must be text:<tag> or toolcall:<name>, and not ${RESERVED_COT_NAMES.join(", ")}`;
const EMIT_ERROR = "emit must be false, true, or text:<tag>";
const TRANSCRIBE_ERROR = 'transcribe must be false, true, or "strict"';
const HOIST_ERROR = 'hoist must be false, true, "before", or "after"';

export function emptyRecord() {
	return {
		persona: false,
		gate: false,
		turns: false,
		forge: false,
		cot: DEFAULT_COT,
		transcribe: false,
		beat: false,
		scrub: false,
		cotprompt: false,
		hoist: false,
		prune: false,
		sections: false,
		emit: false,
		emitprompt: false,
	};
}

export function cotSpec(value) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	const cut = text.indexOf(":");
	if (cut < 1) return null;
	const form = text.slice(0, cut).trim().toLowerCase();
	if (!COT_FORMS.includes(form)) return null;
	let name = text.slice(cut + 1).trim();
	const bracketed = /^<([^<>]+)>$/.exec(name)?.[1];
	if (bracketed !== undefined) {
		if (form !== "text") return null;
		name = bracketed;
	}
	if (form === "toolcall") {
		if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) return null;
		if (RESERVED_COT_NAMES.includes(name.toLowerCase())) return null;
		return { form, name };
	}
	return /^[A-Za-z][A-Za-z0-9_-]*$/.test(name) ? { form, name } : null;
}

export function emitSpec(value) {
	if (value === true) return { form: "text", name: DEFAULT_EMIT_TAG };
	if (typeof value !== "string") return null;
	const text = value.trim();
	const cut = text.indexOf(":");
	if (cut < 1) return null;
	const form = text.slice(0, cut).trim().toLowerCase();
	if (form !== "text") return null;
	let name = text.slice(cut + 1).trim();
	const bracketed = /^<([^<>]+)>$/.exec(name)?.[1];
	if (bracketed !== undefined) name = bracketed;
	return /^[A-Za-z][A-Za-z0-9_-]*$/.test(name) ? { form: "text", name } : null;
}

export function cotLabel(spec) {
	return `${spec.form}:${spec.name}`;
}

function pathSlot(value, shipped) {
	if (value === false) return { spec: false };
	if (value === true) return { spec: shipped };
	if (typeof value === "string" && value.trim() !== "") return { spec: value };
	return null;
}

function slotSpec(slot, value) {
	const shipped = SHIPPED_FILES[slot];
	if (shipped) return pathSlot(value, shipped);
	if (slot === "forge" || slot === "beat" || slot === "cotprompt" || slot === "emitprompt") {
		return value === false || value === true ? { spec: value } : null;
	}
	if (slot === "transcribe") return TRANSCRIBE_MODES.includes(value) ? { spec: value } : null;
	if (slot === "hoist") return HOIST_MODES.includes(value) ? { spec: value } : null;
	if (slot === "emit") {
		if (value === false) return { spec: false };
		const emit = emitSpec(value);
		return emit ? { spec: cotLabel(emit) } : null;
	}
	const cot = cotSpec(value);
	return cot ? { spec: cotLabel(cot) } : null;
}

function slotError(slot) {
	if (SHIPPED_FILES[slot]) return `${slot} must be false, true, or a non-empty path`;
	if (slot === "transcribe") return TRANSCRIBE_ERROR;
	if (slot === "hoist") return HOIST_ERROR;
	if (slot === "cot") return COT_ERROR;
	if (slot === "emit") return EMIT_ERROR;
	return `${slot} must be false or true`;
}

export function configPath(env = process.env, home = homedir()) {
	if (env?.PI_LEVIATHAN_CONFIG) return env.PI_LEVIATHAN_CONFIG;
	const agentDir = env?.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
	return join(agentDir, CONFIG_NAME);
}

export function globMatch(pattern, value) {
	const escaped = String(pattern)
		.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		.replace(/\\\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i").test(String(value));
}

function resolveShipped(config, spec, shipped) {
	if (isAbsolute(spec)) return spec;
	if (spec === shipped) return join(RULES_DIR, spec);
	return join(config.dir, spec);
}

export const promptPath = (config, spec) => resolveShipped(config, spec, DEFAULT_PROMPT);
export const turnsPath = (config, spec) => resolveShipped(config, spec, DEFAULT_TURNS);
export const scrubPath = (config, spec) => resolveShipped(config, spec, DEFAULT_SCRUB);
export const gatePath = (config, spec) => resolveShipped(config, spec, DEFAULT_GATE);
export const prunePath = (config, spec) => resolveShipped(config, spec, DEFAULT_PRUNE);
export const sectionsPath = (config, spec) => resolveShipped(config, spec, DEFAULT_SECTIONS);

function readRecord(value, keys, at) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${at} is not an object` };
	const prefix = `${at}: `;
	for (const key of Object.keys(value)) {
		if (!keys.includes(key)) return { error: `${prefix}${key} is not one of ${keys.join(", ")}` };
	}
	const record = {};
	for (const slot of SLOTS) {
		if (value[slot] === undefined) continue;
		const read = slotSpec(slot, value[slot]);
		if (!read) return { error: `${prefix}${slotError(slot)}` };
		record[slot] = read.spec;
	}
	return { record };
}

export function parseConfig(text, dir) {
	let data;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return { error: `invalid JSON: ${error.message}` };
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "not an object" };
	for (const key of Object.keys(data)) {
		if (!CONFIG_KEYS.includes(key)) {
			const hint = LEGACY_KEYS.has(key)
				? " (the record has persona, gate, turns, forge, cot, transcribe, beat, scrub, cotprompt, hoist, prune, sections, emit and emitprompt)"
				: "";
			return { error: `${key} is not a config key (${CONFIG_KEYS.join(", ")})${hint}` };
		}
	}
	const inherit = data.inherit === undefined ? "keyed" : data.inherit;
	if (!INHERITS.includes(inherit)) return { error: `inherit must be ${INHERITS.join(", ")}` };
	const fallback = readRecord(data.default === undefined ? {} : data.default, [...SLOTS], "default");
	if (fallback.error) return { error: fallback.error };
	const rules = data.rules === undefined ? [] : data.rules;
	if (!Array.isArray(rules)) return { error: "rules must be an array" };
	const out = [];
	for (const [index, rule] of rules.entries()) {
		const at = `rule ${index + 1}`;
		if (!rule || typeof rule !== "object" || Array.isArray(rule)) return { error: `${at} is not an object` };
		for (const key of Object.keys(rule)) {
			if (!RULE_KEYS.includes(key)) return { error: `${at}: ${key} is not one of ${RULE_KEYS.join(", ")}` };
		}
		for (const field of ["provider", "model"]) {
			if (rule[field] === undefined) continue;
			if (typeof rule[field] !== "string" || !rule[field]) return { error: `${at}: ${field} must be a non-empty string` };
		}
		const read = readRecord(rule, RULE_KEYS, at);
		if (read.error) return { error: read.error };
		out.push({ provider: rule.provider, model: rule.model, ...read.record });
	}
	return { config: { default: fallback.record, inherit, rules: out, dir, path: null } };
}

export function emptyConfig(dir) {
	return { default: {}, inherit: "keyed", rules: [], dir, path: null };
}

export function configCots(config) {
	const cots = new Set([DEFAULT_COT]);
	if (config?.default?.cot) cots.add(config.default.cot);
	for (const rule of config?.rules ?? []) {
		if (rule.cot) cots.add(rule.cot);
	}
	return cots;
}

export function cotNames(cots, resolved) {
	const names = new Set();
	for (const label of cots) {
		const spec = cotSpec(label);
		if (spec) names.add(spec.name);
	}
	if (resolved) names.add(cotSpec(resolved)?.name ?? resolved);
	return [...names];
}

export function configEmits(config) {
	const emits = new Set();
	if (config?.default?.emit && config.default.emit !== false) emits.add(config.default.emit);
	for (const rule of config?.rules ?? []) {
		if (rule.emit && rule.emit !== false) emits.add(rule.emit);
	}
	return emits;
}

export function emitNames(emits, resolved) {
	const names = new Set();
	for (const label of emits) {
		const spec = emitSpec(label);
		if (spec) names.add(spec.name);
	}
	if (resolved && resolved !== false) {
		const spec = emitSpec(resolved);
		if (spec) names.add(spec.name);
	}
	return [...names];
}

export function resolve(config, model, session = {}) {
	const provider = String(model?.provider ?? "");
	const id = String(model?.id ?? "");
	let ruleIndex = -1;
	let rule = null;
	for (let i = 0; i < config.rules.length; i++) {
		const candidate = config.rules[i];
		if (candidate.provider !== undefined && !globMatch(candidate.provider, provider)) continue;
		if (candidate.model !== undefined && !globMatch(candidate.model, id)) continue;
		ruleIndex = i;
		rule = candidate;
		break;
	}
	const layers = {
		session: session ?? {},
		rule: rule ?? {},
		default: config.default ?? {},
		builtin: emptyRecord(),
	};
	const record = { ruleIndex, rule, sources: {} };
	for (const slot of SLOTS) {
		for (const layer of LAYERS) {
			const value = layers[layer][slot];
			if (value === undefined) continue;
			record[slot] = value;
			record.sources[slot] = layer;
			break;
		}
	}
	record.inherit = session?.inherit ?? config.inherit;
	return record;
}

function absolutePath(value) {
	return isAbsolute(value) ? value : resolvePath(process.cwd(), value);
}

function settingValue(key, value) {
	if (value === undefined) return { value: undefined };
	if (key === "inherit") {
		const wanted = typeof value === "string" ? value.toLowerCase() : value;
		if (!INHERITS.includes(wanted)) return { error: `inherit must be ${INHERITS.join(", ")}` };
		return { value: wanted };
	}
	const shipped = SHIPPED_FILES[key];
	if (shipped) {
		if (value === false) return { value: false };
		if (value === true) return { value: shipped };
		if (typeof value !== "string" || !value.trim()) return { error: `a ${key} path must be non-empty` };
		// Keep bare shipped names portable across directories; resolve other paths from cwd.
		if (value === shipped) return { value: shipped };
		return { value: absolutePath(value) };
	}
	if (key === "transcribe" && typeof value === "string" && value.trim().toLowerCase() === "strict") {
		return { value: "strict" };
	}
	if (key === "hoist" && typeof value === "string") {
		const mode = value.trim().toLowerCase();
		if (mode === "before" || mode === "after") return { value: mode };
	}
	const read = slotSpec(key, value);
	if (!read) return { error: slotError(key) };
	return { value: read.spec };
}

export function sessionSettings(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "settings must be an object" };
	const out = {};
	for (const key of Object.keys(value)) {
		if (!SETTINGS_KEYS.includes(key)) return { error: `settings carries ${key}, which it does not take` };
		const read = settingValue(key, value[key]);
		if (read.error) return { error: read.error };
		if (read.value !== undefined) out[key] = read.value;
	}
	return { settings: out };
}

function commandPath(text) {
	const quote = text[0];
	if (quote !== '"' && quote !== "'") return { value: text };
	const close = text.indexOf(quote, 1);
	if (close < 0) return { error: `a ${quote} quote does not close` };
	if (close !== text.length - 1) return { error: `a value cannot follow the closing ${quote} quote` };
	const inner = text.slice(1, close);
	return inner.trim() ? { value: inner } : { error: "the quoted path is empty" };
}

export function settingFromCommand(name, value) {
	const key = String(name ?? "").toLowerCase();
	if (!SETTINGS_KEYS.includes(key)) return { error: `unknown setting: ${name}` };
	const text = String(value ?? "").trim();
	const keyword = text.toLowerCase();
	if (keyword === "default") return { key, value: undefined };
	if (!text) return { error: `${key} needs a value` };
	if (key === "cot" || key === "inherit") {
		const read = settingValue(key, text);
		return read.error ? { error: read.error } : { key, value: read.value };
	}
	if (OFF.has(keyword)) return { key, value: false };
	const shipped = SHIPPED_FILES[key];
	if (ON.has(keyword)) return { key, value: key === "emit" ? DEFAULT_EMIT : shipped ?? true };
	if (key === "transcribe" && keyword === "strict") return { key, value: "strict" };
	if (key === "hoist" && (keyword === "before" || keyword === "after")) return { key, value: keyword };
	if (shipped) {
		const unquoted = commandPath(text);
		if (unquoted.error) return { error: `${key}: ${unquoted.error}` };
		const read = settingValue(key, unquoted.value);
		return read.error ? { error: read.error } : { key, value: read.value };
	}
	const read = settingValue(key, text);
	return read.error ? { error: read.error } : { key, value: read.value };
}

// Byte-keyed cache so same-tick or same-size edits invalidate immediately.
const cache = new Map();

export function loadConfig(path, fallbackDir) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { config: emptyConfig(fallbackDir) };
	}
	const hit = cache.get(path);
	if (hit && hit.text === text) {
		if (hit.config) return { config: { ...hit.config, path } };
		return { config: emptyConfig(fallbackDir), error: `${path}: ${hit.error}` };
	}
	const parsed = parseConfig(text, dirname(path));
	cache.set(path, { text, config: parsed.config, error: parsed.error });
	if (parsed.config) return { config: { ...parsed.config, path } };
	return { config: emptyConfig(fallbackDir), error: `${path}: ${parsed.error}` };
}
