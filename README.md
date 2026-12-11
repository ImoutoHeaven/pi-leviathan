# pi-leviathan

A Pi extension that composes the outbound request per model. Fourteen slots each own one part of that
request, a config file maps provider and model patterns to slot values, and every slot defaults to
`false`. An install with no config file sends requests exactly as Pi builds them.

## Install

```bash
npm install --no-audit --no-fund
pi install /path/to/pi-leviathan
```

`pi install` records the repository path in Pi's `settings.json` and loads the files in place,
without copying or building them. `pi -e ./index.ts` loads the extension for a single run. `yaml` is
needed for `turns` and for the shipped `scrub.yml`, `gate.yml`, `prune.yml` and `sections.yml`; JSON
rule files parse without it.

## Configure

The session reads `$PI_LEVIATHAN_CONFIG` when set, falling back to `leviathan.json` in Pi's agent
directory (`$PI_CODING_AGENT_DIR`, or `~/.pi/agent`). Start from `leviathan.example.json`:

```json
{
	"default": {
		"persona": false,
		"gate": false,
		"turns": false,
		"forge": false,
		"cot": "text:think",
		"transcribe": false,
		"beat": false,
		"scrub": false,
		"cotprompt": false,
		"hoist": false,
		"prune": false,
		"sections": false,
		"emit": false,
		"emitprompt": false
	},
	"inherit": "keyed",
	"rules": [
		{
			"provider": "CLIProxy-Chat",
			"model": "deepseek-*",
			"persona": true,
			"gate": true,
			"turns": true,
			"forge": true,
			"transcribe": true,
			"beat": true,
			"scrub": true,
			"cotprompt": true,
			"hoist": true
		},
		{
			"provider": "deepseek",
			"persona": true,
			"gate": true
		},
		{
			"model": "*deepseek*",
			"persona": true,
			"forge": true,
			"cot": "text:analysis"
		},
		{
			"model": "*claude*",
			"forge": true,
			"cot": "toolcall:think"
		}
	]
}
```

A file takes three keys: `default` (a slot record), `inherit` (child-process scope), and `rules`.
Each rule adds optional `provider` and `model` patterns to a slot record, and the first rule whose
patterns both match supplies the values. Omitted fields match anything, `*` matches any character
sequence, patterns without `*` match exact strings, and matching ignores case. One invalid value or
unknown key rejects the whole file, reports once, and falls back to the built-in record.

Slots resolve one at a time, so a rule that sets only `gate` leaves the other thirteen to `default`:

```
session  ->  first matching rule  ->  file default  ->  built-in record
```

## Slots

| Slot | Values | Effect |
|---|---|---|
| `persona` | `false`, `true`, path | Prepends text to the leading system message. `true` uses the shipped `prompt.md`; other relative paths resolve against the config file's directory |
| `gate` | `false`, `true`, path | Declares the `ask_authorize_gate` tool while enabled. `true` uses the shipped `gate.yml` |
| `turns` | `false`, `true`, path | Places a fixed turn sequence ahead of the first real user message. `true` uses the shipped `turn0.yml` |
| `forge` | `false`, `true` | Carries readable reasoning across a model switch, in the form `cot` names |
| `cot` | `text:<tag>`, `toolcall:<name>` | Sets the reasoning format. `text:<think>` and `text:think` are the same tag |
| `transcribe` | `false`, `true`, `"strict"` | Rewrites reasoning as plaintext fences and clears `thinking` blocks, signatures and model stamps |
| `beat` | `false`, `true` | Appends `[turn <position>]` to replies that carry visible text |
| `scrub` | `false`, `true`, path | Applies ordered substitution rules to the outbound request. `true` uses the shipped `scrub.yml` |
| `cotprompt` | `false`, `true` | States the reasoning format in the system prompt |
| `hoist` | `false`, `true`, `"before"`, `"after"` | Lays the prompt sections out in the first turn instead of the head |
| `prune` | `false`, `true`, path | Withdraws matched tools from the active loadout |
| `sections` | `false`, `true`, path | Removes, sets, prepends, or appends named prompt sections |
| `emit` | `false`, `true`, `text:<tag>` | Wraps visible reply text in `<tag>...</tag>`. `true` means `text:output` |
| `emitprompt` | `false`, `true` | States the reply tag format in the system prompt |

## Request layout

`persona` writes into the leading system message's `content`. `sections` then edits named
`SystemMessage.sections` entries, and `hoist` moves every section except `preamble` into the first
`user`, `custom`, `compactionSummary`, or `branchSummary` turn (materializing summary turns into
`custom` messages post-compaction/branch-summary) as one text block per section between two
`<system_context>` blocks. The block never becomes a message of its own, so message indexes and `beat`
markers stay the same with `hoist` on or off. With `turns` also on, `true` and `"before"` attach the
block to the first seeded turn, and `"after"` skips it and attaches to the first real turn.

