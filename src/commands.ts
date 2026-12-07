import { SETTINGS_KEYS, SLOTS } from "./config.js";
import { slotValue } from "./state.ts";

export type CommandHooks = {
	reset: (ctx: any) => any;
	remember: (ctx: any) => { ok: boolean; message: string };
	configure: (ctx: any, name: string, value: string) => { ok: boolean; message: string };
	panel: (ctx: any) => string;
};

const SLOT_VALUES: Record<string, readonly string[]> = Object.freeze({
	cot: ["text:think", "toolcall:think", "default"],
	transcribe: ["on", "off", "strict", "default"],
	hoist: ["on", "off", "before", "after", "default"],
	emit: ["on", "off", "text:output", "default"],
});
const SWITCH_VALUES = Object.freeze(["on", "off", "default"]);

const ARGS = [
	...SLOTS.flatMap((slot) => (SLOT_VALUES[slot] ?? SWITCH_VALUES).map((value) => `${slot} ${value}`)),
	"inherit keyed",
	"inherit tree",
	"inherit none",
	"remember",
	"reset",
];

const SLOT_USAGE: Record<string, string> = Object.freeze({
	persona: "persona on|off|<path>|default",
	gate: "gate on|off|<path>|default",
	turns: "turns on|off|<path>|default",
	cot: "cot <form>:<name>|default",
	transcribe: "transcribe on|off|strict|default",
	scrub: "scrub on|off|<path>|default",
	hoist: "hoist on|off|before|after|default",
	prune: "prune on|off|<path>|default",
	sections: "sections on|off|<path>|default",
	emit: "emit on|off|text:<tag>|default",
});

const USAGE = [
	...SLOTS.map((slot) => SLOT_USAGE[slot] ?? `${slot} on|off|default`),
	"inherit keyed|tree|none",
	"remember",
	"reset",
].join(" · ");

const SETTINGS = SETTINGS_KEYS;

function say(ctx: any, text: string, type: "info" | "error" = "info") {
	try {
		ctx?.ui?.notify?.(text, type);
	} catch {
		// Headless sessions may omit UI notifications.
	}
}

export function registerCommands(pi: any, hooks: CommandHooks) {
	pi.registerCommand("leviathan", {
		description: `Show or set this model's record: ${SLOTS.join(", ")}, inherit, remember, reset`,
		getArgumentCompletions: (prefix: string) => {
			const typed = String(prefix ?? "").trim().toLowerCase();
			const items = ARGS.filter((value) => value.toLowerCase().startsWith(typed));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, ctx: any) => {
			const raw = String(args ?? "").trim();
			if (!raw) {
				say(ctx, hooks.panel(ctx));
				return;
			}
			const cut = raw.search(/\s/);
			const first = (cut < 0 ? raw : raw.slice(0, cut)).toLowerCase();
			const value = cut < 0 ? "" : raw.slice(cut + 1).trim();
			if (first === "reset") {
				const current = hooks.reset(ctx);
				const said = SLOTS.map((slot) => {
					const resolved = slotValue(current, slot);
					if (resolved === true) return `${slot} on`;
					if (resolved === false) return `${slot} off`;
					return `${slot} ${resolved}`;
				});
				say(ctx, `leviathan reset (config: ${said.join(", ")})`);
				return;
			}
			if (first === "remember") {
				const result = hooks.remember(ctx);
				say(ctx, result.message, result.ok ? "info" : "error");
				return;
			}
			if (SETTINGS.includes(first)) {
				const result = hooks.configure(ctx, first, value);
				say(ctx, result.message, result.ok ? "info" : "error");
				return;
			}
			say(ctx, USAGE, "error");
		},
	});
}
