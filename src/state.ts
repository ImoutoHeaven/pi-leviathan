import { basename, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applies, isModelKey, modelKey, publish } from "./channel.js";
import {
	configCots,
	configPath,
	cotNames,
	cotSpec,
	DEFAULT_GATE,
	gatePath,
	loadConfig,
	PACKAGE_DIR,
	promptPath,
	resolve,
	RULES_DIR,
	scrubPath,
	sessionSettings,
	SWITCHES,
	turnsPath,
} from "./config.js";
import { loadGate } from "./gate.js";
import { loadScrub, scrubText } from "./scrub.js";
import { loadTurns } from "./turns.js";
import { cachedFile } from "./yaml-cache.js";

const GLYPHS = Object.freeze({
	persona: "\u{1F3AD}",
	gate: "\u{1F6E1}\u{FE0F}",
	turns: "\u{1F4AC}",
	forge: "\u2692\u{FE0F}",
	transcribe: "\u{1F4DD}",
	beat: "\u{1F551}",
	scrub: "\u{1FA92}",
	cotprompt: "\u{1F4D0}",
	hoist: "\u{1F9F1}",
});

const PROCESS_ANSWER = Symbol.for("pi-leviathan.process-answer");

export type TurnSpec =
	| { role: "user"; text: string }
	| { role: "assistant"; cot: string; text: string; call: { name: string; arguments: Record<string, any> } | null }
	| { role: "toolResult"; name: string; text: string };

export type TranscribeMode = false | true | "strict";
export type HoistMode = false | true | "before" | "after";
export type CotForm = { form: "text" | "toolcall"; name: string };

export type Decision = {
	key: string;
	persona: string | false;
	turnsSpec: string | false;
	forge: boolean;
	gateSpec: string | false;
	gate: ReturnType<typeof loadGate>["spec"] | null;
	transcribe: TranscribeMode;
	beat: boolean;
	cotprompt: boolean;
	hoist: HoistMode;
	scrubSpec: string | false;
	scrub: ReturnType<typeof loadScrub>["spec"] | null;
	cot: string;
	cotNames: string[];
	cotForm: CotForm;
	text: string | null;
	turns: TurnSpec[] | null;
	turnsError: string | null;
	scrubError: string | null;
	gateError: string | null;
	turnsPath: string | null;
	promptPath: string | null;
	sources: Record<string, string>;
	ruleIndex: number;
	inherit: string;
	configPath: string | null;
	error?: string;
};

export type Settings = {
	persona?: string | false;
	gate?: string | false;
	transcribe?: TranscribeMode;
	beat?: boolean;
	cotprompt?: boolean;
	hoist?: HoistMode;
	turns?: string | false;
	forge?: boolean;
	scrub?: string | false;
	cot?: string;
	inherit?: string;
};

export type Answer = { key: string; settings: Settings };

export type State = {
	api: ExtensionAPI;
	override: Answer | null;
	delivery: {
		key: string;
		persona: string | false;
		turns: string | false;
		scrub: string | false;
		cotprompt: boolean;
		delivered: boolean;
		prompted: boolean;
		injected: boolean;
		scrubbed: boolean;
	} | null;
	decision: Decision | null;
	// Captured when building a request so gate calls read the table that request actually used.
	request: { scrub: Decision["scrub"]; gate: Decision["gate"] } | null;
	gateDigest: string | null;
	reported: Set<string>;
	blocked: Set<string>;
	cotTools: Set<string>;
	options: any;
	forced: { owner: any; source: string; applied: string } | null;
};

export function createState(api: ExtensionAPI): State {
	return {
		api,
		override: null,
		delivery: null,
		decision: null,
		request: null,
		gateDigest: null,
		reported: new Set(),
		blocked: new Set(),
		cotTools: new Set(),
		options: null,
		forced: null,
	};
}

export function readProcessAnswer(): Answer | null {
	const value = (globalThis as any)[PROCESS_ANSWER];
	if (!value || typeof value !== "object" || !isModelKey(value.key)) return null;
	const read = sessionSettings(value.settings ?? {});
	if (read.error) return null;
	return { key: value.key, settings: read.settings as Settings };
}

