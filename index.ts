import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearOverride, configure, panel, reapply, remember } from "./src/actions.ts";
import { decode, ENV_NAME } from "./src/channel.js";
import { registerCommands } from "./src/commands.ts";
import { configPath, DEFAULT_GATE, loadConfig, PACKAGE_DIR, RULES_DIR } from "./src/config.js";
import { releaseForced } from "./src/decision.ts";
import { GATE_TOOL, loadGate } from "./src/gate.js";
import { handleContextWithSystem } from "./src/pipeline.ts";
import { createState, forgetDelivery, readProcessAnswer, writeProcessAnswer } from "./src/state.ts";
import { declareGate } from "./src/tools.ts";

export default function leviathan(pi: ExtensionAPI) {
	const s = createState(pi);

	declareGate(s, null, loadGate(join(RULES_DIR, DEFAULT_GATE)).spec ?? null);

	registerCommands(pi, {
		reset: (ctx) => clearOverride(s, ctx),
		remember: (ctx) => remember(s, ctx),
		configure: (ctx, name, value) => configure(s, ctx, name, value),
		panel: (ctx) => panel(s, ctx),
	});

	pi.on("session_start", (_event, ctx) => {
		s.blocked.clear();
		s.pruned.clear();
		s.pruneFailed = false;
		s.seenCotNames.clear();
		s.seenEmitNames.clear();
		releaseForced(s);
		s.options = null;
		s.request = null;
		s.reported.clear();
		forgetDelivery(s);

		const { config } = loadConfig(configPath(), PACKAGE_DIR);
		const inherited = decode(process.env[ENV_NAME], { ppid: process.ppid, pid: process.pid });
		const parentScope = inherited && !inherited.self ? inherited.scope : undefined;
		const scope = inherited?.settings.inherit ?? parentScope ?? config.inherit;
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
		s.options = options;
		if (s.forced && s.forced.owner !== options) releaseForced(s);
		reapply(s, ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		s.blocked.clear();
		s.reported.clear();
		forgetDelivery(s);
		reapply(s, ctx);
	});

	pi.on("context_with_system", (event, ctx) => handleContextWithSystem(s, event, ctx));
}
