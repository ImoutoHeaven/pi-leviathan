import { basename } from "node:path";
import { beatClear, beatHistory } from "./beat.js";
import { forgeHistory } from "./forge.js";
import { canHoist, hoistSections, splitHoistPrefix } from "./hoist.js";
import { guidanceAligned, personaAligned, personaWitness, scrubMessages, scrubText } from "./scrub.js";
import {
	buildDecision,
	forgetDelivery,
	hasModel,
	noteDelivery,
	report,
	type CotForm,
	type Decision,
	type State,
	type TurnSpec,
} from "./state.ts";
import { calledTools, missingTurnTool, readActiveTools, unusableTool } from "./tools.ts";
import { transcribeHistory } from "./transcribe.js";
import { toMessages } from "./turns.js";

const VIRTUAL_MODEL_API = "pi-virtual";
const PREAMBLE = "preamble";
const STOCK_PREAMBLE =
	"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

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

function stripStockPreamble(messages: any[], enabled: boolean) {
	if (!enabled) return undefined;
	let next;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		const sections = message?.sections;
		if (message?.role !== "system" || !sections || sections[PREAMBLE] !== STOCK_PREAMBLE) continue;
		next ??= messages.slice();
		next[i] = withoutSection(message, PREAMBLE);
	}
	return next;
}

function cotPromptText(cot: CotForm): string {
	if (cot.form === "toolcall") {
		return `Reasoning format: call the \`${cot.name}\` tool with the whole reasoning step as its \`thought\` string argument, then write the reply after the tool result. Do not restate that reasoning as text and do not write a reasoning tag.`;
	}
	return `Reasoning format: write each reasoning step as \`<${cot.name}>\` reasoning \`</${cot.name}>\` at the head of the reply, then the reply after the closing tag. Do not use any other reasoning tag.`;
}

function cotPromptPlace(existing: string, block: string, spec: any) {
	if (guidanceAligned(block, existing, spec)) return undefined;
	return existing ? `${existing}\n\n${block}` : block;
}

function sameMessage(a: any, b: any) {
	return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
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

export function releaseForced(s: State) {
	const held = s.forced;
	if (!held) return;
	s.forced = null;
	const owner = held.owner;
	if (owner && typeof owner === "object" && owner.forceSystemPrompt === held.applied) owner.forceSystemPrompt = held.source;
}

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

function extractHeldTurns(s: State, ctx: any, current: Decision, effectiveCot: CotForm, messages: any[]) {
	const empty = { work: messages, heldBlock: null as any[] | null, heldHoistPrefix: null as any[] | null, fabricatedAt: 0, fabricatedSkip: 0, heldShape: true };
	if (!current.turns) return empty;
	const firstNonSystem = messages.findIndex((m) => m?.role !== "system");
	if (firstNonSystem < 0) return empty;

	const render = (cot: CotForm) =>
		toMessages(current.turns as TurnSpec[], {
			provider: ctx?.model?.provider,
			api: ctx?.model?.api,
			model: ctx?.model?.id,
			cot,
		});
	const live = render(effectiveCot);
	const forms: any[][] = [live];
	if (current.cotForm.form === "toolcall") {
		const alternate = render(effectiveCot.form === "text" ? current.cotForm : { form: "text", name: current.cotForm.name });
		if (alternate.length !== live.length || !alternate.every((item, k) => sameMessage(item, live[k]))) forms.push(alternate);
	}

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
	const kept =
		live.length === match.length &&
		sameMessage(firstCompare, live[0]) &&
		live.slice(1).every((item: any, k: number) => sameMessage(messages[firstNonSystem + 1 + k], item));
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
		model: ctx?.model?.id,
		cot: effectiveCot,
	});
	const out = base === messages ? messages.slice() : base;
	const at = out.findIndex((message) => message?.role !== "system");
	out.splice(at, 0, ...block);
	return { messages: out, injected: true, spliced: block.length, at };
}

