import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applies, isModelKey, modelKey, publish } from "./channel.js";
import { sessionSettings, SWITCHES } from "./config.js";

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
	prune: "\u2702\uFE0F",
	sections: "\u{1F9E9}",
	emit: "\u{1F4E6}",
	emitprompt: "\u{1F4CB}",
});

const PROCESS_ANSWER = Symbol.for("pi-leviathan.process-answer");

export type TurnSpec =
	| { role: "user"; text: string }
	| { role: "assistant"; cot: string; text: string; call: { name: string; arguments: Record<string, any> } | null }
	| { role: "toolResult"; name: string; text: string };

export type TranscribeMode = false | true | "strict";
export type HoistMode = false | true | "before" | "after";
export type CotForm = { form: "text" | "toolcall"; name: string };
export type EmitForm = { form: "text"; name: string };

export type Decision = {
	key: string;
	persona: string | false;
	turnsSpec: string | false;
	forge: boolean;
	gateSpec: string | false;
	gate: any | null;
	transcribe: TranscribeMode;
	beat: boolean;
	cotprompt: boolean;
	hoist: HoistMode;
	scrubSpec: string | false;
	scrub: any | null;
	pruneSpec: string | false;
	prune: any | null;
	sectionsSpec: string | false;
	sections: any | null;
	emit: string | false;
	emitForm: EmitForm | null;
	emitTag: string;
	emitNames: string[];
	allEmitNames: string[];
	emitprompt: boolean;
	emitPromptActive: boolean;
	emitError: string | null;
	cot: string;
	cotNames: string[];
	allCotNames: string[];
	cotForm: CotForm;
	text: string | null;
	turns: TurnSpec[] | null;
	turnsError: string | null;
	scrubError: string | null;
	gateError: string | null;
	pruneError: string | null;
	sectionsError: string | null;
	turnsPath: string | null;
	promptPath: string | null;
	sectionsPath: string | null;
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
	prune?: string | false;
	sections?: string | false;
	emit?: string | false;
	emitprompt?: boolean;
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
		sections: string | false;
		cotprompt: boolean;
		emitprompt: boolean;
		delivered: boolean;
		prompted: boolean;
		injected: boolean;
		scrubbed: boolean;
		sectionsDelivered: boolean;
	} | null;
	decision: Decision | null;
	// Captured when building a request so gate calls read the table that request actually used.
	request: { scrub: Decision["scrub"]; gate: Decision["gate"] } | null;
	gateDigest: string | null;
	reported: Set<string>;
	blocked: Set<string>;
	pruned: Set<string>;
	pruneFailed: boolean;
	cotTools: Set<string>;
	seenCotNames: Set<string>;
	seenEmitNames: Set<string>;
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
		pruned: new Set(),
		pruneFailed: false,
		cotTools: new Set(),
		seenCotNames: new Set(),
		seenEmitNames: new Set(),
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

export function resolveSessionOverride(override: Answer | null, configInherit: string, key: string) {
	const scope = override?.settings.inherit ?? configInherit;
	const governed = Boolean(override) && (scope === "tree" || applies(override!, key));
	return { scope, governed, settings: governed ? override!.settings : ({} as Settings) };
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

export function slotValue(current: Decision, slot: string) {
	if (slot === "turns") return current.turnsSpec;
	if (slot === "scrub") return current.scrubSpec;
	if (slot === "gate") return current.gateSpec;
	if (slot === "prune") return current.pruneSpec;
	if (slot === "sections") return current.sectionsSpec;
	return current[slot as keyof Decision];
}

export function footerState(current: Decision, delivery: State["delivery"], pruneFailed = false) {
	const on = SWITCHES.filter((slot) => slotValue(current, slot) !== false);
	const lost =
		Boolean(current.turnsError) ||
		Boolean(current.scrubError) ||
		Boolean(current.gateError) ||
		Boolean(current.pruneError) ||
		Boolean(current.sectionsError) ||
		Boolean(current.emitError) ||
		Boolean(current.prune && pruneFailed) ||
		(current.persona !== false && !current.text) ||
		Boolean(
			delivery &&
				delivery.key === current.key &&
				delivery.persona === current.persona &&
				delivery.turns === current.turnsSpec &&
				delivery.sections === current.sectionsSpec &&
				delivery.cotprompt === current.cotprompt &&
				delivery.emitprompt === current.emitPromptActive &&
				((current.persona !== false && !delivery.delivered) ||
					((current.cotprompt || current.emitPromptActive) && !delivery.prompted) ||
					(current.turnsSpec !== false && !delivery.injected) ||
					(current.sectionsSpec !== false && !delivery.sectionsDelivered)),
		);
	if (on.length === 0) return lost ? "Leviathan !" : "Leviathan";
	return `Leviathan ${on.map((slot) => GLYPHS[slot]).join("")}${lost ? "!" : ""}`;
}

export function updateStatus(s: State, ctx: any, current: Decision) {
	try {
		ctx?.ui?.setStatus?.("leviathan", footerState(current, s.delivery, s.pruneFailed));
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
	sectionsDelivered = false,
) {
	const before = s.delivery;
	s.delivery = {
		key: current.key,
		persona: current.persona,
		turns: current.turnsSpec,
		scrub: current.scrubSpec,
		sections: current.sectionsSpec,
		cotprompt: current.cotprompt,
		emitprompt: current.emitPromptActive,
		delivered,
		prompted,
		injected,
		scrubbed,
		sectionsDelivered,
	};
	if (
		before &&
		before.key === s.delivery.key &&
		before.persona === s.delivery.persona &&
		before.turns === s.delivery.turns &&
		before.scrub === s.delivery.scrub &&
		before.sections === s.delivery.sections &&
		before.cotprompt === s.delivery.cotprompt &&
		before.emitprompt === s.delivery.emitprompt &&
		before.delivered === s.delivery.delivered &&
		before.prompted === s.delivery.prompted &&
		before.injected === s.delivery.injected &&
		before.scrubbed === s.delivery.scrubbed &&
		before.sectionsDelivered === s.delivery.sectionsDelivered
	) {
		return;
	}
	updateStatus(s, ctx, current);
}

export function forgetDelivery(s: State) {
	s.delivery = null;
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
