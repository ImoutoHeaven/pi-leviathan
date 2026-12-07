/**
 * The `leviathan` command.
 *
 * One verb per slot, and no verb that means "all of them": `on` and `off` used to name a bundle of
 * four things at once, which is how a config ended up unable to say "forge and nothing else". The
 * completion table is the documentation the user actually meets, so it lists the verbs a record has
 * and nothing else.
 */

import { SLOTS } from "./config.js";

type Hooks = {
	reset: (ctx: any) => any;
	remember: (ctx: any) => { ok: boolean; message: string };
	configure: (ctx: any, name: string, value: string) => { ok: boolean; message: string };
	panel: (ctx: any) => string;
};

/** The values a slot takes besides the switch verbs. Every other slot takes on, off and default. */
const SLOT_VALUES: Record<string, readonly string[]> = Object.freeze({
	cot: ["text:think", "toolcall:think", "default"],
	transcribe: ["on", "off", "strict", "default"],
	hoist: ["on", "off", "before", "after", "default"],
});
const SWITCH_VALUES = Object.freeze(["on", "off", "default"]);

/** The completion table, built from the slot list so a slot the resolver knows is never missing here. */
const ARGS = [
	...SLOTS.flatMap((slot) => (SLOT_VALUES[slot] ?? SWITCH_VALUES).map((value) => `${slot} ${value}`)),
	"inherit keyed",
	"inherit tree",
	"inherit none",
	"remember",
	"reset",
];

/** The usage line, one clause per slot, spelled as the slot actually takes it. */
const SLOT_USAGE: Record<string, string> = Object.freeze({
	persona: "persona on|off|<path>|default",
	gate: "gate on|off|<path>|default",
	turns: "turns on|off|<path>|default",
	cot: "cot <form>:<name>|default",
	transcribe: "transcribe on|off|strict|default",
	scrub: "scrub on|off|<path>|default",
	hoist: "hoist on|off|before|after|default",
});
const USAGE = [...SLOTS.map((slot) => SLOT_USAGE[slot] ?? `${slot} on|off|default`), "inherit keyed|tree|none", "remember", "reset"].join(" · ");

/** The verbs that set one slot, plus the scope key. The first token is lowercased, so a slot's verb
 * compares case-insensitively while its value keeps the case the user typed. */
const SETTINGS = [...SLOTS.map((slot) => slot.toLowerCase()), "inherit"];

function say(ctx: any, text: string, type: "info" | "error" = "info") {
	try {
		ctx?.ui?.notify?.(text, type);
	} catch {
		// A session without a UI still runs the command.
	}
}

export function registerCommands(pi: any, hooks: Hooks) {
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
			// Only the verb is case-insensitive: the value is a path or a tag, and a path keeps its case.
			const cut = raw.search(/\s/);
			const first = (cut < 0 ? raw : raw.slice(0, cut)).toLowerCase();
			const value = cut < 0 ? "" : raw.slice(cut + 1).trim();
			if (first === "reset") {
				const current = hooks.reset(ctx);
				// The receipt says what the file answers now, one word per slot.
				const said = SLOTS.map((slot) => {
					const resolved =
						current[slot === "turns" ? "turnsSpec" : slot === "scrub" ? "scrubSpec" : slot === "gate" ? "gateSpec" : slot];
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