export function writeProcessAnswer(next: Answer | null) {
	(globalThis as any)[PROCESS_ANSWER] = next ? { ...next, settings: { ...next.settings } } : null;
}

export function setAnswer(s: State, next: Answer | null) {
	s.override = next;
	writeProcessAnswer(next);
}

export function report(s: State, ctx: any, message: string, type = "error") {
	const key = `${type}:${message}`;
	if (s.reported.has(key)) return;
	try {
		const ui = ctx?.ui;
		if (!ui || ctx?.hasUI === false) return;
		ui.notify(`pi-leviathan: ${message}`, type);
		s.reported.add(key);
	} catch {
		// Missing or inactive UI must not break the session.
	}
}

export function hasModel(ctx: any) {
	return Boolean(ctx?.model?.provider) && Boolean(ctx?.model?.id);
}

function readPrompt(s: State, path: string, ctx: any) {
	const hit = cachedFile(path, "prompt", (text: string) => {
		const trimmed = text.trim();
		return trimmed ? { value: trimmed } : { error: `${basename(path)} is empty` };
	});
	if (hit.error) {
		report(s, ctx, hit.error);
		return undefined;
	}
	return hit.value;
}

export function buildDecision(s: State, ctx: any): Decision {
	const key = modelKey(ctx?.model);
	if (s.decision && s.decision.key === key) return s.decision;
	const loaded = loadConfig(configPath(), PACKAGE_DIR);
	if (loaded.error) report(s, ctx, loaded.error);
	const config = loaded.config;
	const scope = s.override?.settings.inherit ?? config.inherit;
	const tree = scope === "tree";
	const session = s.override && (tree || applies(s.override, key)) ? s.override : null;
	const settings = session?.settings ?? {};
	const record = resolve(config, ctx?.model, settings);

	const personaSpec = typeof record.persona === "string" ? promptPath(config, record.persona) : null;
	const turnsSpec = typeof record.turns === "string" ? turnsPath(config, record.turns) : null;
	const scrubSpec = typeof record.scrub === "string" ? scrubPath(config, record.scrub) : null;
	const gateSpec = typeof record.gate === "string" ? gatePath(config, record.gate) : null;
	const text = personaSpec ? readPrompt(s, personaSpec, ctx) ?? null : null;

	let turns: TurnSpec[] | null = null;
	let turnsError: string | null = null;
	if (turnsSpec) {
		const file = loadTurns(turnsSpec);
		if (file.error) {
			turnsError = file.error;
			report(s, ctx, file.error, "warning");
		} else turns = file.specs;
	}

	let gate: ReturnType<typeof loadGate>["spec"] | null = null;
	let gateError: string | null = null;
	if (gateSpec) {
		const file = loadGate(gateSpec);
		if (file.error) {
			gateError = file.error;
			report(s, ctx, file.error, "warning");
		} else gate = file.spec ?? null;
	}

	let scrub: ReturnType<typeof loadScrub>["spec"] | null = null;
	let scrubError: string | null = null;
	if (scrubSpec) {
		const table = gate ?? loadGate(join(RULES_DIR, DEFAULT_GATE)).spec ?? null;
		const file = loadScrub(scrubSpec, table?.codes ?? []);
		if (file.error) {
			scrubError = file.error;
			report(s, ctx, file.error, "warning");
		} else scrub = file.spec ?? null;
	}

	s.decision = {
		key,
		persona: personaSpec ?? false,
		turnsSpec: turnsSpec ?? false,
		forge: record.forge === true,
		gateSpec: gateSpec ?? false,
		gate,
		transcribe: record.transcribe === "strict" ? "strict" : record.transcribe === true,
		beat: record.beat === true,
		cotprompt: record.cotprompt === true,
		hoist: record.hoist === "before" || record.hoist === "after" ? record.hoist : record.hoist === true,
		scrubSpec: scrubSpec ?? false,
		scrub,
		cot: record.cot,
		cotNames: cotNames(configCots(config), record.cot),
		cotForm: cotSpec(record.cot) ?? { form: "text", name: "think" },
		text,
		turns,
		turnsError,
		scrubError,
		gateError,
		turnsPath: turnsSpec,
		promptPath: personaSpec,
		sources: record.sources,
		ruleIndex: record.ruleIndex,
		inherit: scope,
		configPath: config.path,
		error: loaded.error,
	};
	return s.decision;
}

