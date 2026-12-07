import { basename, join } from "node:path";
import { modelKey } from "./channel.js";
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
	prunePath,
	resolve,
	RULES_DIR,
	scrubPath,
	sectionsPath,
	turnsPath,
} from "./config.js";
import { loadGate } from "./gate.js";
import { loadPrune } from "./prune.js";
import { loadScrub, scrubText } from "./scrub.js";
import { loadSections } from "./sections.js";
import { report, resolveSessionOverride, type Decision, type State, type TurnSpec } from "./state.ts";
import { loadTurns } from "./turns.js";
import { cachedFile } from "./yaml-cache.js";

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
	const { scope, settings } = resolveSessionOverride(s.override, config.inherit, key);
	const record = resolve(config, ctx?.model, settings);

	const personaSpec = typeof record.persona === "string" ? promptPath(config, record.persona) : null;
	const turnsSpec = typeof record.turns === "string" ? turnsPath(config, record.turns) : null;
	const scrubSpec = typeof record.scrub === "string" ? scrubPath(config, record.scrub) : null;
	const gateSpec = typeof record.gate === "string" ? gatePath(config, record.gate) : null;
	const pruneSpec = typeof record.prune === "string" ? prunePath(config, record.prune) : null;
	const sectionsSpec = typeof record.sections === "string" ? sectionsPath(config, record.sections) : null;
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

	let prune: ReturnType<typeof loadPrune>["spec"] | null = null;
	let pruneError: string | null = null;
	if (pruneSpec) {
		const file = loadPrune(pruneSpec);
		if (file.error) {
			pruneError = file.error;
			report(s, ctx, file.error, "warning");
		} else prune = file.spec ?? null;
	}

	let sections: ReturnType<typeof loadSections>["spec"] | null = null;
	let sectionsError: string | null = null;
	if (sectionsSpec) {
		const file = loadSections(sectionsSpec);
		if (file.error) {
			sectionsError = file.error;
			report(s, ctx, file.error, "warning");
		} else sections = file.spec ?? null;
	}

	const cotForm = cotSpec(record.cot) ?? { form: "text", name: "think" };
	s.seenCotNames.add(cotForm.name);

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
		pruneSpec: pruneSpec ?? false,
		prune,
		sectionsSpec: sectionsSpec ?? false,
		sections,
		cot: record.cot,
		cotNames: [...new Set([...cotNames(configCots(config), record.cot), ...s.seenCotNames, ...s.cotTools])],
		cotForm,
		text,
		turns,
		turnsError,
		scrubError,
		gateError,
		pruneError,
		sectionsError,
		turnsPath: turnsSpec,
		promptPath: personaSpec,
		sectionsPath: sectionsSpec,
		sources: record.sources,
		ruleIndex: record.ruleIndex,
		inherit: scope,
		configPath: config.path,
		error: loaded.error,
	};
	return s.decision;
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
