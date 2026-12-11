import { basename } from "node:path";
import { beatClear, beatHistory } from "./beat.js";
import { buildDecision, syncForced } from "./decision.ts";
import { emitHistory } from "./emit.js";
import { forgeHistory } from "./forge.js";
import { attachHoistPrefix, canHoist, hoistSections, isHoistHost, KEPT_SECTION, splitHoistPrefix } from "./hoist.js";
import { scrubMessages, scrubText } from "./scrub.js";
import { applySections } from "./sections.js";
import {
	forgetDelivery,
	hasModel,
	noteDelivery,
	report,
	type CotForm,
	type Decision,
	type EmitForm,
	type State,
	type TurnSpec,
} from "./state.ts";
import { applySystemPrompt, guidanceLabel, guidanceParts, headText, leadingSystem } from "./system-prompt.ts";
import { calledTools, missingTurnTool, readActiveTools, unusableTool } from "./tools.ts";
import { transcribeHistory } from "./transcribe.js";
import { toMessages } from "./turns.js";

const VIRTUAL_MODEL_API = "pi-virtual";

function sameMessage(a: any, b: any) {
	return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

function sameBlock(a: any[], b: any[]) {
	return a.length === b.length && a.every((item, k) => sameMessage(item, b[k]));
}

function headHasAllHeld(headMsg: any, heldHoistPrefix: any[], scrubSpec: any) {
	const headSections = headMsg?.sections;
	if (!headSections || typeof headSections !== "object") return false;
	const available = new Set<string>();
	for (const [name, value] of Object.entries(headSections)) {
		if (name === KEPT_SECTION || typeof value !== "string") continue;
		available.add(value);
		if (scrubSpec) available.add(scrubText(value, scrubSpec));
	}
	for (let i = 1; i < heldHoistPrefix.length - 1; i++) {
		const text = heldHoistPrefix[i]?.text;
		if (typeof text === "string" && !available.has(text)) return false;
	}
	return true;
}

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

function candidateTurnBlocks(
	specs: TurnSpec[],
	ctx: any,
	current: Decision,
	effectiveCot: CotForm,
	messages: any[],
	firstNonSystem: number,
) {
	// Clear `model` so pi's transformMessages normalizes synthetic tool-call IDs across all providers.
	const liveStamp = { provider: ctx?.model?.provider, api: ctx?.model?.api, model: "" };
	const stamps: Array<{ provider: any; api: any; model: any }> = [liveStamp];
	const addStamp = (stamp: { provider: any; api: any; model: any }) => {
		for (const existing of stamps) {
			if (existing.provider === stamp.provider && existing.api === stamp.api && existing.model === stamp.model) return;
		}
		stamps.push(stamp);
	};
	if (ctx?.model?.id) addStamp({ provider: ctx.model.provider, api: ctx.model.api, model: ctx.model.id });
	const firstAssistant = messages.slice(firstNonSystem).find((m) => m?.role === "assistant");
	if (firstAssistant) {
		addStamp({ provider: firstAssistant.provider, api: firstAssistant.api, model: firstAssistant.model });
	}

	const cots: CotForm[] = [effectiveCot];
	const addCot = (cot: CotForm) => {
		if (!cots.some((c) => c.form === cot.form && c.name === cot.name)) cots.push(cot);
	};
	addCot(current.cotForm);
	for (const name of current.allCotNames) {
		addCot({ form: "text", name });
		addCot({ form: "toolcall", name });
	}

	const emits: Array<EmitForm | null> = [current.emitForm];
	const addEmit = (emit: EmitForm | null) => {
		if (!emits.some((e) => (e === null && emit === null) || (e !== null && emit !== null && e.name === emit.name))) {
			emits.push(emit);
		}
	};
	addEmit(null);
	for (const name of current.allEmitNames) addEmit({ form: "text", name });

	const live = toMessages(specs, { ...liveStamp, cot: effectiveCot, emit: current.emitForm });
	const forms: any[][] = [live];
	for (const stamp of stamps) {
		for (const cot of cots) {
			for (const emit of emits) {
				if (stamp === liveStamp && cot === effectiveCot && emit === current.emitForm) continue;
				const rendered = toMessages(specs, { ...stamp, cot, emit });
				if (!forms.some((existing) => sameBlock(existing, rendered))) forms.push(rendered);
			}
		}
	}
	return { live, forms };
}

function extractHeldTurns(s: State, ctx: any, current: Decision, effectiveCot: CotForm, messages: any[]) {
	const empty = {
		work: messages,
		heldBlock: null as any[] | null,
		heldHoistPrefix: null as any[] | null,
		fabricatedAt: 0,
		fabricatedSkip: 0,
		heldShape: true,
	};
	if (!current.turns) return empty;
	const firstNonSystem = messages.findIndex((m) => m?.role !== "system");
	if (firstNonSystem < 0) return empty;

	const { live, forms } = candidateTurnBlocks(current.turns as TurnSpec[], ctx, current, effectiveCot, messages, firstNonSystem);

	let match: any[] | null = null;
	let heldHoistPrefix: any[] | null = null;
	for (const candidate of forms) {
		const found = matchHeld(messages, firstNonSystem, candidate, current.scrub);
		if (found) {
			match = candidate;
			heldHoistPrefix = found.prefix;
			break;
		}
	}
	if (!match) return empty;

	const firstCompare = heldHoistPrefix
		? { ...messages[firstNonSystem], content: messages[firstNonSystem].content.slice(heldHoistPrefix.length) }
		: messages[firstNonSystem];
	const projectedLive = current.scrub ? scrubMessages(live, current.scrub) ?? live : live;
	const liveForms = projectedLive === live ? [live] : [live, projectedLive];
	const kept = liveForms.some(
		(form) =>
			form.length === match!.length &&
			sameMessage(firstCompare, form[0]) &&
			form.slice(1).every((item: any, k: number) => sameMessage(messages[firstNonSystem + 1 + k], item)),
	);
	report(
		s,
		ctx,
		kept
			? `${basename(current.turnsPath ?? "")} is already in the transcript (the fabricated block is not added twice)`
			: `${basename(current.turnsPath ?? "")} is already in the transcript (the block is re-sent in its current spelling)`,
		"warning",
	);
	return {
		work: [...messages.slice(0, firstNonSystem), ...messages.slice(firstNonSystem + match.length)],
		heldBlock: live,
		heldHoistPrefix,
		fabricatedAt: firstNonSystem,
		fabricatedSkip: live.length,
		heldShape: kept,
	};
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
		model: "",
		cot: effectiveCot,
		emit: current.emitForm,
	});
	const out = base === messages ? messages.slice() : base;
	const at = out.findIndex((message) => message?.role !== "system");
	out.splice(at, 0, ...block);
	return { messages: out, injected: true, spliced: block.length, at };
}

