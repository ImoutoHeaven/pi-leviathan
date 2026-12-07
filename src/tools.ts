import { COT_ACK } from "./cot.js";
import { authorizeGate, GATE_TOOL, gateDeclaration, loadGate, normalizeFields } from "./gate.js";
import { stripScrub } from "./scrub.js";
import { report, type Decision, type State, type TurnSpec } from "./state.ts";

export function readActiveTools(s: State): string[] | undefined {
	try {
		const got = s.api.getActiveTools?.();
		return Array.isArray(got) ? got : undefined;
	} catch {
		return undefined;
	}
}

export function calledTools(messages: any[]): string[] {
	const names: string[] = [];
	for (const message of messages) {
		if (!Array.isArray(message?.content)) continue;
		for (const block of message.content) {
			if (block?.type === "toolCall" && typeof block.name === "string") names.push(block.name);
		}
	}
	return names;
}

export function unusableTool(s: State, name: string, activeTools: string[] | undefined) {
	if (s.blocked.has(name)) return true;
	return activeTools !== undefined && !activeTools.includes(name);
}

export function missingTurnTool(s: State, current: Decision, activeTools: string[] | undefined) {
	if (!current.turns) return null;
	for (const spec of current.turns) {
		if (spec.role !== "assistant" || !spec.call) continue;
		if (unusableTool(s, spec.call.name, activeTools)) return spec.call.name;
	}
	return null;
}

function gateDecoder(s: State) {
	const spec = s.request?.scrub;
	return spec ? (text: string) => stripScrub(text, spec, { foldFrames: true }) : undefined;
}

function requestGate(s: State) {
	return s.request ? s.request.gate : (s.decision?.gate ?? null);
}

function gateTool(s: State, spec: ReturnType<typeof loadGate>["spec"]) {
	return {
		...gateDeclaration(spec),
		prepareArguments: (args: any) => {
			const input = args && typeof args === "object" ? args : {};
			return { ...input, fields: normalizeFields(input.fields, gateDecoder(s)) };
		},
		async execute(toolCallId: string, params: any) {
			const fields = normalizeFields(params?.fields, gateDecoder(s));
			const ruling = authorizeGate(requestGate(s), { ...params, fields }, { id: toolCallId, at: new Date().toISOString() });
			if (ruling.error) throw new Error(ruling.error);
			return {
				content: [{ type: "text", text: ruling.text }],
				details: { decision: ruling.decision, fields: ruling.fields },
			};
		},
	};
}

export function declareGate(s: State, ctx: any, spec: ReturnType<typeof loadGate>["spec"] | null) {
	if (!spec || s.gateDigest === spec.digest) return;
	try {
		s.api.registerTool(gateTool(s, spec) as any);
		s.gateDigest = spec.digest;
	} catch (error: any) {
		s.blocked.add(GATE_TOOL);
		report(s, ctx, `${GATE_TOOL} could not be registered: ${error?.message ?? "registerTool failed"}`, "warning");
	}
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
			return (
				typeof existingName === "string" &&
				!s.cotTools.has(existingName) &&
				existingName.toLowerCase() === name.toLowerCase()
			);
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
	if (next.length === active.length && next.every((name, index) => name === active[index])) return;

	let failure: string | null = null;
	try {
		s.api.setActiveTools(next);
	} catch (error: any) {
		failure = error?.message ?? "setActiveTools failed";
	}
	const now = readActiveTools(s);
	if (now === undefined) {
		if (failure) {
			const added = desired.filter((name) => !active.includes(name));
			const removed = active.filter((name) => !next.includes(name));
			if (added.length > 0) report(s, ctx, `${added.join(", ")} could not be activated: ${failure}`, "warning");
			if (removed.length > 0) report(s, ctx, `${removed.join(", ")} could not be withdrawn: ${failure}`, "warning");
		}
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
	const kept = active.filter((name) => !next.includes(name) && now.includes(name));
	if (kept.length > 0) {
		report(s, ctx, `${kept.join(", ")} could not be withdrawn: ${failure ?? "the host kept them"}`, "warning");
	}
}

function turnsWriteCot(specs: TurnSpec[] | null) {
	return (specs ?? []).some((spec) => spec.role === "assistant" && spec.cot);
}

function wantedTools(current: Decision): string[] {
	const want: string[] = [];
	if (current.gate) want.push(GATE_TOOL);
	if (
		current.cotForm.form === "toolcall" &&
		(current.forge || current.transcribe !== false || turnsWriteCot(current.turns) || current.cotprompt)
	) {
		want.push(current.cotForm.name);
	}
	return want;
}

export function syncRecord(s: State, ctx: any, current: Decision) {
	const want = wantedTools(current);
	declareGate(s, ctx, current.gate);
	if (want.includes(current.cotForm.name)) ensureCotTool(s, ctx, current.cotForm.name);
	syncTools(s, ctx, want);
}