function applySystemPrompt(
	s: State,
	ctx: any,
	current: Decision,
	block: string,
	marked: any[],
	work: any[],
	next: any[] | undefined,
	forced: boolean,
) {
	let delivered = false;
	let prompted = false;
	if (!(current.text || block) || forced) return { next, delivered, prompted };

	const at = leadingSystem(marked);
	const target = at < 0 ? undefined : next === undefined ? marked[at] : next[at];
	const existing = target ? headText(target.content) : undefined;
	const label = current.text ? basename(current.persona as string) : "cotprompt";
	if (existing === undefined) {
		report(
			s,
			ctx,
			at < 0
				? `${label} is not delivered (the transcript carries no system message)`
				: `${label} is not delivered (the leading system message takes no text blocks)`,
			"warning",
		);
		return { next: marked === work ? undefined : marked, delivered, prompted };
	}

	let content = existing;
	let sections = target.sections;
	if (current.text) {
		const prefix = block ? `${current.text}\n\n${block}` : current.text;
		if (personaAligned(prefix, existing, current.scrub)) {
			content = existing;
		} else {
			const seen = personaWitness(current.text, existing, current.scrub);
			if (seen !== undefined) {
				const splitAt = current.text.length;
				content = block ? scrubText(`${seen.slice(0, splitAt)}\n\n${block}${seen.slice(splitAt)}`, current.scrub) : existing;
			} else {
				content = existing ? `${prefix}\n\n${existing}` : prefix;
			}
		}
		prompted = block !== "";
		delivered = true;
	} else if (block) {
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
	return { next, delivered, prompted };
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

export function handleContextWithSystem(s: State, event: any, ctx: any) {
	const messages = event.messages;
	if (!Array.isArray(messages) || messages.length === 0) return;

	const current = buildDecision(s, ctx);
	syncForced(s, current.scrub, s.options);
	const forced = s.options?.forceSystemPrompt !== undefined;
	s.request = { scrub: current.scrub, gate: current.gate };
	if (current.text && forced) {
		report(s, ctx, `${basename(current.persona as string)} is not delivered (another extension replaced the system prompt)`, "warning");
	}

	const activeTools = readActiveTools(s);
	const effectiveCot: CotForm =
		current.cotForm.form === "toolcall" &&
		(s.blocked.has(current.cotForm.name) || (activeTools !== undefined && !activeTools.includes(current.cotForm.name)))
			? { form: "text", name: current.cotForm.name }
			: current.cotForm;

	const extracted = extractHeldTurns(s, ctx, current, effectiveCot, messages);
	const { work, heldHoistPrefix, heldShape } = extracted;
	let { heldBlock, fabricatedAt, fabricatedSkip } = extracted;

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
			heldBlock = null;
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
	const rewritten = transcribeMode
		? transcribeHistory(spoken, effectiveCot, current.cotNames, {
				mode: transcribeMode,
				live: liveModel,
				forge: current.forge,
			})
		: current.forge && liveModel
			? forgeHistory(spoken, liveModel, effectiveCot, current.cotNames)
			: spoken;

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
		if (usable && (head > 0 || (heldBlock && leadingSystem(messages) > 0))) {
			laid = laid.slice();
			if (head > 0) {
				const [moved] = laid.splice(head, 1);
				laid.unshift(moved);
			}
		}
	}

	const marked = current.beat ? beatHistory(laid) : laid;
	let next = stripStockPreamble(marked, Boolean(current.text) && !forced);
	if (next === undefined && (marked !== work || withheld)) next = marked;

	const sys = applySystemPrompt(s, ctx, current, block, marked, work, next, forced);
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
	const layout = (list: any[]) =>
		current.hoist !== false && !forced
			? hoistSections(list, { at: fabricatedAt, skip: current.hoist === "after" ? fabricatedSkip : 0, rewrite: hoistRewrite }) ?? list
			: list;

	let injected = false;
	if (!withheld) {
		if (heldBlock) {
			if (next === undefined && heldShape) {
				const hoisted = layout(messages);
				if (current.scrub) return finishScrub(s, ctx, current, hoisted, messages, delivered, prompted, true);
				noteDelivery(s, ctx, current, delivered && !forced, prompted && !forced, true, false);
				return hoisted === messages ? undefined : { messages: hoisted };
			}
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

	const base = next ?? (withheld ? marked : messages);
	const hoistedLayout = layout(base);
	return finishScrub(s, ctx, current, hoistedLayout, messages, delivered && !forced, prompted && !forced, injected, alignedWithInput);
}
