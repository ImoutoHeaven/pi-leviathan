import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { modelKey } from "../src/channel.js";
import {
	attachHoistPrefix,
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	canHoist,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	hoistSections,
	isHoistHost,
	materializeSummaryHost,
	SUMMARY_ROLES,
} from "../src/hoist.js";
import { handleContextWithSystem } from "../src/pipeline.ts";
import { parseScrub } from "../src/scrub.js";
import { parseSections } from "../src/sections.js";
import { createState } from "../src/state.ts";
import { parseTurns } from "../src/turns.js";

const MODEL = {
	provider: "test-provider",
	id: "test-model",
	api: "custom-api",
};

let tempDir;
let prevAgentDir;
let prevLeviathanConfig;

before(() => {
	tempDir = mkdtempSync(join(tmpdir(), "pi-leviathan-hoist-test-"));
	prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	prevLeviathanConfig = process.env.PI_LEVIATHAN_CONFIG;
	process.env.PI_CODING_AGENT_DIR = tempDir;
	process.env.PI_LEVIATHAN_CONFIG = join(tempDir, "leviathan.json");
});

after(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	if (prevLeviathanConfig === undefined) delete process.env.PI_LEVIATHAN_CONFIG;
	else process.env.PI_LEVIATHAN_CONFIG = prevLeviathanConfig;
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function makeHarness({
	hoist = true,
	beat = false,
	scrub = null,
	sections = null,
	turns = null,
	activeTools = ["read", "bash"],
} = {}) {
	let currentTools = activeTools.slice();
	const api = {
		getActiveTools: () => currentTools.slice(),
		getAllTools: () => currentTools.map((name) => ({ name })),
		setActiveTools: (next) => {
			currentTools = next.slice();
		},
	};
	const ctx = { model: { ...MODEL }, hasUI: false };
	const s = createState(api);
	const key = modelKey(ctx.model);
	s.decision = {
		key,
		persona: false,
		turnsSpec: turns ? "memory-turns.yml" : false,
		forge: false,
		gateSpec: false,
		gate: null,
		transcribe: false,
		beat,
		cotprompt: false,
		hoist,
		scrubSpec: scrub ? "memory-scrub.yml" : false,
		scrub,
		pruneSpec: false,
		prune: null,
		sectionsSpec: sections ? "memory-sections.yml" : false,
		sections,
		emit: false,
		emitForm: null,
		emitTag: "output",
		emitNames: [],
		allEmitNames: [],
		emitprompt: false,
		emitPromptActive: false,
		emitError: null,
		cot: "text:think",
		cotNames: ["think"],
		allCotNames: ["think"],
		cotForm: { form: "text", name: "think" },
		text: null,
		turns,
		turnsError: null,
		scrubError: null,
		gateError: null,
		pruneError: null,
		sectionsError: null,
		turnsPath: turns ? "memory-turns.yml" : null,
		promptPath: null,
		sectionsPath: sections ? "memory-sections.yml" : null,
		sources: {},
		ruleIndex: -1,
		inherit: "keyed",
		configPath: null,
	};
	return {
		s,
		ctx,
		setActiveTools(next) {
			currentTools = next.slice();
		},
	};
}

function makeSystem(sections, content = "system head") {
	return { role: "system", content, sections: { ...sections } };
}

function makeCompactionSummary(summary = "Compacted work so far.", timestamp = 1700000000000) {
	return {
		role: "compactionSummary",
		summary,
		tokensBefore: 12000,
		timestamp,
	};
}

function makeBranchSummary(summary = "Branch findings.", timestamp = 1700000001000) {
	return {
		role: "branchSummary",
		summary,
		fromId: "entry-1",
		timestamp,
	};
}

describe("hoist.js summary helpers", () => {
	it("defines exact Pi 1.9.1 summary wire constants and SUMMARY_ROLES", () => {
		assert.equal(
			COMPACTION_SUMMARY_PREFIX,
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\n",
		);
		assert.equal(COMPACTION_SUMMARY_SUFFIX, "\n</summary>");
		assert.equal(
			BRANCH_SUMMARY_PREFIX,
			"The following is a summary of a branch that this conversation came back from:\n\n<summary>\n",
		);
		assert.equal(BRANCH_SUMMARY_SUFFIX, "</summary>");
		assert.deepEqual([...SUMMARY_ROLES], ["compactionSummary", "branchSummary"]);
	});

	it("isHoistHost and materializeSummaryHost handle compactionSummary and branchSummary", () => {
		assert.equal(isHoistHost({ role: "user" }), true);
		assert.equal(isHoistHost({ role: "custom" }), true);
		assert.equal(isHoistHost({ role: "compactionSummary" }), true);
		assert.equal(isHoistHost({ role: "branchSummary" }), true);
		assert.equal(isHoistHost({ role: "system" }), false);
		assert.equal(isHoistHost({ role: "assistant" }), false);
		assert.equal(isHoistHost(null), false);

		const comp = materializeSummaryHost(makeCompactionSummary("alpha", 123));
		assert.deepEqual(comp, {
			role: "custom",
			customType: "compactionSummary",
			content: [{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}alpha${COMPACTION_SUMMARY_SUFFIX}` }],
			display: false,
			timestamp: 123,
		});

		const branch = materializeSummaryHost(makeBranchSummary("beta"));
		assert.deepEqual(branch, {
			role: "custom",
			customType: "branchSummary",
			content: [{ type: "text", text: `${BRANCH_SUMMARY_PREFIX}beta${BRANCH_SUMMARY_SUFFIX}` }],
			display: false,
			timestamp: 1700000001000,
		});

		const missingTs = materializeSummaryHost({ role: "compactionSummary", summary: "gamma" });
		assert.equal(missingTs.timestamp, 0);

		const zeroTs = materializeSummaryHost({ role: "branchSummary", summary: "delta", timestamp: 0 });
		assert.equal(zeroTs.timestamp, 0);

		for (const badSummary of ["", undefined, null, 123]) {
			const mat = materializeSummaryHost({ role: "compactionSummary", summary: badSummary, timestamp: 9 });
			assert.equal(mat.content[0].text, `${COMPACTION_SUMMARY_PREFIX}${COMPACTION_SUMMARY_SUFFIX}`);
			assert.equal(mat.timestamp, 9);
		}
	});

	it("attachHoistPrefix materializes summaries, rejects empty/multi-block/empty-part splices, and splices cleanly", () => {
		const rawSummary = makeCompactionSummary("body", 5);
		assert.equal(attachHoistPrefix(rawSummary, []), rawSummary);
		assert.equal(attachHoistPrefix(rawSummary, null), rawSummary);

		const prefix = [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "extra section" },
			{ type: "text", text: "</system_context>\n\n" },
		];
		const attached = attachHoistPrefix(rawSummary, prefix);
		assert.equal(attached.role, "custom");
		assert.equal(attached.customType, "compactionSummary");
		assert.deepEqual(attached.content, [
			...prefix,
			{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}body${COMPACTION_SUMMARY_SUFFIX}` },
		]);

		const secondPrefix = [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "second section" },
			{ type: "text", text: "</system_context>\n\n" },
		];
		const spliced = attachHoistPrefix(attached, secondPrefix);
		assert.deepEqual(spliced.content, [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "extra section" },
			{ type: "text", text: "second section" },
			{ type: "text", text: "</system_context>\n\n" },
			{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}body${COMPACTION_SUMMARY_SUFFIX}` },
		]);
		const openCount = spliced.content.filter((b) => b.text === "<system_context>").length;
		const closeCount = spliced.content.filter((b) => b.text === "</system_context>\n\n").length;
		assert.equal(openCount, 1);
		assert.equal(closeCount, 1);

		const multiBlockPrefix = [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "a" },
			{ type: "text", text: "</system_context>\n\n" },
			{ type: "text", text: "trailing" },
		];
		const multiBlockRes = attachHoistPrefix(attached, multiBlockPrefix);
		assert.deepEqual(multiBlockRes.content, [...multiBlockPrefix, ...attached.content]);

		const emptyPartPrefix = [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "" },
			{ type: "text", text: "</system_context>\n\n" },
		];
		const emptyPartRes = attachHoistPrefix(attached, emptyPartPrefix);
		assert.deepEqual(emptyPartRes.content, [...emptyPartPrefix, ...attached.content]);
	});

	it("canHoist and hoistSections pass effectiveRole='custom' to rewrite for summary hosts", () => {
		const messages = [
			makeSystem({ preamble: "keep", guide: "hoist me" }),
			makeCompactionSummary("summary text", 77),
		];
		assert.equal(canHoist(messages, 0), true);

		const seenRoles = [];
		const out = hoistSections(messages, {
			rewrite(text, role) {
				seenRoles.push([text, role]);
				return `[${role}] ${text}`;
			},
		});
		assert.ok(out);
		assert.deepEqual(seenRoles, [
			["hoist me", "custom"],
			["<system_context>", "custom"],
			["</system_context>\n\n", "custom"],
		]);
		assert.equal(out[1].role, "custom");
		assert.equal(out[1].customType, "compactionSummary");
		assert.equal(out[1].content[0].text, "[custom] <system_context>");
		assert.equal(out[1].content[1].text, "[custom] hoist me");
		assert.equal(out[1].content[2].text, "[custom] </system_context>\n\n");
	});
});

describe("pipeline hoist + summary integration (Section C / FR-7)", () => {
	it("hoists [system, compactionSummary] and [system, branchSummary] into role: 'custom' with exact wire format", () => {
		const { s, ctx } = makeHarness({ hoist: true });

		const compInput = [
			makeSystem({ preamble: "Preamble", guide: "<guide>\nUse tools\n</guide>" }),
			makeCompactionSummary("Step 1 done.", 100),
		];
		const compResult = handleContextWithSystem(s, { messages: compInput }, ctx);
		assert.ok(compResult?.messages);
		assert.equal(compResult.messages.length, 2);
		assert.deepEqual(compResult.messages[0].sections, { preamble: "Preamble" });
		assert.equal(compResult.messages[1].role, "custom");
		assert.equal(compResult.messages[1].customType, "compactionSummary");
		assert.equal(compResult.messages[1].display, false);
		assert.equal(compResult.messages[1].timestamp, 100);
		assert.deepEqual(compResult.messages[1].content, [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "<guide>\nUse tools\n</guide>" },
			{ type: "text", text: "</system_context>\n\n" },
			{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}Step 1 done.${COMPACTION_SUMMARY_SUFFIX}` },
		]);
		assert.ok(compResult.messages[1].content.at(-1).text.endsWith("\n</summary>"));

		const branchInput = [
			makeSystem({ preamble: "Preamble", guide: "<guide>\nUse tools\n</guide>" }),
			makeBranchSummary("Checked branch.", 200),
		];
		const branchResult = handleContextWithSystem(s, { messages: branchInput }, ctx);
		assert.ok(branchResult?.messages);
		assert.equal(branchResult.messages.length, 2);
		assert.equal(branchResult.messages[1].role, "custom");
		assert.equal(branchResult.messages[1].customType, "branchSummary");
		assert.equal(branchResult.messages[1].display, false);
		assert.equal(branchResult.messages[1].timestamp, 200);
		assert.deepEqual(branchResult.messages[1].content, [
			{ type: "text", text: "<system_context>" },
			{ type: "text", text: "<guide>\nUse tools\n</guide>" },
			{ type: "text", text: "</system_context>\n\n" },
			{ type: "text", text: `${BRANCH_SUMMARY_PREFIX}Checked branch.${BRANCH_SUMMARY_SUFFIX}` },
		]);
		assert.ok(!branchResult.messages[1].content.at(-1).text.endsWith("\n</summary>"));
		assert.ok(branchResult.messages[1].content.at(-1).text.endsWith("</summary>"));
	});

	it("keeps messages[0] and messages[1] byte-for-byte identical from Turn 1 to Turn 2", () => {
		const { s, ctx } = makeHarness({ hoist: true });
		const sys = makeSystem({ preamble: "Preamble", guide: "Guide body" });
		const comp = makeCompactionSummary("Summary content.", 42);

		const turn1 = handleContextWithSystem(s, { messages: [sys, comp] }, ctx);
		const turn2 = handleContextWithSystem(
			s,
			{
				messages: [
					sys,
					comp,
					{ role: "assistant", content: [{ type: "text", text: "Working on it." }] },
					{ role: "user", content: [{ type: "text", text: "Continue." }] },
				],
			},
			ctx,
		);

		assert.ok(turn1?.messages && turn2?.messages);
		assert.equal(JSON.stringify(turn2.messages[0]), JSON.stringify(turn1.messages[0]));
		assert.equal(JSON.stringify(turn2.messages[1]), JSON.stringify(turn1.messages[1]));
	});

	it("scrubs hoisted sections without scrubbing summary body under both scope: 'system' and scope: 'system+user'", () => {
		for (const scope of ["system", "system+user"]) {
			const parsedScrub = parseScrub(
				JSON.stringify({
					scope,
					rules: [{ match: "forbiddenword", action: "zw" }],
				}),
			);
			assert.equal(parsedScrub.error, undefined, parsedScrub.error);

			const { s, ctx } = makeHarness({ hoist: true, scrub: parsedScrub.spec });
			const messages = [
				makeSystem({
					preamble: "Preamble forbiddenword",
					tools: "Tools forbiddenword",
				}),
				makeCompactionSummary("Summary mentions forbiddenword verbatim.", 55),
				{ role: "assistant", content: [{ type: "text", text: "Ok." }] },
				{ role: "user", content: [{ type: "text", text: "User mentions forbiddenword." }] },
			];

			const res = handleContextWithSystem(s, { messages }, ctx);
			assert.ok(res?.messages);

			// Preamble in system message is scrubbed
			assert.ok(!res.messages[0].sections.preamble.includes("forbiddenword"));
			// Hoisted section in materialized custom message is scrubbed under BOTH scopes
			assert.ok(!res.messages[1].content[1].text.includes("forbiddenword"));
			// Summary body stays unscrubbed
			assert.ok(res.messages[1].content[3].text.includes("Summary mentions forbiddenword verbatim."));
			// User message is scrubbed only under system+user
			if (scope === "system") {
				assert.ok(res.messages[3].content[0].text.includes("forbiddenword"));
			} else {
				assert.ok(!res.messages[3].content[0].text.includes("forbiddenword"));
			}
		}
	});

	it("sections + hoist remains idempotent on second pass (alignedWithInput)", () => {
		const parsedSections = parseSections(
			JSON.stringify({
				sections: {
					preamble: { op: "append", text: "Extra preamble" },
					guide: { op: "set", text: "Follow guide" },
				},
			}),
		);
		assert.equal(parsedSections.error, undefined, parsedSections.error);

		const parsedScrub = parseScrub(
			JSON.stringify({
				scope: "system+user",
				rules: [{ match: "guide", action: "zw" }],
			}),
		);
		assert.equal(parsedScrub.error, undefined, parsedScrub.error);

		for (const scrub of [null, parsedScrub.spec]) {
			const { s, ctx } = makeHarness({
				hoist: true,
				sections: parsedSections.spec,
				scrub,
			});
			const input = [
				makeSystem({ preamble: "Base preamble" }),
				makeCompactionSummary("Compacted context.", 99),
			];

			const pass1 = handleContextWithSystem(s, { messages: input }, ctx);
			assert.ok(pass1?.messages);
			assert.equal(pass1.messages[1].role, "custom");

			const pass2 = handleContextWithSystem(s, { messages: pass1.messages }, ctx);
			assert.equal(pass2, undefined);
		}
	});

	it("rescues withheld heldHoistPrefix onto compactionSummary/branchSummary without nesting <system_context>", () => {
		const parsedTurns = parseTurns(
			[
				"- user: Run check",
				"- assistant:",
				"    call:",
				"      name: bash",
				"      arguments:",
				"        command: echo hi",
				"- result: hi",
			].join("\n"),
		);
		assert.equal(parsedTurns.error, undefined, parsedTurns.error);

		for (const summaryMsg of [
			makeCompactionSummary("Compacted state.", 10),
			makeBranchSummary("Branched state.", 20),
		]) {
			const { s, ctx, setActiveTools } = makeHarness({
				hoist: "before",
				turns: parsedTurns.specs,
				activeTools: ["read", "bash"],
			});

			const turn1 = handleContextWithSystem(
				s,
				{
					messages: [
						makeSystem({ preamble: "Keep", guide: "<guide>\nSeeded guide\n</guide>" }),
						summaryMsg,
					],
				},
				ctx,
			);
			assert.ok(turn1?.messages);
			assert.equal(turn1.messages.length, 5);
			assert.equal(turn1.messages[1].role, "user");
			assert.equal(turn1.messages[1].content[0].text, "<system_context>");
			assert.equal(turn1.messages[4].role, summaryMsg.role);

			// Now disable bash so the held fabricated turns are withheld on Turn 2
			setActiveTools(["read"]);
			const turn2 = handleContextWithSystem(s, { messages: turn1.messages }, ctx);
			assert.ok(turn2?.messages);
			assert.equal(turn2.messages.length, 2);
			assert.equal(turn2.messages[1].role, "custom");
			assert.equal(turn2.messages[1].customType, summaryMsg.role);
			assert.equal(turn2.messages[1].content[0].text, "<system_context>");
			assert.equal(turn2.messages[1].content[1].text, "<guide>\nSeeded guide\n</guide>");
			assert.equal(turn2.messages[1].content[2].text, "</system_context>\n\n");
			assert.ok(turn2.messages[1].content[3].text.includes(summaryMsg.summary));

			// Verify non-nesting when rescuing heldHoistPrefix onto a host that already has <system_context>
			const alreadyHoistedHost = {
				role: "custom",
				customType: summaryMsg.role,
				content: [
					{ type: "text", text: "<system_context>" },
					{ type: "text", text: "<existing>\nAlready here\n</existing>" },
					{ type: "text", text: "</system_context>\n\n" },
					{ type: "text", text: "Existing summary" },
				],
				display: false,
				timestamp: summaryMsg.timestamp,
			};
			const turnWithExisting = handleContextWithSystem(
				s,
				{
					messages: [
						turn1.messages[0],
						turn1.messages[1],
						turn1.messages[2],
						turn1.messages[3],
						alreadyHoistedHost,
					],
				},
				ctx,
			);
			assert.ok(turnWithExisting?.messages);
			const host = turnWithExisting.messages[1];
			assert.equal(host.content.filter((b) => b.text === "<system_context>").length, 1);
			assert.equal(host.content.filter((b) => b.text.startsWith("</system_context>")).length, 1);
			assert.deepEqual(
				host.content.map((b) => b.text),
				[
					"<system_context>",
					"<existing>\nAlready here\n</existing>",
					"<guide>\nSeeded guide\n</guide>",
					"</system_context>\n\n",
					"Existing summary",
				],
			);
		}
	});

	it("hoist: false with turns leaves compactionSummary role and position unchanged", () => {
		const parsedTurns = parseTurns(
			[
				"- user: Ping",
				"- assistant: Pong",
			].join("\n"),
		);
		assert.equal(parsedTurns.error, undefined, parsedTurns.error);

		const { s, ctx } = makeHarness({
			hoist: false,
			turns: parsedTurns.specs,
		});
		const sys = makeSystem({ preamble: "Keep", guide: "Should stay in sections" });
		const comp = makeCompactionSummary("Unchanged summary.", 333);

		const res = handleContextWithSystem(s, { messages: [sys, comp] }, ctx);
		assert.ok(res?.messages);
		assert.equal(res.messages.length, 4);
		assert.equal(res.messages[0].sections.guide, "Should stay in sections");
		assert.equal(res.messages[1].role, "user");
		assert.equal(res.messages[2].role, "assistant");
		assert.deepEqual(res.messages[3], comp);
	});

	it("hoist: 'after' with turns targets compactionSummary after seeded turns and stays Turn 1->Turn 2 prefix-stable", () => {
		const parsedTurns = parseTurns(
			[
				"- user: Seed",
				"- assistant: Ready",
			].join("\n"),
		);
		assert.equal(parsedTurns.error, undefined, parsedTurns.error);

		const { s, ctx } = makeHarness({
			hoist: "after",
			turns: parsedTurns.specs,
		});
		const sys = makeSystem({ preamble: "Keep", guide: "After-turns guide" });
		const comp = makeCompactionSummary("Summary after seed.", 444);

		const turn1 = handleContextWithSystem(s, { messages: [sys, comp] }, ctx);
		assert.ok(turn1?.messages);
		assert.equal(turn1.messages.length, 4);
		assert.equal(turn1.messages[1].role, "user");
		assert.equal(turn1.messages[2].role, "assistant");
		assert.equal(turn1.messages[3].role, "custom");
		assert.equal(turn1.messages[3].customType, "compactionSummary");
		assert.equal(turn1.messages[3].content[1].text, "After-turns guide");

		const turn2 = handleContextWithSystem(
			s,
			{
				messages: [
					sys,
					turn1.messages[1],
					turn1.messages[2],
					comp,
					{ role: "assistant", content: [{ type: "text", text: "Reply" }] },
					{ role: "user", content: [{ type: "text", text: "Next" }] },
				],
			},
			ctx,
		);
		assert.ok(turn2?.messages);
		for (let i = 0; i < 4; i++) {
			assert.equal(JSON.stringify(turn2.messages[i]), JSON.stringify(turn1.messages[i]));
		}

		// Real request-time Turn 2 where raw transcript has [sys, comp, assistant, user] (no pre-injected turns)
		const realTurn2 = handleContextWithSystem(
			s,
			{
				messages: [
					sys,
					comp,
					{ role: "assistant", content: [{ type: "text", text: "Reply" }] },
					{ role: "user", content: [{ type: "text", text: "Next" }] },
				],
			},
			ctx,
		);
		assert.ok(realTurn2?.messages);
		assert.equal(realTurn2.messages.length, 6);
		for (let i = 0; i < 4; i++) {
			assert.equal(JSON.stringify(realTurn2.messages[i]), JSON.stringify(turn1.messages[i]));
		}
	});

	it("resets fabricatedAt/fabricatedSkip when heldBlock is withheld under hoist: 'after'", () => {
		const parsedTurns = parseTurns(
			[
				"- user: Run check",
				"- assistant:",
				"    call:",
				"      name: bash",
				"      arguments:",
				"        command: echo hi",
				"- result: hi",
			].join("\n"),
		);
		assert.equal(parsedTurns.error, undefined, parsedTurns.error);

		const { s, ctx, setActiveTools } = makeHarness({
			hoist: "after",
			turns: parsedTurns.specs,
			activeTools: ["read", "bash"],
		});
		const sys = makeSystem({ preamble: "Keep", guide: "After guide" });
		const comp = makeCompactionSummary("Summary body.", 500);
		const turn1 = handleContextWithSystem(s, { messages: [sys, comp] }, ctx);
		assert.ok(turn1?.messages);
		assert.equal(turn1.messages[4].role, "custom");

		// Simulate Turn 2 with pre-injected heldBlock (e.g. from hoist: "before" switch or prior pass) where bash is removed
		setActiveTools(["read"]);
		const heldWithPrefix = [
			{
				...turn1.messages[1],
				content: [
					{ type: "text", text: "<system_context>" },
					{ type: "text", text: "Prior held guide" },
					{ type: "text", text: "</system_context>\n\n" },
					...turn1.messages[1].content,
				],
			},
			turn1.messages[2],
			turn1.messages[3],
		];
		const withheldOut = handleContextWithSystem(
			s,
			{
				messages: [
					makeSystem({ preamble: "Keep", extra: "Extra guide" }),
					...heldWithPrefix,
					comp,
					{ role: "user", content: [{ type: "text", text: "Real turn" }] },
				],
			},
			ctx,
		);
		assert.ok(withheldOut?.messages);
		assert.equal(withheldOut.messages.length, 3);
		assert.equal(withheldOut.messages[1].role, "custom");
		assert.equal(withheldOut.messages[1].customType, "compactionSummary");
		assert.deepEqual(
			withheldOut.messages[1].content.map((b) => b.text),
			[
				"<system_context>",
				"Prior held guide",
				"Extra guide",
				"</system_context>\n\n",
				`${COMPACTION_SUMMARY_PREFIX}Summary body.${COMPACTION_SUMMARY_SUFFIX}`,
			],
		);
	});

	it("withheld rescue handles missing hoist host with applySections and scrub under both scopes", () => {
		const parsedTurns = parseTurns(
			[
				"- user: Run check",
				"- assistant:",
				"    call:",
				"      name: bash",
				"      arguments:",
				"        command: echo hi",
				"- result: hi",
			].join("\n"),
		);
		assert.equal(parsedTurns.error, undefined, parsedTurns.error);

		const parsedSections = parseSections(
			JSON.stringify({
				sections: {
					guide: { op: "set", text: "Set guide" },
				},
			}),
		);
		assert.equal(parsedSections.error, undefined, parsedSections.error);

		// Case A: no hoist host remains after heldBlock is withheld -> applySections must not treat heldHoistPrefix as delivered
		{
			const { s, ctx, setActiveTools } = makeHarness({
				hoist: "before",
				sections: parsedSections.spec,
				turns: parsedTurns.specs,
				activeTools: ["read", "bash"],
			});
			const turn1 = handleContextWithSystem(
				s,
				{ messages: [makeSystem({ preamble: "Keep" }), makeCompactionSummary("Summary", 1)] },
				ctx,
			);
			assert.ok(turn1?.messages);

			setActiveTools(["read"]);
			const noHostWithheld = handleContextWithSystem(
				s,
				{ messages: [turn1.messages[0], turn1.messages[1], turn1.messages[2], turn1.messages[3]] },
				ctx,
			);
			assert.ok(noHostWithheld?.messages);
			assert.equal(noHostWithheld.messages.length, 1);
			assert.equal(noHostWithheld.messages[0].sections.guide, "<guide>\nSet guide\n</guide>");
		}

		// Case B: withheld rescue with scrub (both system and system+user, including a rule matching system_context)
		for (const scope of ["system", "system+user"]) {
			const parsedScrub = parseScrub(
				JSON.stringify({
					scope,
					rules: [
						{ match: "forbiddenword", action: "zw" },
						{ match: "system_context", action: "first" },
					],
				}),
			);
			assert.equal(parsedScrub.error, undefined, parsedScrub.error);

			const { s, ctx, setActiveTools } = makeHarness({
				hoist: "before",
				scrub: parsedScrub.spec,
				turns: parsedTurns.specs,
				activeTools: ["read", "bash"],
			});

			const turn1 = handleContextWithSystem(
				s,
				{
					messages: [
						makeSystem({ preamble: "Keep", guide: "Use forbiddenword" }),
						makeCompactionSummary("Summary mentions forbiddenword verbatim.", 70),
					],
				},
				ctx,
			);
			assert.ok(turn1?.messages);
			assert.equal(turn1.messages[1].role, "user");

			setActiveTools(["read"]);
			const turn2 = handleContextWithSystem(s, { messages: turn1.messages }, ctx);
			assert.ok(turn2?.messages);
			assert.equal(turn2.messages.length, 2);
			assert.equal(turn2.messages[1].role, "custom");
			assert.ok(!turn2.messages[1].content[1].text.includes("forbiddenword"));
			assert.ok(turn2.messages[1].content[3].text.includes("Summary mentions forbiddenword verbatim."));
			if (scope === "system") {
				// On turn1 user message, scope: "system" rewrote <system_context> via hoistRewrite; turn2 preserves it
				assert.notEqual(turn2.messages[1].content[0].text, "<system_context>");
			} else {
				// On turn2 with extra section on custom host, hoistSections also rewrites OPEN_TAG/CLOSE_TAG consistently
				const extraTurn = handleContextWithSystem(
					s,
					{
						messages: [
							makeSystem({ preamble: "Keep", extra: "Extra forbiddenword" }),
							turn1.messages[1],
							turn1.messages[2],
							turn1.messages[3],
							makeCompactionSummary("Summary mentions forbiddenword verbatim.", 71),
						],
					},
					ctx,
				);
				assert.ok(extraTurn?.messages);
				const host = extraTurn.messages[1];
				assert.equal(host.role, "custom");
				assert.notEqual(host.content[0].text, "<system_context>");
				assert.ok(!host.content[1].text.includes("forbiddenword"));
				assert.ok(!host.content[2].text.includes("forbiddenword"));
				assert.ok(host.content[4].text.includes("Summary mentions forbiddenword verbatim."));
			}
		}
	});

	it("preserves beat markers and promotes late leading system before compactionSummary", () => {
		const assistant = { role: "assistant", content: [{ type: "text", text: "Done." }] };
		const comp = makeCompactionSummary("Compacted.", 88);
		const sys = makeSystem({ preamble: "Keep", guide: "Beat guide" });

		const hoistOff = makeHarness({ hoist: false, beat: true });
		const offRes = handleContextWithSystem(hoistOff.s, { messages: [sys, comp, assistant] }, hoistOff.ctx);
		assert.ok(offRes?.messages);
		assert.equal(offRes.messages[2].content[0].text, "Done.\n[turn 2]");

		const hoistOn = makeHarness({ hoist: true, beat: true });
		const onRes = handleContextWithSystem(hoistOn.s, { messages: [sys, comp, assistant] }, hoistOn.ctx);
		assert.ok(onRes?.messages);
		assert.equal(onRes.messages[1].role, "custom");
		assert.equal(onRes.messages[2].content[0].text, "Done.\n[turn 2]");

		// Late leading system after compactionSummary promotes system to index 0
		const lateRes = handleContextWithSystem(hoistOn.s, { messages: [comp, sys, assistant] }, hoistOn.ctx);
		assert.ok(lateRes?.messages);
		assert.equal(lateRes.messages[0].role, "system");
		assert.equal(lateRes.messages[1].role, "custom");
		assert.equal(lateRes.messages[1].customType, "compactionSummary");
		assert.equal(lateRes.messages[1].content[1].text, "Beat guide");
		assert.equal(lateRes.messages[2].content[0].text, "Done.\n[turn 2]");
	});
});
