/**
 * Ten slots, ten jobs, no bundle.
 *
 * A model is whatever its record resolves to: `persona` puts text at the head of the system prompt
 * and withholds pi's stock identity sentence, `gate` declares `ask_authorize_gate`, `turns` splices a
 * fabricated conversation ahead of the first non-system message, `forge` refills the reasoning pi
 * drops for a turn another model wrote, `cot` says how reasoning is written (`text:<tag>` or
 * `toolcall:<name>`), `transcribe` promotes turns into unsigned plaintext fences (`true` merges all
 * readable `thinking`, `"strict"` keeps native plaintext `thinking` and inline fences while dropping
 * encrypted summaries), `beat` stamps visible assistant replies
 * with their turn index, `scrub` rewrites the strings a gateway pattern-matches in the outbound
 * request, and `cotprompt` states the cot format in the system prompt.
 *
 * `cotprompt` reads the form and the name `cot` resolves to, the way `turns`, `forge` and `transcribe`
 * already do, so it stays a switch and carries no value of its own.
 *
 * Every slot resolves independently down session -> first matching rule -> the file's `default` ->
 * a built-in record with every switch off. Installing the extension with no config changes nothing.
 */

import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { authorizeGate, gateDeclaration, loadGate, normalizeFields, GATE_TOOL } from "./gate.js";
import {
	configCots,
	configPath,
	cotNames,
	cotSpec,
	DEFAULT_GATE,
	DEFAULT_PROMPT,
	DEFAULT_SCRUB,
	DEFAULT_TURNS,
	gatePath,
	globMatch,
	loadConfig,
	parseConfig,
	promptPath,
	resolve,
	scrubPath,
	sessionSettings,
	settingFromCommand,
	SLOTS,
	SWITCHES,
	turnsPath,
} from "./config.js";
import { COT_ACK, beatClear, beatHistory, transcribeHistory } from "./cot.js";
import { applies, decode, ENV_NAME, isModelKey, modelKey, modelLabel, publish } from "./channel.js";
import { forgeHistory } from "./forge.js";
import { guidanceAligned, loadScrub, personaAligned, personaWitness, scrubMessages, scrubText } from "./scrub.js";
import { cachedFile, loadTurns, toMessages } from "./turns.js";
import { canHoist, hoistSections, splitHoistPrefix } from "./hoist.js";
import { registerCommands } from "./commands.ts";

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));
/**
 * Pi marks a routed selection with this sentinel. On such a selection `ctx.model` is the virtual
 * router, and Pi picks the physical model per request after `context_with_system` has already run.
 * Running `forge` alone would keep native `thinking` blocks and double-trace whenever the router
 * picks the same physical model twice; promoting via `transcribe` strips native blocks so both same-
 * and cross-model routes receive a single plaintext trace.
 */
const VIRTUAL_MODEL_API = "pi-virtual";
const PREAMBLE = "preamble";
/**
 * The identity sentence the current host writes, and the one this file withholds. The check reads the
 * assignment out of the resolved host, so a reworded sentence fails there rather than the slot
 * quietly stopping here.
 */
const STOCK_PREAMBLE =
	"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

/** The footer glyph for each switch, in the order the footer renders them. */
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

/**
 * The table, the tool declaration and the ruling text live in the file a session's `gate` slot names.
 * A code reaches `normalizeFields` in gate.js as it arrived: every marker a rule writes comes off there,
 * a complete current frame maps back through the request's own scrub spec, and the joiner of an
 * incomplete or unknown frame stays in the code so it fails the declared set as an unsupported form.
 */

type TurnSpec =
	| { role: "user"; text: string }
	| { role: "assistant"; cot: string; text: string; call: { name: string; arguments: Record<string, any> } | null }
	| { role: "toolResult"; name: string; text: string };

type TranscribeMode = false | true | "strict";
type HoistMode = false | true | "before" | "after";
type CotForm = { form: "text" | "toolcall"; name: string };

