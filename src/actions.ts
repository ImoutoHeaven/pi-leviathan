import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { applies, decode, ENV_NAME, modelKey, modelLabel, publish } from "./channel.js";
import {
	configPath,
	globMatch,
	loadConfig,
	PACKAGE_DIR,
	parseConfig,
	resolve,
	settingFromCommand,
	SHIPPED_FILES,
	SLOTS,
	SWITCHES,
} from "./config.js";
import { buildDecision, syncForced } from "./decision.ts";
import { GATE_TOOL } from "./gate.js";
import {
	forgetDelivery,
	hasModel,
	resolveSessionOverride,
	setAnswer,
	slotValue,
	syncChannel,
	updateStatus,
	type Decision,
	type Settings,
	type State,
} from "./state.ts";
import { syncRecord } from "./tools.ts";

export function reapply(s: State, ctx: any): Decision {
	s.decision = null;
	const current = buildDecision(s, ctx);
	syncForced(s, current.scrub, s.options);
	syncChannel(s, ctx, current.inherit);
	syncRecord(s, ctx, current);
	updateStatus(s, ctx, current);
	return current;
}

export function configure(s: State, ctx: any, name: string, value: string): { ok: boolean; message: string } {
	if (!hasModel(ctx)) return { ok: false, message: "no model selected" };
	const assignment = settingFromCommand(name, value);
	if (assignment.error) return { ok: false, message: assignment.error };
	if (assignment.key === "gate" && assignment.value !== false) s.blocked.delete(GATE_TOOL);
	const key = modelKey(ctx.model);
	const { config } = loadConfig(configPath(), PACKAGE_DIR);
	const { governed: governedBefore } = resolveSessionOverride(s.override, config.inherit, key);
	const settings: Settings = governedBefore
		? { ...(s.override?.settings ?? {}) }
		: s.override?.settings.inherit !== undefined
			? { inherit: s.override.settings.inherit }
			: {};
	if (assignment.value === undefined) delete (settings as any)[assignment.key];
	else (settings as any)[assignment.key] = assignment.value;
	const inheritAfter = settings.inherit ?? config.inherit;
	const answerKey =
		inheritAfter === "tree" ? "*" : s.override && s.override.key !== "*" && applies(s.override, key) ? s.override.key : key;
	setAnswer(s, Object.keys(settings).length > 0 ? { key: answerKey, settings } : null);
	s.reported.clear();
	if (assignment.key === "cot") {
		s.decision = null;
		s.blocked.delete(buildDecision(s, ctx).cotForm.name);
	}
	forgetDelivery(s);
	reapply(s, ctx);
	if (assignment.value === undefined) return { ok: true, message: `${assignment.key} default (config)` };
	if (assignment.value === false) return { ok: true, message: `${assignment.key} off` };
	if (assignment.value === true || SHIPPED_FILES[assignment.key as keyof typeof SHIPPED_FILES] === assignment.value) {
		return { ok: true, message: `${assignment.key} on` };
	}
	return { ok: true, message: `${assignment.key} ${assignment.value}` };
}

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

export function remember(s: State, ctx: any): { ok: boolean; message: string } {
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
	const { scope, governed, settings: s0 } = resolveSessionOverride(s.override, parsed.config.inherit, modelKey(ctx.model));
	const applied = resolve(parsed.config, ctx?.model, s0);
	const matched = applied.ruleIndex >= 0 ? parsed.config.rules[applied.ruleIndex] : null;
	const spelled = applied.ruleIndex >= 0 ? (data.rules ?? [])[applied.ruleIndex] ?? {} : {};
	const fallback = parsed.config.default ?? {};
	const spelledFallback = data.default ?? {};

	const spelling = (slot: string) => {
		if (s0[slot as keyof Settings] !== undefined) {
			const sessionVal = s0[slot as keyof Settings];
			if (SHIPPED_FILES[slot as keyof typeof SHIPPED_FILES] === sessionVal) return true;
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
	const serialized = `${JSON.stringify(out, null, "\t")}\n`;
	const previous = at === 0 ? text.endsWith(serialized) : false;

	if (!previous) {
		const resolved = configTarget(path);
		if ("error" in resolved) return { ok: false, message: `${path}: ${resolved.error}` };
		const target = resolved.target;
		let mode: number | null = null;
		try {
			mode = statSync(target).mode & 0o777;
		} catch {
			// New configs inherit process umask.
		}
		const tmp = `${target}.${process.pid}.tmp`;
		try {
			mkdirSync(dirname(target), { recursive: true });
			rmSync(tmp, { force: true });
			writeFileSync(tmp, serialized, { mode: 0o600, flag: "wx" });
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
		const { inherit: _memorized, ...kept } = s.override.settings;
		setAnswer(s, Object.keys(kept).length > 0 ? { key: s.override.key, settings: kept as Settings } : null);
	}
	forgetDelivery(s);
	reapply(s, ctx);
	const position = previous
		? "unchanged"
		: at < 0
			? "written as rule 1"
			: at === 0
				? "updated rule 1"
				: `moved to rule 1 (was rule ${at + 1})`;
	return { ok: true, message: `remembered ${provider}/${id}\n${was.join("\n")}\n  ${position}\n  ${path}` };
}

export function clearOverride(s: State, ctx: any): Decision {
	s.blocked.clear();
	s.reported.clear();
	setAnswer(s, null);
	forgetDelivery(s);
	publish(process.env, null, process.pid);
	return reapply(s, ctx);
}

function covers(earlier: any, later: any) {
	for (const field of ["provider", "model"]) {
		const a = earlier[field];
		if (a === undefined) continue;
		const b = later[field] ?? "*";
		if (!globMatch(a, String(b))) return false;
	}
	return true;
}

export function panel(s: State, ctx: any) {
	s.decision = null;
	const current = buildDecision(s, ctx);
	updateStatus(s, ctx, current);
	const inherited = decode(process.env[ENV_NAME], { ppid: process.ppid, pid: process.pid });
	const { governed, settings } = resolveSessionOverride(s.override, current.inherit, current.key);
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
	if (current.pruneError) rows.push(["prune error", current.pruneError]);
	if (current.sectionsError) rows.push(["sections error", current.sectionsError]);
	if (current.emitError) rows.push(["emit error", current.emitError]);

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