function finishScrub(
	s: State,
	ctx: any,
	current: Decision,
	base: any[],
	original: any[],
	delivered: boolean,
	prompted: boolean,
	injected: boolean,
	sectionsDelivered: boolean,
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
	if (
		current.persona !== false ||
		current.cotprompt ||
		current.emitPromptActive ||
		current.turnsSpec !== false ||
		current.scrubSpec !== false ||
		current.sectionsSpec !== false
	) {
		noteDelivery(s, ctx, current, delivered, prompted, injected, scrubbed, sectionsDelivered);
	} else {
		forgetDelivery(s);
	}
	if (out === original) return undefined;
	if (alignedWithInput && alignedWithInput(out)) return undefined;
	return { messages: out };
}

export function handleContextWithSystem(s: State, event: any, ctx: any) {
	const messages = event.messages;
	if (!Array.isArray(messages) || messages.length === 0) return;

	const current = buildDecision(s, ctx);
	syncForced(s, current.scrub, s.options);
	const forced = s.options?.forceSystemPrompt !== undefined;
	s.request = { scrub: current.scrub, gate: current.gate };
	if (forced) {
		if (current.text) {
			report(s, ctx, `${basename(current.persona as string)} is not delivered (another extension replaced the system prompt)`, "warning");
		} else if (current.cotprompt || current.emitPromptActive) {
			report(s, ctx, `${guidanceLabel(current)} is not delivered (another extension replaced the system prompt)`, "warning");
		}
		if (current.sections) {
			report(s, ctx, `${basename(current.sectionsPath ?? "")} is not delivered (another extension replaced the system prompt)`, "warning");
		}
	}

	const activeTools = readActiveTools(s);
	const effectiveCot: CotForm =
		current.cotForm.form === "toolcall" &&
		(s.blocked.has(current.cotForm.name) || (activeTools !== undefined && !activeTools.includes(current.cotForm.name)))
			? { form: "text", name: current.cotForm.name }
			: current.cotForm;

	const extracted = extractHeldTurns(s, ctx, current, effectiveCot, messages);
	let { work, heldBlock, fabricatedAt, fabricatedSkip } = extracted;
	const { heldHoistPrefix, heldShape } = extracted;

	let withheld = false;
	if (heldBlock) {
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
			const head = leadingSystem(work);
			if (
				!forced &&
				heldHoistPrefix &&
				!(current.hoist !== false && canHoist(work, head) && headHasAllHeld(work[head], heldHoistPrefix, current.scrub))
			) {
				const target = work.findIndex(isHoistHost);
				if (target >= 0) {
					work = work.slice();
					work[target] = attachHoistPrefix(
						work[target],
						heldHoistPrefix,
						current.scrub ? { matchRewrite: (text: string) => scrubText(text, current.scrub) } : undefined,
					);
				}
			}
			heldBlock = null;
			fabricatedAt = 0;
			fabricatedSkip = 0;
			withheld = true;
		}
	}

	const routed = ctx?.model?.api === VIRTUAL_MODEL_API;
	const liveModel = hasModel(ctx) && !routed ? { provider: ctx.model.provider, api: ctx.model.api, id: ctx.model.id } : null;
	const transcribeMode: "merge" | "strict" | null =
		current.transcribe === "strict"
			? "strict"
			: current.transcribe === true || (routed && current.forge)
				? "merge"
				: null;

	const spoken = current.beat ? beatClear(work) : work;
	const reasoned = transcribeMode
		? transcribeHistory(spoken, effectiveCot, current.cotNames, {
				mode: transcribeMode,
				live: liveModel,
				forge: current.forge,
			})
		: current.forge && liveModel
			? forgeHistory(spoken, liveModel, effectiveCot, current.cotNames)
			: spoken;
	const rewritten = current.emitForm
		? emitHistory(reasoned, current.emitForm, current.emitNames, current.cotNames)
		: reasoned;

	const parts = guidanceParts(current.cotprompt, effectiveCot, current.emitPromptActive, current.emitTag);
	const block = parts.join("\n\n");
	const promptCanLead = !forced && (Boolean(current.text) || block !== "");
	const turnsCanLead = !forced && Boolean(current.turns) && missingTurnTool(s, current, activeTools) === null;
	const hoistCanLead = !forced && current.hoist !== false;
	const sectionsCanLead = !forced && Boolean(current.sections && current.sections.rules.length > 0);
	let laid = rewritten;
	if (promptCanLead || turnsCanLead || hoistCanLead || sectionsCanLead) {
		const head = leadingSystem(laid);
		const usable =
			(promptCanLead && head >= 0 && headText(laid[head].content) !== undefined) ||
			turnsCanLead ||
			(hoistCanLead && canHoist(laid, head)) ||
			(sectionsCanLead && head >= 0);
		if (usable && (head > 0 || (heldBlock && leadingSystem(messages) > 0))) {
			laid = laid.slice();
			if (head > 0) {
				const [moved] = laid.splice(head, 1);
				laid.unshift(moved);
			}
		}
	}

	const marked = current.beat ? beatHistory(laid) : laid;
	let next: any[] | undefined = marked !== work || withheld ? marked : undefined;

	let sectionsDelivered = false;
	if (current.sections && !forced) {
		const patched = applySections(next ?? marked, current.sections, current.scrub, {
			checkHoisted: current.hoist !== false,
			extraHoistPrefix: withheld ? null : heldHoistPrefix,
			guidanceBlock: current.text ? "" : block,
			vars: {
				cwd: s.options?.cwd,
				contextFiles: s.options?.contextFiles,
				model: ctx?.model?.id,
				provider: ctx?.model?.provider,
			},
		});
		if (patched.messages) next = patched.messages;
		sectionsDelivered = patched.delivered;
		if (!patched.delivered) {
			report(s, ctx, `${basename(current.sectionsPath ?? "")} is not delivered (the transcript carries no system message)`, "warning");
		}
	}

	const sys = applySystemPrompt(s, ctx, current, parts, marked, work, next, forced);
	next = sys.next;
	const { delivered, prompted } = sys;

	const alignedWithInput = (candidate: any[] | undefined) =>
		candidate === undefined ||
		(candidate.length === messages.length && candidate.every((m, i) => m === messages[i] || sameMessage(m, messages[i])));

	const scrubSpec = current.scrub;
	const hoistRewrite = scrubSpec
		? (text: string, hostRole: string) =>
				hostRole === "custom" || scrubSpec.scope === "system" ? scrubText(text, scrubSpec) : text
		: undefined;
	const hoistMatchRewrite = scrubSpec ? (text: string) => scrubText(text, scrubSpec) : undefined;
	const layout = (list: any[]) =>
		current.hoist !== false && !forced
			? hoistSections(list, {
					at: fabricatedAt,
					skip: current.hoist === "after" ? fabricatedSkip : 0,
					rewrite: hoistRewrite,
					matchRewrite: hoistMatchRewrite,
				}) ?? list
			: list;

	let injected = false;
	if (!withheld) {
		if (heldBlock) {
			if (next === undefined && heldShape) {
				const hoisted = layout(messages);
				if (current.scrub) return finishScrub(s, ctx, current, hoisted, messages, delivered, prompted, true, sectionsDelivered && !forced);
				noteDelivery(s, ctx, current, delivered && !forced, prompted && !forced, true, false, sectionsDelivered && !forced);
				return hoisted === messages ? undefined : { messages: hoisted };
			}
			const out = (next ?? marked).slice();
			const reinsertAt = out.findIndex((m) => m?.role !== "system");
			const insertPos = reinsertAt < 0 ? out.length : reinsertAt;
			out.splice(insertPos, 0, ...heldBlock);
			const hoistSpec = { at: insertPos, skip: current.hoist === "after" ? heldBlock.length : 0 };
			const headCoversHeld =
				Boolean(heldHoistPrefix) &&
				Boolean(current.hoist) &&
				!forced &&
				canHoist(out, 0, hoistSpec) &&
				headHasAllHeld(out[0], heldHoistPrefix!, scrubSpec);
			if (heldHoistPrefix && !headCoversHeld) {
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

	const base = next ?? (withheld ? marked : messages);
	const hoistedLayout = layout(base);
	return finishScrub(
		s,
		ctx,
		current,
		hoistedLayout,
		messages,
		delivered && !forced,
		prompted && !forced,
		injected,
		sectionsDelivered && !forced,
		alignedWithInput,
	);
}