type Decision = {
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

type Settings = {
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

type Answer = { key: string; settings: Settings };

const PROCESS_ANSWER = Symbol.for("pi-leviathan.process-answer");

function readProcessAnswer(): Answer | null {
	const value = (globalThis as any)[PROCESS_ANSWER];
	if (!value || typeof value !== "object" || !isModelKey(value.key)) return null;
	const read = sessionSettings(value.settings ?? {});
	if (read.error) return null;
	return { key: value.key, settings: read.settings as Settings };
}

function writeProcessAnswer(next: Answer | null) {
	(globalThis as any)[PROCESS_ANSWER] = next ? { ...next, settings: { ...next.settings } } : null;
}

type State = {
	api: ExtensionAPI;
	override: Answer | null;
	delivery: {
		key: string;
		persona: string | false;
		turns: string | false;
		scrub: string | false;
		delivered: boolean;
		prompted: boolean;
		injected: boolean;
		scrubbed: boolean;
	} | null;
	decision: Decision | null;
	/**
	 * The request state the gate call reads: the scrub spec it decodes codes with, and the gate spec it
	 * rules by.
	 *
	 * The gate call arrives after that request was transformed, and `model_select` can fire between the
	 * two on a host that emits it immediately. Reading the live decision there would answer with a file
	 * the model never read this turn, so both specs are captured where the request is built and kept
	 * until the next request replaces them.
	 */
	request: { scrub: Decision["scrub"]; gate: Decision["gate"] } | null;
	/** The declaration digest the tool was last registered with, so a re-read file redeclares it once. */
	gateDigest: string | null;
	reported: Set<string>;
	blocked: Set<string>;
	cotTools: Set<string>;
	options: any;
	/**
	 * The forced system prompt this file rewrote, and the owner's own text, when one is being projected.
	 *
	 * A run's `forceSystemPrompt` is another extension's text, and the host projects it into the system
	 * message after this extension's transform has run. So the spelling is swapped on the options object
	 * itself, and the owner's own text is kept here to be put back: when `scrub` turns off, when the owner
	 * is superseded by a new run or session, and unchanged whenever the owner edited the field itself.
	 */
	forced: { owner: any; source: string; applied: string } | null;
};

function report(s: State, ctx: any, message: string, type = "error") {
	const key = `${type}:${message}`;
	if (s.reported.has(key)) return;
	try {
		const ui = ctx?.ui;
		if (!ui || ctx?.hasUI === false) return;
		ui.notify(`pi-leviathan: ${message}`, type);
		s.reported.add(key);
	} catch {
		// A missing or inactive UI must not break the session.
	}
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

function hasModel(ctx: any) {
	return Boolean(ctx?.model?.provider) && Boolean(ctx?.model?.id);
}

function buildDecision(s: State, ctx: any): Decision {
	const key = modelKey(ctx?.model);
	if (s.decision && s.decision.key === key) return s.decision;
	const loaded = loadConfig(configPath(), PACKAGE_DIR);
	if (loaded.error) report(s, ctx, loaded.error);
	const config = loaded.config;
	// The scope is the session's own metadata, not a slot value: it says what a child process may take
	// from this one, so it holds whether or not this model matches the answer's key. Reading it off the
	// resolved record would make a model the slots do not govern fall back to the file's scope, and a
	// child on that model would republish a different scope than the session chose.
	const scope = s.override?.settings.inherit ?? config.inherit;
	const tree = scope === "tree";
	const session = s.override && (tree || applies(s.override, key)) ? s.override : null;
	const settings = session?.settings ?? {};
	const record = resolve(config, ctx?.model, settings);
	const persona = record.persona;
	const personaSpec = typeof persona === "string" ? promptPath(config, persona) : null;
	const turnsSpec = typeof record.turns === "string" ? turnsPath(config, record.turns) : null;
	const scrubSpec = typeof record.scrub === "string" ? scrubPath(config, record.scrub) : null;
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
	const gateSpec = typeof record.gate === "string" ? gatePath(config, record.gate) : null;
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
		// The fields `scrub.yml` obfuscates are the codes of the gate table, and with the slot off that is
		// still the shipped table: a session that rewrites without declaring the tool hides the same words
		// the file used to list. The gate spec is read first, so the code list travels into the scrub spec
		// that carries the rules.
		const table = gate ?? loadGate(join(PACKAGE_DIR, DEFAULT_GATE)).spec ?? null;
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

function headText(content: any) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	if (content.length === 1 && content[0]?.type === "text") return content[0].text;
	if (!content.every((block) => block?.type === "text")) return undefined;
	return content.map((block) => block.text).join("\n");
}

function leadingSystem(messages: any[]) {
	for (let i = 0; i < messages.length; i++) if (messages[i]?.role === "system") return i;
	return -1;
}

function isStockPreamble(value: any) {
	return value === STOCK_PREAMBLE;
}

function withoutSection(message: any, name: string) {
	const kept = { ...message.sections };
	delete kept[name];
	if (Object.keys(kept).length === 0) {
		const rest = { ...message };
		delete rest.sections;
		return rest;
	}
	return { ...message, sections: kept };
}

function project(messages: any[], stripIdentity: boolean) {
	let next;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		const sections = message?.sections;
		if (message?.role !== "system" || !sections) continue;
		if (!stripIdentity || !isStockPreamble(sections[PREAMBLE])) continue;
		next ??= messages.slice();
		next[i] = withoutSection(message, PREAMBLE);
	}
	return next;
}

/**
 * The cotprompt text: how this session writes its reasoning, in the form `cot` resolved to.
 *
 * Deterministic English and nothing else: the same cot produces the same bytes, so the block is a fixed
 * point of every request that carries it and the prefix of a long conversation never moves. It states
 * the format, not the transport: whether the fence is a tag or a tool call is the cot slot's answer.
 */
function cotPromptText(cot: CotForm): string {
	if (cot.form === "toolcall") {
		return `Reasoning format: call the \`${cot.name}\` tool with the whole reasoning step as its \`thought\` string argument, then write the reply after the tool result. Do not restate that reasoning as text and do not write a reasoning tag.`;
	}
	return `Reasoning format: write each reasoning step as \`<${cot.name}>\` reasoning \`</${cot.name}>\` at the head of the reply, then the reply after the closing tag. Do not use any other reasoning tag.`;
}

/**
 * The cotprompt block placed once at the end of a system string, or `undefined` when it is already there.
 *
 * Presence is the same forward witness the persona write uses. The end of the string is where pi's own
 * preamble sentence already sits, which is the site this is used at. No section, tag or marker is added.
 */
function cotPromptPlace(existing: string, block: string, spec: any) {
	if (guidanceAligned(block, existing, spec)) return undefined;
	return existing ? `${existing}\n\n${block}` : block;
}

function cotToolDefinition(name: string): any {
	return {
		name,
		label: `Cot ${name}`,
		description: "Record a reasoning step. The result is an acknowledgement and nothing else.",
		parameters: {
			type: "object",
			properties: { thought: { type: "string", description: "The reasoning to record." } },
			required: ["thought"],
			additionalProperties: false,
		},
		defaultActive: false,
		annotations: { readOnlyHint: true, idempotentHint: true },
		async execute() {
			return { content: [{ type: "text", text: COT_ACK }], details: {} };
		},
	};
}

/** Register the cot tool once per name, refusing to overwrite any tool already in Pi's registry. */
function ensureCotTool(s: State, ctx: any, name: string) {
	if (s.cotTools.has(name)) return;
	let all;
	try {
		all = s.api.getAllTools?.();
	} catch {
		all = undefined;
	}
	if (
		Array.isArray(all) &&
		all.some((tool: any) => {
			const existingName = typeof tool === "string" ? tool : tool?.name;
			return typeof existingName === "string" && existingName.toLowerCase() === name.toLowerCase();
		})
	) {
		s.blocked.add(name);
		report(s, ctx, `${name} could not be registered: a tool with that name already exists`, "warning");
		return;
	}
	try {
		s.api.registerTool(cotToolDefinition(name));
		s.cotTools.add(name);
	} catch (error: any) {
		s.blocked.add(name);
		report(s, ctx, `${name} could not be registered: ${error?.message ?? "registerTool failed"}`, "warning");
	}
}

function syncTools(s: State, ctx: any, want: string[]) {
	const active = readActiveTools(s);
	if (active === undefined) return;
	const desired = want.filter((name) => !s.blocked.has(name));
	const managed = new Set([GATE_TOOL, ...s.cotTools]);
	const next = active.filter((name) => !managed.has(name) || desired.includes(name));
	for (const name of desired) if (!next.includes(name)) next.push(name);
	const unchanged = next.length === active.length && next.every((name, index) => name === active[index]);
	if (unchanged) return;
	let failure: string | null = null;
	try {
		s.api.setActiveTools(next);
	} catch (error: any) {
		// A refused write may still have landed part of the set, so what is active afterwards is what the
		// host reports, not what this call asked for.
		failure = error?.message ?? "setActiveTools failed";
	}
	const now = readActiveTools(s);
	// A readback that fails says nothing about the loadout, so no tool is locked out on its word.
	if (now === undefined) {
		if (failure) report(s, ctx, `${desired.join(", ")} could not be activated: ${failure}`, "warning");
		return;
	}
	const missing = desired.filter((name) => !now.includes(name));
	for (const name of missing) s.blocked.add(name);
	if (missing.length > 0) {
		report(
			s,
			ctx,
			failure
				? `${missing.join(", ")} could not be activated: ${failure}`
				: `${missing.join(", ")} cannot be activated in this session`,
			"warning",
		);
	}
	// A tool this call withdrew but the host still holds is a refusal too, and one the reader has to know
	// about: the next request would carry a declaration the record turned off. Only a name the write
	// asked to drop counts, so a tool the host added on its own is not reported as a failed withdrawal.
	const kept = active.filter((name) => !next.includes(name) && now.includes(name));
	if (kept.length > 0) {
		report(s, ctx, `${kept.join(", ")} could not be withdrawn: ${failure ?? "the host kept them"}`, "warning");
	}
}

function sameMessage(a: any, b: any) {
	return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Match the owned fabricated block at `at` against `messages`, returning `{ prefix }` where `prefix`
 * is any leading `<system_context>...</system_context>` hoist block carried on `messages[at]`, or
 * `null` when the transcript does not hold this rendering.
 *
 * Both the raw rendering and its forward scrub projection are compared byte for byte. When `hoist`
 * placed `<system_context>` ahead of `turns` (on `turns[0]`), `messages[at]` carries that block ahead
 * of `candidate[0]`'s own content; stripping only that exact block shape and verifying the entire
 * `candidate` sequence verbatim recognizes the held block without inserting in-band markers.
 */
function matchHeld(messages: any[], at: number, candidate: any[], spec: any) {
	if (candidate.length === 0 || at + candidate.length > messages.length) return null;
	const projected = spec ? scrubMessages(candidate, spec) ?? candidate : candidate;
	const forms = projected === candidate ? [candidate] : [candidate, projected];
	for (const form of forms) {
		if (form.every((item: any, k: number) => sameMessage(messages[at + k], item))) {
			return { prefix: null as any[] | null };
		}
	}
	const split = splitHoistPrefix(messages[at], spec ? { rewrite: (text: string) => scrubText(text, spec) } : undefined);
	if (!split) return null;
	const strippedFirst = { ...messages[at], content: split.rest };
	for (const form of forms) {
		if (
			sameMessage(strippedFirst, form[0]) &&
			form.slice(1).every((item: any, k: number) => sameMessage(messages[at + 1 + k], item))
		) {
			return { prefix: split.prefix };
		}
	}
	return null;
}

/**
 * Put the owner's own text back, when this file is still the one that wrote what is there.
 *
 * An owner that edited the field after this file rewrote it keeps its edit: the record is dropped and
 * the object is left alone.
 */
function releaseForced(s: State) {
	const held = s.forced;
	if (!held) return;
	s.forced = null;
	const owner = held.owner;
	if (owner && typeof owner === "object" && owner.forceSystemPrompt === held.applied) owner.forceSystemPrompt = held.source;
}

/**
 * Keep a forced system prompt rewritten in the owner's own object.
 *
 * The host projects `forceSystemPrompt` into the system message after every transform has run, so a
 * rewrite applied to the messages would be overwritten by the owner's raw text. The spelling is swapped
 * on the options object itself instead, and the owner's text is kept here so it can be put back: when
 * `scrub` turns off, when a later run or session supersedes this owner, and never when the owner has
 * edited the field since (that edit is the owner's own and is left exactly as it stands).
 *
 * One owner at a time: a run carries one options object, and a new run or session arrives with a new
 * one, so the previous owner is released before this record is replaced.
 */
function syncForced(s: State, spec: any, options: any) {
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
			// The rules may have changed since this record was made, so the spelling is recomputed from the
			// owner's own text rather than kept from an earlier request.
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

/**
 * The scrub spec of the request that actually left this session last, which is what a code the model
 * echoes back was rewritten with.
 *
 * It comes from the decision that built the request, because the gate call arrives afterwards, in the
 * same run: a file edited or deleted inside a tool loop describes the next run, not this one.
 */
function requestScrub(s: State) {
	return s.request?.scrub;
}

/** The gate spec of that same request: the table the call is ruled by. */
function requestGate(s: State) {
	return s.request?.gate ?? s.decision?.gate ?? null;
}

/**
 * Copy `messages` with the fabricated conversation spliced in ahead of the first non-system
 * message (immediately after leading `system` messages, ahead of any `compactionSummary` or user
 * prompt). Keeping the block ahead of `compactionSummary` preserves its prompt-cache prefix across
 * compaction and separates a trailing fabricated `assistant` turn from kept history that starts on
 * an `assistant` message.
 */
function readActiveTools(s: State): string[] | undefined {
	try {
		const got = s.api.getActiveTools?.();
		return Array.isArray(got) ? got : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The tool names a message list calls. A rendered block is measured after it is built, so the check
 * sees the shape the request would actually carry rather than the spec that produced it.
 */
function calledTools(messages: any[]): string[] {
	const names: string[] = [];
	for (const message of messages) {
		if (!Array.isArray(message?.content)) continue;
		for (const block of message.content) {
			if (block?.type === "toolCall" && typeof block.name === "string") names.push(block.name);
		}
	}
	return names;
}

/** Whether this session cannot declare `name`: it refused it, or the loadout the host reports lacks it. */
function unusableTool(s: State, name: string, activeTools: string[] | undefined) {
	// A name this session already refused is unusable whatever the loadout read says, including when the
	// read fails and the list is unknown.
	if (s.blocked.has(name)) return true;
	return activeTools !== undefined && !activeTools.includes(name);
}

/**
 * A call in the turn file that this session cannot declare, or null when every one is carriable.
 *
 * A block sits in history as a call the model supposedly made, so a provider that checks a historical
 * function name against the declared loadout rejects the request.
 */
function missingTurnTool(s: State, current: Decision, activeTools: string[] | undefined) {
	if (!current.turns) return null;
	for (const spec of current.turns) {
		if (spec.role !== "assistant" || !spec.call) continue;
		if (unusableTool(s, spec.call.name, activeTools)) return spec.call.name;
	}
	return null;
}

function injectTurns(
	s: State,
	ctx: any,
	current: Decision,
	effectiveCot: CotForm,
	activeTools: string[] | undefined,
	messages: any[],
	next: any[] | undefined,
	forced: boolean,
) {
	const specs = current.turns;
	if (!specs) return { injected: false, spliced: 0 };
	const file = basename(current.turnsPath ?? "");
	if (forced) {
		report(s, ctx, `${file} is not injected (another extension replaced the system prompt)`, "warning");
		return { injected: false, spliced: 0 };
	}
	const missing = missingTurnTool(s, current, activeTools);
	if (missing !== null) {
		report(s, ctx, `${file} is not injected (${missing} is not active in this session)`, "warning");
		return { injected: false, spliced: 0 };
	}
	const base = next ?? messages;
	const insertAt = base.findIndex((message) => message?.role !== "system");
	if (insertAt < 0) {
		report(s, ctx, `${file} is not injected (the transcript carries no non-system message)`, "warning");
		return { injected: false, spliced: 0 };
	}
	const block = toMessages(specs, {
		provider: ctx?.model?.provider,
		api: ctx?.model?.api,
		model: ctx?.model?.id,
		cot: effectiveCot,
	});
	const out = base === messages ? messages.slice() : base;
	const at = out.findIndex((message) => message?.role !== "system");
	out.splice(at, 0, ...block);
	return { messages: out, injected: true, spliced: block.length, at };
}

function slotValue(current: Decision, slot: string) {
	if (slot === "turns") return current.turnsSpec;
	if (slot === "scrub") return current.scrubSpec;
	if (slot === "gate") return current.gateSpec;
	return current[slot as keyof Decision];
}

function footerState(current: Decision, delivery: State["delivery"]) {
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
				((current.persona !== false && !delivery.delivered) ||
					(current.cotprompt && !delivery.prompted) ||
					(current.turnsSpec !== false && !delivery.injected)),
		);
	if (on.length === 0) return lost ? "Leviathan !" : "Leviathan";
	return `Leviathan ${on.map((slot) => GLYPHS[slot]).join("")}${lost ? "!" : ""}`;
}

function updateStatus(s: State, ctx: any, current: Decision) {
	try {
		ctx?.ui?.setStatus?.("leviathan", footerState(current, s.delivery));
	} catch {
		// Status is decoration; a session without a terminal must not fail a run.
	}
}

function noteDelivery(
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
		before.delivered === s.delivery.delivered &&
		before.prompted === s.delivery.prompted &&
		before.injected === s.delivery.injected &&
		before.scrubbed === s.delivery.scrubbed
	)
		return;
	updateStatus(s, ctx, current);
}

function forgetDelivery(s: State) {
	s.delivery = null;
}

function setAnswer(s: State, next: Answer | null) {
	s.override = next;
	writeProcessAnswer(next);
}

function publishKey(inherit: string, key: string) {
	return inherit === "tree" ? "*" : key;
}

function syncChannel(s: State, ctx: any, inherit: string) {
	if (inherit !== "tree" && s.override?.key === "*") {
		if (!hasModel(ctx)) {
			publish(process.env, null, process.pid);
			return;
		}
		s.override = { ...s.override, key: modelKey(ctx.model) };
		writeProcessAnswer(s.override);
	}
	// Send file-derived scope without adding it to this process's explicit settings.
	publish(
		process.env,
		inherit === "none" || !s.override
			? null
			: { ...s.override, key: publishKey(inherit, s.override.key), scope: inherit },
		process.pid,
	);
}

function turnsWriteCot(specs: TurnSpec[] | null) {
	return (specs ?? []).some((spec) => spec.role === "assistant" && spec.cot);
}

function wantedTools(current: Decision): string[] {
	const want: string[] = [];
	if (current.gate) want.push(GATE_TOOL);
	// One shared cot tool, demanded by every writer that needs it. A consumer that is off withdraws its own
	// demand and leaves the others alone, so the tool is registered exactly while something calls it.
	if (
		current.cotForm.form === "toolcall" &&
		(current.forge || current.transcribe !== false || turnsWriteCot(current.turns) || current.cotprompt)
	) {
		want.push(current.cotForm.name);
	}
	return want;
}

function syncRecord(s: State, ctx: any, current: Decision) {
	const want = wantedTools(current);
	declareGate(s, ctx, current.gate);
	if (want.includes(current.cotForm.name)) ensureCotTool(s, ctx, current.cotForm.name);
	syncTools(s, ctx, want);
}

function reapply(s: State, ctx: any): Decision {
	s.decision = null;
	const current = buildDecision(s, ctx);
	syncChannel(s, ctx, current.inherit);
	syncRecord(s, ctx, current);
	updateStatus(s, ctx, current);
	return current;
}

function configure(s: State, ctx: any, name: string, value: string): { ok: boolean; message: string } {
	if (!hasModel(ctx)) return { ok: false, message: "no model selected" };
	const assignment = settingFromCommand(name, value);
	if (assignment.error) return { ok: false, message: assignment.error };
	if (assignment.key === "gate" && assignment.value !== false) s.blocked.delete(GATE_TOOL);
	const key = modelKey(ctx.model);
	const settings: Settings = { ...(s.override?.settings ?? {}) };
	if (assignment.value === undefined) delete (settings as any)[assignment.key];
	else (settings as any)[assignment.key] = assignment.value;
	const { config } = loadConfig(configPath(), PACKAGE_DIR);
	const inheritAfter = settings.inherit ?? config.inherit;
	const answerKey =
		inheritAfter === "tree" ? "*" : s.override && s.override.key !== "*" && applies(s.override, key) ? s.override.key : key;
	setAnswer(s, Object.keys(settings).length > 0 ? { key: answerKey, settings } : null);
	if (assignment.key === "cot") {
		s.decision = null;
		s.blocked.delete(buildDecision(s, ctx).cotForm.name);
	}
	forgetDelivery(s);
	reapply(s, ctx);
	if (assignment.value === undefined) return { ok: true, message: `${assignment.key} default (config)` };
	if (assignment.value === false) return { ok: true, message: `${assignment.key} off` };
	if (
		assignment.value === true ||
		(assignment.key === "persona" && assignment.value === DEFAULT_PROMPT) ||
		(assignment.key === "turns" && assignment.value === DEFAULT_TURNS) ||
		(assignment.key === "scrub" && assignment.value === DEFAULT_SCRUB)
	) {
		return { ok: true, message: `${assignment.key} on` };
	}
	return { ok: true, message: `${assignment.key} ${assignment.value}` };
}

/** Resolve existing targets natively; reject dangling links to preserve the link. */
function configTarget(path: string): { target: string } | { error: string } {
	try {
		return { target: realpathSync(path) };
	} catch (error: any) {
		if (error?.code !== "ENOENT") return { error: error?.message ?? "unreadable" };
	}
	try {
		if (lstatSync(path).isSymbolicLink()) return { error: "the file is a symlink whose target does not exist" };
	} catch (error: any) {
		if (error?.code !== "ENOENT") return { error: error?.message ?? "unreadable" };
	}
	return { target: path };
}

function remember(s: State, ctx: any): { ok: boolean; message: string } {
	const provider = String(ctx?.model?.provider ?? "");
	const id = String(ctx?.model?.id ?? "");
	if (!hasModel(ctx)) return { ok: false, message: "nothing written: no model selected" };
	const path = configPath();
	let text = "{}";
	try {
		text = readFileSync(path, "utf8");
	} catch (error: any) {
		if (error?.code !== "ENOENT") return { ok: false, message: `${path}: ${error?.message ?? "unreadable"}` };
	}
	const parsed = parseConfig(text, dirname(path));
	if (parsed.error) return { ok: false, message: `${path}: ${parsed.error}` };
	const data = JSON.parse(text);
	// The scope is the session's own setting, on the same terms as everywhere else: it decides what a
	// child may take from this process whether or not this model's slots are the answer's. The slots
	// stay model-gated, so a model the answer does not govern contributes none of them.
	const scope = s.override?.settings.inherit ?? parsed.config.inherit;
	const tree = scope === "tree";
	const governed = Boolean(s.override) && (tree || applies(s.override!, modelKey(ctx.model)));
	const s0: Settings = governed ? s.override!.settings : {};
	const applied = resolve(parsed.config, ctx?.model, s0);
	const matched = applied.ruleIndex >= 0 ? parsed.config.rules[applied.ruleIndex] : null;
	const spelled = applied.ruleIndex >= 0 ? (data.rules ?? [])[applied.ruleIndex] ?? {} : {};
	const fallback = parsed.config.default ?? {};
	const spelledFallback = data.default ?? {};
	const spelling = (slot: string) => {
		if (s0[slot as keyof Settings] !== undefined) {
			const sessionVal = s0[slot as keyof Settings];
			if (slot === "persona" && sessionVal === DEFAULT_PROMPT) return true;
			if (slot === "turns" && sessionVal === DEFAULT_TURNS) return true;
			if (slot === "scrub" && sessionVal === DEFAULT_SCRUB) return true;
			return sessionVal;
		}
		if (matched && matched[slot] !== undefined && spelled[slot] !== undefined) return spelled[slot];
		if (fallback[slot] !== undefined && spelledFallback[slot] !== undefined) return spelledFallback[slot];
		return applied[slot as keyof typeof applied];
	};
	const record: Record<string, any> = { provider, model: id };
	const was: string[] = [];
	for (const slot of SLOTS) {
		record[slot] = spelling(slot);
		const source = applied.sources[slot] ?? "builtin";
		const before = source === "session" ? "session" : source === "rule" ? `rule ${applied.ruleIndex + 1}` : source;
		was.push(`  ${slot.padEnd(8)} ${JSON.stringify(record[slot])} (was ${before})`);
	}
	const rules = Array.isArray(data.rules) ? data.rules.slice() : [];
	const at = rules.findIndex(
		(rule: any) =>
			typeof rule?.provider === "string" &&
			typeof rule?.model === "string" &&
			rule.provider.toLowerCase() === provider.toLowerCase() &&
			rule.model.toLowerCase() === id.toLowerCase(),
	);
	if (at >= 0) rules.splice(at, 1);
	rules.unshift(record);
	const out = { default: data.default ?? {}, inherit: scope, rules };
	const before_ = `${JSON.stringify(out, null, "\t")}\n`;
	const previous = at === 0 ? text.endsWith(before_) : false;
	if (!previous) {
		// Keep relative resources based on the config alias when writing through a symlink.
		const resolved = configTarget(path);
		if ("error" in resolved) return { ok: false, message: `${path}: ${resolved.error}` };
		const target = resolved.target;
		let mode: number | null = null;
		try {
			mode = statSync(target).mode & 0o777;
		} catch {
			// New configs use the process umask.
		}
		const tmp = `${target}.${process.pid}.tmp`;
		try {
			mkdirSync(dirname(target), { recursive: true });
			// Recreate staging files as 0600 because open mode does not tighten existing files. `wx` refuses a
			// file that appeared in the meantime, so a planted symlink cannot redirect the write.
			rmSync(tmp, { force: true });
			writeFileSync(tmp, before_, { mode: 0o600, flag: "wx" });
			chmodSync(tmp, mode === null ? 0o666 & ~process.umask() : mode);
			renameSync(tmp, target);
		} catch (error: any) {
			try {
				rmSync(tmp, { force: true });
			} catch {
				// Ignore temp cleanup failure.
			}
			return { ok: false, message: `${path}: ${error?.message ?? "write failed"}` };
		}
	}
	if (governed) {
		setAnswer(s, null);
	} else if (s.override && s.override.settings.inherit !== undefined) {
		// The scope is in the file now, so the session stops repeating it. Any slot the session set for
		// another model stays where it is.
		const { inherit: _memorized, ...kept } = s.override.settings;
		setAnswer(s, Object.keys(kept).length > 0 ? { key: s.override.key, settings: kept as Settings } : null);
	}
	forgetDelivery(s);
	reapply(s, ctx);
	const position = previous ? "unchanged" : at < 0 ? "written as rule 1" : at === 0 ? "updated rule 1" : `moved to rule 1 (was rule ${at + 1})`;
	return { ok: true, message: `remembered ${provider}/${id}\n${was.join("\n")}\n  ${position}\n  ${path}` };
}

function clearOverride(s: State, ctx: any): Decision {
	s.blocked.clear();
	setAnswer(s, null);
	forgetDelivery(s);
	publish(process.env, null, process.pid);
	return reapply(s, ctx);
}

/** Exact case-insensitive glob subsumption: `earlier` matches every string `later` can match. */
function covers(earlier: any, later: any) {
	for (const field of ["provider", "model"]) {
		const a = earlier[field];
		if (a === undefined) continue;
		const b = later[field] ?? "*";
		// `later`'s own `*` is the witness: `earlier` treats stars as wildcards, never as literals to match,
		// so it cannot collide with what `earlier` spells.
		if (!globMatch(a, String(b))) return false;
	}
	return true;
}

function panel(s: State, ctx: any) {
	s.decision = null;
	const current = buildDecision(s, ctx);
	updateStatus(s, ctx, current);
	const inherited = decode(process.env[ENV_NAME], { ppid: process.ppid, pid: process.pid });
	const settings = s.override?.settings ?? {};
	const governed = Boolean(s.override) && (s.override.key === "*" || applies(s.override, current.key));
	const rows: string[][] = [["model", hasModel(ctx) ? modelLabel(current.key) : "(none)"]];
	const describe = (slot: string) => {
		const value = slotValue(current, slot);
		if (value === true) return "on";
		if (value === false) return "off";
		return String(value);
	};
	for (const slot of SLOTS) {
		const source = current.sources[slot] ?? "builtin";
		rows.push([
			slot,
			`${describe(slot)}${governed && settings[slot as keyof Settings] !== undefined ? " (session)" : ""}`,
			source === "rule" ? `rule ${current.ruleIndex + 1}` : source,
		]);
	}
	if (s.override && !governed) rows.push(["session", `${modelLabel(s.override.key)} (not applied)`, ""]);
	if (current.persona !== false && !current.text) rows.push(["persona", "the file does not read", ""]);
	rows.push(["inherit", current.inherit], ["config", current.configPath ?? "none"]);
	if (inherited) rows.push(["env", `${modelLabel(inherited.key)} ${applies(inherited, current.key) ? "applied" : "ignored"}`]);
	if (current.error) rows.push(["error", current.error]);
	if (current.turnsError) rows.push(["turns error", current.turnsError]);
	if (current.scrubError) rows.push(["scrub error", current.scrubError]);
	if (current.gateError) rows.push(["gate error", current.gateError]);
	const width = Math.max(...rows.map(([name]) => name.length)) + 2;
	const head = rows.map(([name, value, note]) => `${name.padEnd(width)}${value}${note ? `  ${note}` : ""}`).join("\n");
	const { config } = loadConfig(configPath(), PACKAGE_DIR);
	const lines = config.rules.map((rule, index) => {
		const who = `${rule.provider ?? "*"}/${rule.model ?? "*"}`;
		const on = SWITCHES.filter((slot) => rule[slot] !== undefined && rule[slot] !== false);
		const shadow = config.rules.findIndex((earlier, earlierIndex) => earlierIndex < index && covers(earlier, rule));
		const detail = on.length ? on.join(" ") : "nothing";
		return `  ${String(index + 1).padStart(2)}  ${who.padEnd(34)}${detail}${shadow >= 0 ? `   (shadowed by ${shadow + 1})` : ""}`;
	});
	return lines.length ? `${head}\n\nrules\n${lines.join("\n")}` : `${head}\n\nrules\n  none`;
}

/**
 * The last step of every request: the rewrite, then the delivery record.
 *
 * Split out because three paths reach it (a held block, a spliced block, and a request with neither)
 * and each one has to record the same facts. The rewrite is not reported as a loss when it matches
 * nothing: this slot either changes bytes or has nothing to say about this request, and the second is
 * not a failure.
 */
function finishScrub(
	s: State,
	ctx: any,
	current: Decision,
	base: any[],
	original: any[],
	delivered: boolean,
	prompted: boolean,
	injected: boolean,
	alignedWithInput?: (candidate: any[] | undefined) => boolean,
) {
	let out: any[] | undefined = base;
	let scrubbed = false;
	if (current.scrub) {
		const rewritten = scrubMessages(base, current.scrub);
		if (rewritten) {
			out = rewritten;
			scrubbed = true;
		}
	}
	if (current.persona !== false || current.cotprompt || current.turnsSpec !== false || current.scrubSpec !== false) {
		noteDelivery(s, ctx, current, delivered, prompted, injected, scrubbed);
	} else {
		forgetDelivery(s);
	}
	if (out === original) return undefined;
	if (alignedWithInput && alignedWithInput(out)) return undefined;
	return { messages: out };
}

/**
 * The tool definition a spec produces, plus the two handlers that read the live request state.
 *
 * `prepareArguments` normalizes before the schema sees the call, so the ruling and the record both read
 * the codes the model meant; `execute` rules with the spec the request was built with, and a broken call
 * fails instead of returning a receipt.
 */
function gateTool(s: State, spec: ReturnType<typeof loadGate>["spec"]) {
	return {
		...gateDeclaration(spec),
		prepareArguments: (args: any) => {
			const input = args && typeof args === "object" ? args : {};
			// An unknown key is passed through unchanged, so the schema's `additionalProperties: false` refuses
			// it instead of this function quietly dropping it.
			return { ...input, fields: normalizeFields(input.fields, requestScrub(s)) };
		},		async execute(toolCallId: string, params: any) {
			// A host that calls `execute` without `prepareArguments` still gets the codes the call names.
			const fields = normalizeFields(params?.fields, requestScrub(s));
			const ruling = authorizeGate(requestGate(s), { ...params, fields }, { id: toolCallId, at: new Date().toISOString() });
			if (ruling.error) throw new Error(ruling.error);
			return {
				content: [{ type: "text", text: ruling.text }],
				details: { decision: ruling.decision, fields: ruling.fields },
			};
		},
	};
}

/**
 * Declare the gate for one spec, once per declaration.
 *
 * The table and the ruling text are per-session (the `gate` slot names the file), while the tool
 * definition is per-process, so a session that resolves a different declaration redeclares it under the
 * same name. The digest is what keeps a re-read of an unchanged file from redeclaring on every request.
 * Two sessions naming two files therefore alternate the declaration as each builds a request: it is the
 * table of the session whose request is being built, which is the one the model reads with it.
 */
function declareGate(s: State, ctx: any, spec: ReturnType<typeof loadGate>["spec"] | null) {
	if (!spec || s.gateDigest === spec.digest) return;
	try {
		s.api.registerTool(gateTool(s, spec) as any);
		s.gateDigest = spec.digest;
	} catch (error: any) {
		s.blocked.add(GATE_TOOL);
		report(s, ctx, `${GATE_TOOL} could not be registered: ${error?.message ?? "registerTool failed"}`, "warning");
	}
}

export default function leviathan(pi: ExtensionAPI) {
	const s: State = {
		api: pi,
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

	// The shipped file, so the tool exists dormant from load and a session whose `gate` slot is off simply
	// never activates it. A session that names another file redeclares it from its own decision.
	declareGate(s, null, loadGate(join(PACKAGE_DIR, DEFAULT_GATE)).spec ?? null);

	registerCommands(pi, {
		reset: (ctx) => clearOverride(s, ctx),
		remember: (ctx) => remember(s, ctx),
		configure: (ctx, name, value) => configure(s, ctx, name, value),
		panel: (ctx) => panel(s, ctx),
	});

	pi.on("session_start", (_event, ctx) => {
		s.blocked.clear();
		// A new session starts a new owner: the previous one takes its own text back first, and an owner
		// that edited the field in the meantime keeps that edit.
		releaseForced(s);
		s.options = null;
		s.request = null;
		s.reported.clear();
		forgetDelivery(s);
		const { config } = loadConfig(configPath(), PACKAGE_DIR);
		const inherited = decode(process.env[ENV_NAME], { ppid: process.ppid, pid: process.pid });
		// Inherit the parent's resolved scope; self mirrors must leave file defaults reloadable.
		const parentScope = inherited && !inherited.self ? inherited.scope : undefined;
		const chosen = inherited?.settings.inherit ?? parentScope;
		const scope = chosen ?? config.inherit;
		if (inherited && (scope !== "none" || inherited.self)) {
			s.override = {
				key: inherited.key,
				settings: parentScope === undefined ? inherited.settings : { ...inherited.settings, inherit: parentScope },
			};
		} else if (scope === "none" && inherited && !inherited.self) {
			s.override = null;
		} else {
			s.override = readProcessAnswer();
		}
		writeProcessAnswer(s.override);
		reapply(s, ctx);
	});

	pi.on("tool_call", (event: any) => {
		if (event?.toolName !== GATE_TOOL || !event.parentToolCallId) return;
		return { block: true, reason: `${GATE_TOOL} must be called directly, not from inside another tool.` };
	});

	pi.on("before_agent_start", (event, ctx) => {
		const options = event.systemPromptOptions;
		s.decision = null;
		const current = buildDecision(s, ctx);
		s.options = options;
		// A new run carries its own options object, so the owner it replaces gives its own text back.
		if (s.forced && s.forced.owner !== options) releaseForced(s);
		syncChannel(s, ctx, current.inherit);
		syncRecord(s, ctx, current);
		updateStatus(s, ctx, current);
	});

	pi.on("model_select", (_event, ctx) => {
		s.blocked.clear();
		s.decision = null;
		forgetDelivery(s);
		const current = buildDecision(s, ctx);
		syncChannel(s, ctx, current.inherit);
		syncRecord(s, ctx, current);
		updateStatus(s, ctx, current);
	});

	pi.on("context_with_system", (event, ctx) => {
		const messages = event.messages;
		if (!Array.isArray(messages) || messages.length === 0) return;
		const current = buildDecision(s, ctx);
		// The host projects the forced prompt after this transform, so the rewrite lands on the owner's
		// object and the projected text is the rewritten one.
		syncForced(s, current.scrub, s.options);
		const forced = s.options?.forceSystemPrompt !== undefined;
		// The gate answers a call made about this request, so the table it reads is the one this request
		// was transformed with, held until the next request replaces it.
		s.request = { scrub: current.scrub, gate: current.gate };
		if (current.text && forced) {
			report(s, ctx, `${basename(current.persona as string)} is not delivered (another extension replaced the system prompt)`, "warning");
		}

		const activeTools = readActiveTools(s);
		// Fall back to text fences when the cot tool is blocked or absent from the active tool loadout.
		const effectiveCot: CotForm =
			current.cotForm.form === "toolcall" &&
			(s.blocked.has(current.cotForm.name) || (activeTools !== undefined && !activeTools.includes(current.cotForm.name)))
				? { form: "text", name: current.cotForm.name }
				: current.cotForm;

		// Hold out an already-spliced fabricated block before running transcript writers so a second
		// pass neither re-stamps `turn0` nor shifts `[turn N]` indices on real messages after it.
		let work = messages;
		let heldBlock: any[] | null = null;
		let heldHoistPrefix: any[] | null = null;
		// Where the fabricated turns this request carries start, and how many there are: `"after"` skips
		// them so `<system_context>` leads the first real turn, while `"before"` (default) skips 0 so it
		// leads `turns[0]`.
		let fabricatedAt = 0;
		let fabricatedSkip = 0;
		// Whether the transcript already holds the block in the exact form this request would send.
		let heldShape = true;
		if (current.turns) {
			const firstNonSystem = messages.findIndex((m) => m?.role !== "system");
			if (firstNonSystem >= 0) {
				const render = (cot: CotForm) =>
					toMessages(current.turns as TurnSpec[], {
						provider: ctx?.model?.provider,
						api: ctx?.model?.api,
						model: ctx?.model?.id,
						cot,
					});
				const live = render(effectiveCot);
				// One block has two renderings: the nominal cot call and the text fence the same spec and tag
				// name produce when that tool cannot be declared. A host that withdrew or restored the tool
				// between two requests leaves the other rendering in the transcript, so both are recognised and
				// the block is re-sent once in the form this request can carry.
				const forms: any[][] = [live];
				if (current.cotForm.form === "toolcall") {
					const alternate = render(effectiveCot.form === "text" ? current.cotForm : { form: "text", name: current.cotForm.name });
					if (alternate.length !== live.length || !alternate.every((item, k) => sameMessage(item, live[k]))) forms.push(alternate);
				}
				// The transcript holds the block as it was last sent: the current rendering, or the same
				// rendering with this request's rewrite applied (with or without a hoisted prefix on turn 0).
				let match: any[] | null = null;
				for (const candidate of forms) {
					const found = matchHeld(messages, firstNonSystem, candidate, current.scrub);
					if (found) {
						match = candidate;
						heldHoistPrefix = found.prefix;
						break;
					}
				}
				if (match) {
					// The block is removed from `work` and re-inserted from this request's rendering: a transcript
					// holding the other rendering keeps one copy. `kept` is true only when the transcript holds this
					// rendering element for element, which is what decides whether anything has to be sent.
					const firstCompare = heldHoistPrefix
						? { ...messages[firstNonSystem], content: messages[firstNonSystem].content.slice(heldHoistPrefix.length) }
						: messages[firstNonSystem];
					const kept =
						live.length === match.length &&
						sameMessage(firstCompare, live[0]) &&
						live.slice(1).every((item: any, k: number) => sameMessage(messages[firstNonSystem + 1 + k], item));
					heldShape = kept;
					report(
						s,
						ctx,
						kept
							? `${basename(current.turnsPath ?? "")} is already in the transcript (the fabricated block is not added twice)`
							: `${basename(current.turnsPath ?? "")} is already in the transcript (the block is re-sent in its current spelling)`,
						"warning",
					);
					heldBlock = live;
					fabricatedAt = firstNonSystem;
					fabricatedSkip = live.length;
					work = [...messages.slice(0, firstNonSystem), ...messages.slice(firstNonSystem + match.length)];
				}
			}
		}

		// The block this request would carry is held to the same preflight as a fresh one, measured on the
		// rendering that would be sent: a call the session cannot declare is withheld, and the request
		// goes on without the owned block. `work` already excludes it, so nothing puts it back. A forced
		// system prompt replaces the head of the request but not this test: an owned block already in the
		// transcript is withheld exactly as a fresh one would be, whether or not its tool is active.
		let withheld = false;
		if (heldBlock) {
			// A forced system prompt means this request carries no owned block at all, exactly as a fresh one
			// would not be injected. The test runs on the held block too, so the fixture the transcript already
			// holds leaves it rather than surviving into a request it does not belong in.
			const missingHeld = forced ? null : calledTools(heldBlock).find((name) => unusableTool(s, name, activeTools)) ?? null;
			if (forced || missingHeld !== null) {
				report(
					s,
					ctx,
					forced
						? `${basename(current.turnsPath ?? "")} is not injected (another extension replaced the system prompt)`
						: `${basename(current.turnsPath ?? "")} is withheld (${missingHeld} is not active in this session)`,
					"warning",
				);
				heldBlock = null;
				withheld = true;
			}
		}

		const routed = ctx?.model?.api === VIRTUAL_MODEL_API;
		const liveModel =
			hasModel(ctx) && !routed
				? { provider: ctx.model.provider, api: ctx.model.api, id: ctx.model.id }
				: null;
		const transcribeMode: "merge" | "strict" | null =
			current.transcribe === "strict"
				? "strict"
				: current.transcribe === true || (routed && current.forge)
					? "merge"
					: null;
		// `beat` owns the marker, so its own stamp is taken off before the writers run and put back once
		// afterwards. With the slot off nothing is cleared, and a literal `[turn 42]` is the message's own
		// text all the way through.
		const spoken = current.beat ? beatClear(work) : work;
		const rewritten = transcribeMode
			? transcribeHistory(spoken, effectiveCot, current.cotNames, {
					mode: transcribeMode,
					live: liveModel,
					forge: current.forge,
				})
			: current.forge && liveModel
				? forgeHistory(spoken, liveModel, effectiveCot, current.cotNames)
				: spoken;
		// A request that delivers a persona, the cotprompt text, a fabricated block or hoisted sections needs
		// the leading system message at index 0 before `beat` numbers the history, or the markers count turns
		// the later move shifts.
		const block = current.cotprompt ? cotPromptText(effectiveCot) : "";
		const promptCanLead = !forced && (Boolean(current.text) || block !== "");
		const turnsCanLead = !forced && Boolean(current.turns) && missingTurnTool(s, current, activeTools) === null;
		const hoistCanLead = !forced && current.hoist !== false;
		let laid = rewritten;
		if (promptCanLead || turnsCanLead || hoistCanLead) {
			const head = leadingSystem(laid);
			const usable =
				(promptCanLead && head >= 0 && headText(laid[head].content) !== undefined) ||
				turnsCanLead ||
				(hoistCanLead && canHoist(laid, head));
			// A held block was cut out of `work`, so the copy keeps the layout this request decided on.
			if (usable && (head > 0 || (heldBlock && leadingSystem(messages) > 0))) {
				laid = laid.slice();
				if (head > 0) {
					const [moved] = laid.splice(head, 1);
					laid.unshift(moved);
				}
			}
		}
		const marked = current.beat ? beatHistory(laid) : laid;
		let next = project(marked, Boolean(current.text) && !forced);
		if (next === undefined && (marked !== work || withheld)) next = marked;
		let at = leadingSystem(marked);
		let delivered = false;
		let prompted = false;
		if ((current.text || block) && !forced) {
			const target = at < 0 ? undefined : next === undefined ? marked[at] : next[at];
			const existing = target ? headText(target.content) : undefined;
			const label = current.text ? basename(current.persona as string) : "cotprompt";
			if (existing === undefined) {
				next = marked === work ? undefined : marked;
				report(
					s,
					ctx,
					at < 0
						? `${label} is not delivered (the transcript carries no system message)`
						: `${label} is not delivered (the leading system message takes no text blocks)`,
					"warning",
				);
			} else {
				let content = existing;
				let sections = target.sections;
				if (current.text) {
					// The persona and the cotprompt text are one prefix, and that whole prefix is what identity is
					// decided on: whatever the transcript holds after it is left byte for byte. A second pass sees the
					// prefix already there and writes nothing, while with `scrub` on the prefix is forward-verified
					// against the head that is actually there.
					const prefix = block ? `${current.text}\n\n${block}` : current.text;
					if (personaAligned(prefix, existing, current.scrub)) {
						content = existing;
					} else {
						// A rule may have rewritten a span that begins with the persona and runs on into the join, so the
						// boundary is not a byte position in the head. The known-persona witness answers with the text the
						// head was written from, the block is composed after the persona in it, and the request carries the
						// rewrite of that: one order, and every authored marker in the tail stays where it is.
						const seen = personaWitness(current.text, existing, current.scrub);
						if (seen !== undefined) {
							const at = current.text.length;
							content = block
								? scrubText(`${seen.slice(0, at)}\n\n${block}${seen.slice(at)}`, current.scrub)
								: existing;
						} else {
							content = existing ? `${prefix}\n\n${existing}` : prefix;
						}
					}
					prompted = block !== "";
					delivered = true;
				} else if (block) {
					// No persona: the block keeps pi's own sentence first, so it goes on the preamble's own value.
					// The host renders `content` and then every section, which is what makes that the second place
					// in the request rather than a section of its own.
					if (sections && typeof sections[PREAMBLE] === "string") {
						const written = cotPromptPlace(sections[PREAMBLE], block, current.scrub);
						if (written !== undefined) sections = { ...sections, [PREAMBLE]: written };
					} else {
						const written = cotPromptPlace(content, block, current.scrub);
						if (written !== undefined) content = written;
					}
					prompted = true;
				}
				const resections = sections !== target.sections;
				if (content !== existing || resections) {
					next ??= marked.slice();
					next[at] = { ...target, content, ...(resections ? { sections } : {}) };
				}
			}
		}

		const alignedWithInput = (candidate: any[] | undefined) =>
			candidate === undefined ||
			(candidate.length === messages.length && candidate.every((m, i) => m === messages[i] || sameMessage(m, messages[i])));

		// The layout is the last thing every return path passes through: the head keeps the kept section,
		// the tool set stays where the transcript declared it, and the block leads either `turns[0]`
		// (`true`/`"before"`) or the first real turn (`"after"`, or when `turns` is off).
		// A request another extension replaced keeps its head, because the replacement is the whole prompt.
		const scrubSpec = current.scrub;
		const hoistRewrite = scrubSpec
			? (text: string, hostRole: string) =>
					// The block keeps the provenance the section had in the head: a `system`-scoped file never
					// reaches a user message, and a `custom` host is not a message `scrubMessages` rewrites.
					hostRole === "custom" || scrubSpec.scope === "system" ? scrubText(text, scrubSpec) : text
			: undefined;
		const layout = (list: any[]) =>
			current.hoist !== false && !forced
				? hoistSections(list, { at: fabricatedAt, skip: current.hoist === "after" ? fabricatedSkip : 0, rewrite: hoistRewrite }) ?? list
				: list;

		let injected = false;
		// A withheld block is already out of `work` and stays out.
		if (!withheld) {
			if (heldBlock) {
				if (next === undefined && heldShape) {
					// The transcript already holds the block, so this request delivers it: the scrub finishing
					// path is told what is there, not what had to be written. The layout still applies: a
					// steady-state request carries the fabricated block in the transcript itself.
					const laid = layout(messages);
					if (current.scrub) return finishScrub(s, ctx, current, laid, messages, delivered, prompted, true);
					if (current.persona !== false || current.cotprompt || current.turnsSpec !== false || current.hoist !== false) {
						noteDelivery(s, ctx, current, delivered && !forced, prompted && !forced, true, false);
					} else {
						forgetDelivery(s);
					}
					return laid === messages ? undefined : { messages: laid };
				}
				// Another rendering is what this request sends, so the block is re-inserted even when nothing
				// else changed: `marked` is the history without the rendering that was there. When `hoist`
				// already moved the head's sections onto `turns[0]`, preserve that prefix unless the head
				// carries fresh hoistable sections that `layout` will project anew.
				const out = (next ?? marked).slice();
				const reinsertAt = out.findIndex((m) => m?.role !== "system");
				const insertPos = reinsertAt < 0 ? out.length : reinsertAt;
				out.splice(insertPos, 0, ...heldBlock);
				if (heldHoistPrefix && (!current.hoist || forced || !canHoist(out, 0))) {
					out[insertPos] = { ...heldBlock[0], content: [...heldHoistPrefix, ...heldBlock[0].content] };
				}
				next = out;
				injected = true;
				fabricatedAt = insertPos;
				fabricatedSkip = heldBlock.length;
			} else {
				const spliced = injectTurns(s, ctx, current, effectiveCot, activeTools, next ?? marked, next, forced);
				if (spliced.messages) next = spliced.messages;
				injected = spliced.injected;
				fabricatedAt = spliced.at ?? 0;
				fabricatedSkip = spliced.spliced;
			}
		}

		// The rewrite is last, after every slot that writes text has written it: the persona text, the
		// fabricated block and the section that survived the strip all sit in their final places now. A
		// withheld block is gone from `marked` too, so a persona that cannot be delivered still leaves the
		// request without it rather than falling back to the history that carried it.
		const base = next ?? (withheld ? marked : messages);
		// The layout is last: every slot that writes text has written it, the fabricated block is
		// spliced, and what remains is where the sections sit. A request another extension replaced
		// keeps its head, because the replacement is the whole prompt.
		const hoistedLayout = layout(base);
		return finishScrub(s, ctx, current, hoistedLayout, messages, delivered && !forced, prompted && !forced, injected, alignedWithInput);
	});
}