export function slotValue(current: Decision, slot: string) {
	if (slot === "turns") return current.turnsSpec;
	if (slot === "scrub") return current.scrubSpec;
	if (slot === "gate") return current.gateSpec;
	return current[slot as keyof Decision];
}

export function footerState(current: Decision, delivery: State["delivery"]) {
	const on = SWITCHES.filter((slot) => slotValue(current, slot) !== false);
	const lost =
		Boolean(current.turnsError) ||
		Boolean(current.scrubError) ||
		Boolean(current.gateError) ||
		(current.persona !== false && !current.text) ||
		Boolean(
			delivery &&
				delivery.key === current.key &&
				delivery.persona === current.persona &&
				delivery.turns === current.turnsSpec &&
				delivery.cotprompt === current.cotprompt &&
				((current.persona !== false && !delivery.delivered) ||
					(current.cotprompt && !delivery.prompted) ||
					(current.turnsSpec !== false && !delivery.injected)),
		);
	if (on.length === 0) return lost ? "Leviathan !" : "Leviathan";
	return `Leviathan ${on.map((slot) => GLYPHS[slot]).join("")}${lost ? "!" : ""}`;
}

export function updateStatus(s: State, ctx: any, current: Decision) {
	try {
		ctx?.ui?.setStatus?.("leviathan", footerState(current, s.delivery));
	} catch {
		// Headless sessions may omit status rendering.
	}
}

export function noteDelivery(
	s: State,
	ctx: any,
	current: Decision,
	delivered: boolean,
	prompted: boolean,
	injected: boolean,
	scrubbed: boolean,
) {
	const before = s.delivery;
	s.delivery = {
		key: current.key,
		persona: current.persona,
		turns: current.turnsSpec,
		scrub: current.scrubSpec,
		cotprompt: current.cotprompt,
		delivered,
		prompted,
		injected,
		scrubbed,
	};
	if (
		before &&
		before.key === s.delivery.key &&
		before.persona === s.delivery.persona &&
		before.turns === s.delivery.turns &&
		before.scrub === s.delivery.scrub &&
		before.cotprompt === s.delivery.cotprompt &&
		before.delivered === s.delivery.delivered &&
		before.prompted === s.delivery.prompted &&
		before.injected === s.delivery.injected &&
		before.scrubbed === s.delivery.scrubbed
	) {
		return;
	}
	updateStatus(s, ctx, current);
}

export function forgetDelivery(s: State) {
	s.delivery = null;
}

export function releaseForced(s: State) {
	const held = s.forced;
	if (!held) return;
	s.forced = null;
	const owner = held.owner;
	if (owner && typeof owner === "object" && owner.forceSystemPrompt === held.applied) owner.forceSystemPrompt = held.source;
}

export function syncForced(s: State, spec: any, options: any) {
	if (!options || typeof options !== "object") return;
	const at = options.forceSystemPrompt;
	const held = s.forced;
	if (held && held.owner !== options) releaseForced(s);
	const current = s.forced;
	if (at === undefined || !spec) {
		if (current) releaseForced(s);
		return;
	}
	if (current) {
		if (current.applied !== at) {
			releaseForced(s);
		} else {
			const next = scrubText(current.source, spec);
			current.applied = next;
			if (next !== at) options.forceSystemPrompt = next;
			return;
		}
	}
	const applied = scrubText(at, spec);
	s.forced = { owner: options, source: at, applied };
	if (applied !== at) options.forceSystemPrompt = applied;
}

export function syncChannel(s: State, ctx: any, inherit: string) {
	if (inherit !== "tree" && s.override?.key === "*") {
		if (!hasModel(ctx)) {
			publish(process.env, null, process.pid);
			return;
		}
		s.override = { ...s.override, key: modelKey(ctx.model) };
		writeProcessAnswer(s.override);
	}
	publish(
		process.env,
		inherit === "none" || !s.override
			? null
			: { ...s.override, key: inherit === "tree" ? "*" : s.override.key, scope: inherit },
		process.pid,
	);
}