All three are request-time. Nothing is written to the session, each request is rebuilt from the
transcript, and a request whose system prompt another extension replaced with `forceSystemPrompt` is
left as that extension made it.

## Reasoning

`cot` decides how reasoning is written: a fence at the start of the first text block
(`text:<tag>`), or a `toolCall` carrying `{ "thought": ... }` with its result ahead of the message
(`toolcall:<name>`). `forge` refills reasoning that Pi drops from turns written by another model, and
`transcribe` promotes readable reasoning into plaintext fences while clearing signatures and model
stamps. `cotprompt` and `emitprompt` state the chosen forms in the system prompt.

`turns`, `forge` and `transcribe` share the format `cot` resolves, and every cot name declared in the
config is recognized when reading history back, so switching rules does not stack duplicate fences.

## Rules files

`turns` reads a YAML sequence of `user`, `assistant` and `result` items. It must start with `user`,
every `call` needs one `result` immediately after it, and the last item decides the conversational
state before the real message. The shipped `turn0.yml` is a working example.

`scrub` reads a file with a `scope` of `system` or `system+user` and an ordered `rules` array. A
rule names a literal `match` and one action: `zw`, `first`, `soft` and `cgj` place a zero-width or
combining mark inside the matched word, `replace` writes a fixed payload, `delimiter` inserts
delimiters between graphemes, and `prandom` runs an ordered `swap`/`typo`/`jitter`/`lost` pipeline.
Payloads are derived deterministically from the match, so the same input always produces the same
bytes. Optional `word: true` and `ignoreCase: true` narrow or widen a match. A rule file that fails
validation is reported once and leaves requests unchanged.

`sections` reads a `sections` map of `remove`, `set`, `prepend` or `append` operations, with
`{{cwd}}`, `{{context_files}}`, `{{model}}`, `{{provider}}` and `{{section:<name>}}` placeholders
available to `set`, `prepend` and `append`.

`prune` reads a `rules` array of case-insensitive globs over tool names with last-match-wins
semantics, where a `!` prefix keeps a tool. Extension-managed tools are never pruned, and disabling
the slot restores what it withdrew.

`gate` reads a file carrying the tool declaration, the category table and the ruling text. Each
category is declared `approve` or `decline`, a call is decided by the codes it submits, and a call
with no code or an undeclared code fails instead of ruling. Every ruling opens with a `GATE RECORD`
and ends with one `NEXT ACTION` line. A file with one bad entry is rejected whole, and the file is
plain data: replace it to change what the table says.

## Commands

| Command | Effect |
|---|---|
| `/leviathan` | Show every slot with its value and source layer, the active model, the config path and every file rule |
| `/leviathan <slot> on\|off\|<path>\|default` | Set a slot for this session; `default` clears the override, and file slots take a path |
| `/leviathan cot text:<tag>\|toolcall:<name>\|default` | Set the reasoning format |
| `/leviathan hoist on\|off\|before\|after\|default` | Choose the request layout |
| `/leviathan transcribe on\|off\|strict\|default` | Choose the reasoning rewrite |
| `/leviathan emit on\|off\|text:<tag>\|default` | Choose the reply tag |
| `/leviathan inherit keyed\|tree\|none` | Set child-process inheritance scope |
| `/leviathan remember` | Prepend this model's complete record to `leviathan.json` |
| `/leviathan reset` | Clear session overrides and resolve from the file again |

Session overrides last for the lifetime of the process, across `/new` and `/reload`. The extension
writes a disk file only when `remember` runs. The status footer lists active slots in a fixed order
with a glyph each, and a trailing `!` marks a slot that is on but did not reach the request.

## Files

`index.ts` wires the hooks and commands. `src/` holds one module per slot beside the shared parser,
pipeline and state modules, and `rules/` holds the shipped `prompt.md`, `turn0.yml`, `scrub.yml`,
`gate.yml`, `prune.yml` and `sections.yml`.

## Check

```bash
node check.mjs
```

The suite covers slot resolution, inheritance, request layout, reasoning rewrite purity, scrub
validation and inversion, rule-file parsing, gate rulings, footer rendering and prefix stability
across slot combinations.

## Attribution

`prompt.md` is a modified copy of `lib/default-prompt-inject.zh.md` from
[YuJunZhiXue/dsh-purge](https://github.com/YuJunZhiXue/dsh-purge), licensed under Apache-2.0. See
`NOTICE` and `LICENSE`.
