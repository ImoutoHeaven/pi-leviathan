import { basename } from "node:path";
import { KEPT_SECTION } from "./hoist.js";
import { guidanceAligned, guidanceWitness, personaAligned, personaWitness } from "./scrub-align.js";
import { scrubText } from "./scrub.js";
import { report, type CotForm, type Decision, type State } from "./state.ts";

const STOCK_PREAMBLE =
	"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

export function headText(content: any) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	if (!content.every((block) => block?.type === "text" && typeof block.text === "string")) return undefined;
	return content.length === 1 ? content[0].text : content.map((block) => block.text).join("\n");
}

export function leadingSystem(messages: any[]) {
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

export function stripStockPreamble(messages: any[], enabled: boolean) {
	if (!enabled) return undefined;
	let next;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		const sections = message?.sections;
		if (message?.role !== "system" || !sections || sections[KEPT_SECTION] !== STOCK_PREAMBLE) continue;
		next ??= messages.slice();
		next[i] = withoutSection(message, KEPT_SECTION);
	}
	return next;
}

export function cotPromptText(cot: CotForm): string {
	if (cot.form === "toolcall") {
		return `Reasoning format: call the \`${cot.name}\` tool with the whole reasoning step as its \`thought\` string argument, then write the reply after the tool result. Do not restate that reasoning as text and do not write a reasoning tag.`;
	}
	return `Reasoning format: write each reasoning step as \`<${cot.name}>\` reasoning \`</${cot.name}>\` at the head of the reply, then the reply after the closing tag. Do not use any other reasoning tag.`;
}

export function emitPromptText(tag: string): string {
	return `Output format: wrap every visible reply text in \`<${tag}>\` and \`</${tag}>\` tags. Do not wrap tool calls or reasoning tags inside \`<${tag}>\`, and do not use any other output tag.`;
}

export function guidanceParts(cotprompt: boolean, cot: CotForm, emitprompt: boolean, emitTag: string): string[] {
	const parts: string[] = [];
	if (cotprompt) parts.push(cotPromptText(cot));
	if (emitprompt) parts.push(emitPromptText(emitTag));
	return parts;
}

export function guidanceLabel(current: Decision): string {
	return current.cotprompt && current.emitPromptActive
		? "cotprompt/emitprompt"
		: current.emitPromptActive
			? "emitprompt"
			: "cotprompt";
}

function appendGuidance(existing: string, parts: string[], spec: any) {
	if (parts.length === 0) return undefined;
	const whole = parts.join("\n\n");
	if (guidanceAligned(whole, existing, spec)) return undefined;
	if (parts.length === 2) {
		if (guidanceAligned(parts[0], existing, spec)) {
			return existing ? `${existing}\n\n${parts[1]}` : parts[1];
		}
		const seenEmit = guidanceWitness(parts[1], existing, spec);
		if (seenEmit !== undefined) {
			const headPart = seenEmit.slice(0, seenEmit.length - parts[1].length);
			const combined = `${headPart}${parts[0]}\n\n${parts[1]}`;
			return spec ? scrubText(combined, spec) : combined;
		}
	}
	return existing ? `${existing}\n\n${whole}` : whole;
}

export function applySystemPrompt(
	s: State,
	ctx: any,
	current: Decision,
	parts: string[],
	marked: any[],
	work: any[],
	next: any[] | undefined,
	forced: boolean,
) {
	let delivered = false;
	let prompted = false;
	const block = parts.join("\n\n");
	if (!(current.text || block) || forced) return { next, delivered, prompted };

	const at = leadingSystem(marked);
	const target = at < 0 ? undefined : next === undefined ? marked[at] : next[at];
	const existing = target ? headText(target.content) : undefined;
	const label = current.text ? basename(current.persona as string) : guidanceLabel(current);
	if (existing === undefined) {
		report(
			s,
			ctx,
			at < 0
				? `${label} is not delivered (the transcript carries no system message)`
				: `${label} is not delivered (the leading system message takes no text blocks)`,
			"warning",
		);
		return { next: next ?? (marked === work ? undefined : marked), delivered, prompted };
	}

	const stripped = stripStockPreamble(next ?? marked, Boolean(current.text) && !forced);
	if (stripped !== undefined) next = stripped;
	const activeTarget = next === undefined ? marked[at] : next[at];

	let content = existing;
	let sections = activeTarget.sections;
	if (current.text) {
		const prefix = block ? `${current.text}\n\n${block}` : current.text;
		if (personaAligned(prefix, existing, current.scrub)) {
			content = existing;
		} else {
			const withCot = parts.length === 2 ? `${current.text}\n\n${parts[0]}` : "";
			const seenWithCot = withCot ? personaWitness(withCot, existing, current.scrub) : undefined;
			const withEmit = parts.length === 2 ? `${current.text}\n\n${parts[1]}` : "";
			const seenWithEmit = seenWithCot === undefined && withEmit ? personaWitness(withEmit, existing, current.scrub) : undefined;
			if (seenWithCot !== undefined) {
				const splitAt = withCot.length;
				content = scrubText(`${seenWithCot.slice(0, splitAt)}\n\n${parts[1]}${seenWithCot.slice(splitAt)}`, current.scrub);
			} else if (seenWithEmit !== undefined) {
				const splitAt = current.text.length;
				content = scrubText(`${seenWithEmit.slice(0, splitAt)}\n\n${parts[0]}${seenWithEmit.slice(splitAt)}`, current.scrub);
			} else {
				const seen = personaWitness(current.text, existing, current.scrub);
				if (seen !== undefined) {
					const splitAt = current.text.length;
					content = block ? scrubText(`${seen.slice(0, splitAt)}\n\n${block}${seen.slice(splitAt)}`, current.scrub) : existing;
				} else {
					content = existing ? `${prefix}\n\n${existing}` : prefix;
				}
			}
		}
		prompted = block !== "";
		delivered = true;
	} else if (block) {
		if (sections && typeof sections[KEPT_SECTION] === "string") {
			const written = appendGuidance(sections[KEPT_SECTION], parts, current.scrub);
			if (written !== undefined) sections = { ...sections, [KEPT_SECTION]: written };
		} else {
			const written = appendGuidance(content, parts, current.scrub);
			if (written !== undefined) content = written;
		}
		prompted = true;
	}

	const resections = sections !== activeTarget.sections;
	if (content !== existing || resections) {
		next ??= marked.slice();
		next[at] = {
			...activeTarget,
			...(content !== existing ? { content } : {}),
			...(resections ? { sections } : {}),
		};
	}
	return { next, delivered, prompted };
}
