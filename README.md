# pi-leviathan

`pi-leviathan` configures nine independent per-model slots in Pi:

- `persona` prepends text to the system prompt
- `gate` declares the `ask_authorize_gate` tool
- `turns` splices a fabricated conversation ahead of the first non-system message
- `forge` restores reasoning Pi drops from foreign turns
- `cot` sets how chain-of-thought is formatted
- `transcribe` promotes reasoning into unsigned plaintext fences and removes `thinking` blocks
- `beat` stamps visible assistant replies with their position
- `scrub` rewrites the outbound prompt so a gateway reads different bytes
- `cotprompt` states the cot format in the system prompt

Each slot switches on or off independently. A model can run `forge` alone, or pair `persona` and `gate`
while leaving `turns` off. Every switch defaults to `false`, so installing the extension without a
config file leaves requests unchanged.

## Install

`pi install` records the repository path in Pi's `settings.json` and loads the files in place without
copying or building them. Install dependencies in the clone first so `turns` can load `yaml`:

```bash
npm install --no-audit --no-fund
pi install /path/to/pi-leviathan
```

`pi -e ./index.ts` loads the extension for a single run. `index.ts` resolves `prompt.md`, `config.js`,
`channel.js`, `cot.js`, `gate.js`, `turns.js`, `forge.js`, `scrub.js`, and `commands.ts` from its own
directory. If `yaml` is missing, `turns` is disabled and the remaining eight slots still work.

## Configure

The session reads `$PI_LEVIATHAN_CONFIG` when set, falling back to `leviathan.json` in Pi's agent
directory (`$PI_CODING_AGENT_DIR`, or `~/.pi/agent`). When no config file exists, the built-in record
applies with every switch off and `cot` set to `text:think`.

Start from `leviathan.example.json`:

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
		"cotprompt": false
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
			"cotprompt": true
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

A config file takes three keys: `default` (a slot record), `inherit` (child-process scope), and
`rules`. Each rule adds optional `provider` and `model` patterns to a slot record. Resolution selects
the first rule whose `provider` and `model` both match. Omitted fields match anything, `*` matches any
character sequence, patterns without `*` match exact strings, and matching ignores case.

One invalid value or unknown key rejects the entire file, reports the error once, and falls back to
the built-in record.

### The slots

| Slot | Values | Effect |
|---|---|---|
| `persona` | `false`, `true`, or a path | Prepends text to the leading system message. `true` selects the shipped `prompt.md`; other relative paths resolve against the config file's directory |
| `gate` | `false` or `true` | Activates `ask_authorize_gate` while enabled |
| `turns` | `false`, `true`, or a path | Splices a YAML turn sequence ahead of the first non-system message. `true` selects the shipped `turn0.yml` |
| `forge` | `false` or `true` | Controls whether `thinking` blocks on foreign turns (`!isSameModel`) are promoted across model switches |
| `cot` | `text:<tag>` or `toolcall:<name>` | Selects how writers format chain-of-thought. `text:<think>` and `text:think` name the same tag |
| `transcribe` | `false`, `true`, or `"strict"` | Rewrites turns into unsigned fences and removes all `thinking` blocks and signatures. `true` merges all readable `thinking` blocks with inline fences; `"strict"` keeps native plaintext `thinking` and inline fences while dropping encrypted `thinking` summaries |
| `beat` | `false` or `true` | Appends `[turn <position>]` to the last text block of assistant replies that carry visible text |
| `scrub` | `false`, `true`, or a path | Rewrites the matched strings in the outbound prompt. `true` selects the shipped `scrub.yml`, whose scope is the system prompt and user messages |
| `cotprompt` | `false` or `true` | Writes a plain-text format instruction for the cot form `cot` resolves to. It follows the persona when one is delivered and otherwise follows Pi's own preamble sentence, ahead of every wrapped section. Adds no section, tag or marker |

Each slot resolves independently down four layers and records which layer answered:

```
session  ->  the first matching rule  ->  the file's default  ->  the built-in record
```

A rule that sets only `gate` leaves the other eight slots to `default` and the built-in record, and
changing `default.forge` leaves every other slot untouched.

### forge

When a request targets a model different from the one that wrote an assistant turn, Pi drops that
turn's `thinking` block and deletes `toolCall.thoughtSignature`. `forge` uses Pi's exact
`(provider, api, model)` equality check from the destination model's record and writes readable
reasoning back into foreign turns in the format `cot` selects: fenced at the start of the first text
block, or inserted ahead of the turn as a tool call and result pair.

Each assistant turn has three cases:

- Same `(provider, api, model)` as the live model: Pi carries the native `thinking` block, so `forge`
  leaves the turn unchanged.
- Foreign model with readable `thinking` text not yet present in an existing fence or live cot tool
  call: `forge` merges all readable `thinking` blocks with any leading inline fence or live cot tool
  call into one trace and preserves the turn's original `(provider, api, model)` stamp so Pi strips the
  native `thinking` block on the wire. Foreign turns whose leading fence or preceding `cot_` pair
  already contains the full reasoning stay as they are.
- Foreign model whose `thinking` block is empty, encrypted, or marked redacted with no inline fence:
  `forge` writes nothing because an opaque signature is valid only to the model that produced it.

On selections Pi routes per request (`api: "pi-virtual"`), Pi picks the physical model after
extension hooks run. Enabling `forge` on a virtual selection promotes turns through `transcribe` and
strips historical `thinking` signatures so both same-model and cross-model routes receive one
plaintext trace without replaying native and fenced reasoning together.

Refilling happens only on the outgoing request and leaves the session file untouched. Because output
is a pure function of each message's persisted bytes, the live model triple, and `cot`, growing
conversations keep earlier positions byte identical inside the provider's prompt cache. Switching
models costs one cache miss on the transition request and stabilizes on the new prefix afterward. To
inspect serialized requests and provider responses directly, point a model's `baseUrl` at a local
HTTP reverse proxy that forwards over HTTPS.

### cot

`cot` sets how `turns`, `forge`, and `transcribe` format chain-of-thought per model:

- `text:<tag>` writes `<tag>`, the reasoning, and `</tag>` at the start of the assistant's first text
  block ahead of any reply. The cot and the reply share one block with identical bytes across
  providers.
- `toolcall:<name>` inserts a fabricated `toolCall` carrying `{ "thought": ... }` and its `OK`
  `toolResult` ahead of the assistant message. When the assistant message already carries a live call
  to `<name>` with a `thought` string, writers merge into that call's `thought` argument in place.

While `cot` is set to `toolcall:<name>` and `forge`, `transcribe`, or `turns` can emit a cot call,
the extension registers and activates that tool (unless a tool with that name already exists in Pi's
registry) so providers that check historical tool calls against declared tools accept the request. If
the host allowlist blocks activating `<name>`, writers fall back to `text:<name>` for that request. A
live call to the tool returns `OK`. Built-in Pi tool names, standard companion tools (`team`,
`subagent`, `checkpoint`, `history_*`, `get_context_remaining`), and `ask_authorize_gate` are
rejected as `toolcall` names.

Every cot name declared anywhere in `leviathan.json` travels with the resolved record so turns
carrying a fence or `cot_`-prefixed call under another rule's name are recognized without stacking
duplicate fences. Under `transcribe`, leading text fences under any configured tag name are
re-wrapped into the active `cot` format while existing `cot_` pairs retain their tool call in place.

### transcribe

`transcribe` promotes assistant turns, including turns written by the live model, into unsigned
plaintext fences in the format `cot` names and removes all `thinking` blocks, `textSignature` fields,
`thoughtSignature` fields, and model-affinity stamps so downstream serializers treat every historical
turn as clean plaintext history. Showing the model zero native reasoning blocks in its history
conditions subsequent turns to emit plaintext fences directly.

`transcribe` supports two active modes:

- `true`: merges all readable `thinking` blocks (both native plaintext `thinking` and encrypted
  `thinking` summaries) with any leading inline fence into one trace in block order.
- `"strict"`: retains native plaintext `thinking` blocks (such as `reasoning_content` fields and
  unencrypted reasoning text items) together with any leading inline fence or live cot tool call,
  while discarding encrypted or signed `thinking` summaries so third-person summary phrasing never
  enters the fence.

`forge` and `transcribe` compose orthogonally by turn ownership. `transcribe` always promotes
same-model turns (`isSameModel`) and strips all `thinking` blocks, signatures, and model-affinity
stamps across the outgoing history. On foreign turns (`!isSameModel`), `forge: false` drops foreign
`thinking` blocks and keeps only reasoning already present in a leading `text` fence or live cot tool
call, whereas `forge: true` promotes foreign `thinking` blocks according to the active `transcribe`
mode (`true` promotes all readable blocks, and `"strict"` promotes native plaintext `thinking` while
dropping encrypted summaries).

A text fence is recognized only when the first non-whitespace text block opens with `<tag>` for a
configured cot tag name (without attributes). Balanced `<tag>` and `</tag>` pairs delimit the fence
interior across text blocks; an unclosed opening fence counts as reasoning only when
`stopReason === "length"` truncated the response mid-thought. Configured tags inside the reasoning
interior are stripped in a single linear scan, while literal tag examples inside the visible reply or
code blocks remain untouched. Segments are deduplicated by exact equality and `\n\n`-delimited
paragraph containment without dropping substrings inside sentences.

The writers rebuild a turn in the order it arrived. Text before a tool call stays before it and text
after stays after, a fence may open in one block and close in a later one with calls in between, and
every block the writer does not own keeps its own bytes — a separate whitespace-only separator,
trailing spaces, and a signed empty carrier included. `beat` is the only slot that trims or replaces a
trailing `[turn <n>]` marker: with it on, the stamp on the turn it is about to re-stamp is taken off
before the writers run and written once afterwards; with it off a literal suffix is the message's own
text and passes through every writer unchanged.

The blank line after a fence is the writer's and nothing else is: it adds its own two newlines in
front of the reply and consumes exactly those two on the next pass. Every other leading shape — extra
blank lines, spaces, a tab, a CRLF — is the author's payload and stays visible on both sides of the
join, so a composed turn is a fixed point.

`transcribe` modifies only the outgoing request; turning it off restores the persisted native blocks
and signatures.

### beat

`beat` appends `[turn <position>]` to the last text block of every assistant reply that carries
visible text. Tool-only steps and fabricated `cotPair` call messages have no text blocks and are left
untouched. Keeping the marker inside the assistant turn avoids mid-conversation system messages,
which several providers fold into the system head and invalidate the prompt prefix cache. The number
is the message's transcript index prior to `turns` splicing, so appending turns leaves earlier
markers unchanged, and existing trailing markers are replaced idempotently.

### scrub

`scrub` rewrites the outbound prompt before it leaves. A gateway that pattern-matches a system prompt
can answer with a fabricated quota error instead of a model reply, and the only thing that changes its
mind is the bytes it reads. The rule file names the strings to change and the action for each one, so a
trigger the gateway recognises does not travel as itself while the model still reads the sentence it
expects.

Every rewrite is computed on the outbound message array and never written back. The transcript keeps
the original text, so each turn recomputes the same bytes from the same input, and the prompt prefix a
provider caches does not move when nothing else changed.

#### Scope

`scope` is a property of the file, and it takes two values:

- `system` rewrites the whole system prompt: the head text, every section beside it, and the persona
  text at its head.
- `system+user` adds user messages, which is where a fabricated turn lands. The shipped `scrub.yml`
  uses this scope.

Assistant messages, tool results and `thinking` blocks are never touched. A rewritten block loses the
signature a cross-model replay depends on, and a rewritten assistant turn would put the marker in the
model's own history on every later request.

#### Actions

| Action | Effect |
|---|---|
| `zw` | Puts U+200B after every word gap, keeping the gap |
| `first` | Puts U+200B after the first rune of the match |
| `soft` | Puts U+00AD inside each word long enough to hold one |
| `cgj` | Puts U+034F after the first rune of each word |
| `replace` | Swaps the match for the rule's `text`, inside a U+2060 frame |

Four actions insert an invisible marker and leave every other character of the match alone. A marker
lands against a word: `zw` puts it after the gap it found, and `first`, `soft` and `cgj` put it inside
a word. A marker with whitespace on both sides would be a token of its own, so a rule that could only
produce one is refused, and so is one the action cannot mark at all, such as `first` on a one-rune
match or `soft` on a word of four runes or fewer.

`replace` is the action that changes the words, and it is the one that needs a frame. A replacement
shares no character with the source, so nothing in the output says which word it came from, and a
second pass would have no way to tell a replacement from text the prompt contained. The output
therefore travels as `U+2060` + `text` + `U+2060 U+200B`:

```
NSFW_CSAM  ->  U+2060 NSWF_CASM U+2060 U+200B
```

U+2060 is the word joiner. It is default-ignorable, so it does not change how a tokenizer divides the
text, and it has no glyph, so a reader sees the new word. The trailing U+200B is what makes the frame
unambiguous: while an unknown joiner stays literal, an untagged pair cannot tell its own closer from a
stray byte, and two sources around a replacement would encode to the same bytes. The frame goes around
the whole match including its whitespace, which is what lets the reverse table in the file name the
exact string to put back.

A frame is the file's own work only in the exact shape and spelling its rule produces. One the current
file does not name is not a frame at all: its delimiter bytes, joiners and closer included, stay where
they sit, and its body is scanned as plain text — so a current rule that matches inside that body still
rewrites it. Editing a replacement text therefore orphans what an earlier version wrote: the
delimiters survive and the body is ordinary text from then on. The same is true of an unpaired joiner, a
frame around a body holding another joiner, and any older pair shape.
A rule file that fails to parse is reported once in the session and leaves every request unmodified,
and the footer carries a trailing `!` while the slot is on without doing its work.

A swap fires only on the spelling its rule wrote. A case-insensitive hit would leave the reverse table
holding a replacement whose source spelling it cannot name, so mapping the frame back would return a
word the file never wrote. The four marker actions fire on any spelling, keep the letters they found,
and their output is recognised as their own in every case they can produce: `ALPHA BETA` under a `zw`
rule for `alpha beta` is one atomic span, so a rule matching `beta` never rewrites into it.

Identity is forward, never an inverse. Recognising what this file wrote compares the exact bytes of the
raw rendering or of that rendering under the current rewrite; it never rebuilds a source through the
reverse table, because with authored partial markers `S(R(x))` need not return `x`. The reverse
table is used in two narrow places: the gate maps a complete current frame back to the code a model
echoed, and a persona witness may decode one current atom that consumed the join while leaving the
rest of the encoded tail in place. Fields the rewrite never touches are compared exactly, so a marker
that landed on an assistant turn, a tool result, a call's arguments, an id, a tool name or a signature
block is visible instead of being normalized away.

#### What the rule file refuses

A file that fails any of these is rejected whole, reported once, and leaves requests unchanged. The
alternative is a table that silently drops what it cannot read and rewrites text nobody asked it to.

- An action outside the five above, or `drop`. Emptying a match lets the words on either side meet,
  and nothing puts them back.
- A `replace` rule with no `text`, or an empty one.
- A `text` carrying one of the three markers U+200B, U+00AD or U+034F, or a U+2060. A replacement
  frame's body holds neither, which is what keeps a complete current frame recognisable and reversible.
- A `text` containing a match from the same file. The replacement would be rewritten again on the next
  pass.
- Two rules naming the same `text`. The reverse table holds one entry per replacement, and two sources
  for one entry would make mapping a frame back a guess.
- Two rules matching the same text in different case. Matching ignores case through Unicode folding,
  so `Scope` and `\u017fCOPE` are one match and the later rule would quietly disappear.
- A key outside the file's two, `scope` and `rules`, or a `scope` outside the two values above.

#### The gate after a rewrite

A code the model reads through a rewrite still reaches `ask_authorize_gate` as itself. `fields` is open
at the tool schema, and normalization happens at the tool boundary and again inside the gate: markers a
rule writes come off a code, so `N` + U+200B + `SFW` rules exactly as `NSFW` does, and a complete
current replacement frame maps back through the reverse table to the field it replaced, in whatever
case the model echoed it. A U+2060 outside a complete frame is reserved syntax, so it stays in the code
and the call fails the closed set instead of being cleaned into a category nobody named. Without that,
a gate would reject the enum it just showed the model.

#### The shipped file

`scrub.yml` covers the stock identity sentence, the category names the gate offers, the Chinese words a
risk filter reads as a category, and the English prose in the system prompt that names one. Every rule
in it obfuscates, so a persona's own wording arrives intact. A `replace` rule is for a file that wants
different words on the wire, and swapping an identity sentence changes how the persona reads at the
gateway, which is why the shipped file keeps to markers.

### inherit

`inherit` sets what session overrides pass to child Pi processes: `keyed` (the same model only),
`tree` (every model in this process and its descendants), or `none` (nothing exported, and inherited
values ignored). The effective scope is the session's own setting, falling back to the file's, and it
is a property of the answer rather than of a model: it says what a child may take from this process
even on a model the answer's slots do not govern. An inherited value therefore carries the scope its
own session chose, and that scope decides whether the child takes it: a parent session that set
`tree` or `keyed` hands its answer down even where this config says `none`, and a parent that chose
`none` hands nothing down.

## Precedence

```
session slot  >  config rule  >  config default  >  built-in record
```

Session overrides last for the lifetime of the process across `/new` and `/reload` until
`/leviathan reset`. This extension writes a disk file only when `/leviathan remember` runs; the
native host's own session and tool-loadout persistence is its own. Each loaded extension
instance keeps its own session answer, decision, delivery state, and gate activation, so multiple
sessions in one process stay isolated while newly created instances read the process-level answer.
Switching models retains stored session slots without applying them until the next command re-keys
the answer to the active model. Under `tree`, the first command creates one shared answer for every
model in the process tree.

## Commands

| Command | Effect |
|---|---|
| `/leviathan` | Show every slot with its value and source layer, active model, config path, inherited value, and all file rules (including rules shadowed by earlier matches) |
| `/leviathan persona on\|off\|<path>\|default` | Use `prompt.md`, a custom path, or nothing; `default` clears the session override |
| `/leviathan gate on\|off\|default` | Activate or withdraw `ask_authorize_gate` |
| `/leviathan turns on\|off\|<path>\|default` | Splice `turn0.yml`, a custom YAML file, or nothing |
| `/leviathan forge on\|off\|default` | Refill foreign cots, or leave off |
| `/leviathan cot <form>:<name>\|default` | Set the cot format |
| `/leviathan transcribe on\|off\|strict\|default` | Promote all readable reasoning (`on`), plaintext and inline fences without summaries (`strict`), or leave native blocks (`off`) |
| `/leviathan beat on\|off\|default` | Stamp visible assistant replies with `[turn <position>]` |
| `/leviathan scrub on\|off\|<path>\|default` | Rewrite with `scrub.yml`, a custom rule file, or nothing |
| `/leviathan cotprompt on\|off\|default` | State the cot format in the system prompt, or leave it out |
| `/leviathan inherit keyed\|tree\|none` | Set child-process inheritance scope |
| `/leviathan remember` | Prepend this model's complete nine-slot record to `leviathan.json` and apply it |
| `/leviathan reset` | Clear session overrides and resolve from `leviathan.json` again |

A path typed here may be wrapped in one pair of quotes, so `/leviathan persona "a b.md"` and
`/leviathan turns "C:\dir\t.yml"` name the path they quote. One layer comes off before the path is
resolved: a relative one from the launch directory, an absolute one as written, with backslashes kept.
A quote that does not close, or that closes before the value ends, is a refused command and the slot
keeps what it had. A path written in `leviathan.json` is literal, so a quote there is part of the name.

`remember` writes all nine slots, including `false` values, as one rule at the front of `rules`
ahead of any wildcards that would shadow it. Session `on` values for `persona`, `turns` and `scrub`
are written as `true`, and relative file paths stay relative so the rule remains portable across
machines. Running `remember` clears memorized session slot overrides and leaves the file byte
identical on a repeat call.

The status footer shows active switches in a fixed order: 🎭 `persona`, 🛡️ `gate`, 💬 `turns`,
⚒️ `forge`, 📝 `transcribe`, 🕑 `beat`, 🪒 `scrub`, 📐 `cotprompt`. `Leviathan 🎭🛡️💬⚒️📝🕑🪒📐`
indicates all eight are active, `Leviathan ⚒️` indicates `forge` alone, and `Leviathan` indicates all
switches are off. A
trailing `!` marks a slot that is on but did not do its work: a `persona` or `turns` file that was
missing, invalid or never reached the request (a called tool blocked by the session allowlist, a
transcript with no valid target, another extension forcing the system prompt), a `cotprompt` that
reached no system prompt, or a `scrub` rule file
that failed to parse.

## Subagents

Parent Pi sessions pass overrides to child Pi processes through the `PI_LEVIATHAN` environment
variable.

The payload is JSON, such as `{"k":"[\"CLIProxy-Chat\",\"glm-5.3\"]","p":1234,"i":"keyed"}`, plus `"s"` when the
session set slot values (for example `"s":{"persona":"/abs/alt.md","turns":false,"forge":true,"transcribe":"strict"}`).
`k` is the model key or `*` and `p` is the publisher PID. `i` is the scope the session resolved
(`keyed`, `tree` or `none`), which the child needs because its own file may say something else. `s`
holds only the slots the session set, so every slot resolves on the child from its own layers; a scope
the session typed itself is in `s.inherit` and agrees with `i`. `k` is a JSON array of provider and id,
because a joined spelling cannot say where one component ends: `["a/b","c"]` and `["a","b/c"]` are two
models. A payload with no `i`, an `s.inherit` that disagrees with it, or a malformed `s` is rejected
whole, and the child resolves from `leviathan.json`. A child accepts the variable only when `p` matches
`process.ppid` or `process.pid`, re-publishes it under its own PID for grandchildren, and narrows `*` to
its own model key when the effective scope is `keyed`. Values from unrelated processes or manual shell
exports are discarded.

Spawners that construct a clean environment or insert an intermediate shell change the parent PID and
cut the channel, so the child resolves from `leviathan.json`. In multi-session SDK hosts sharing one
OS process, the most recent session to set a slot writes `process.env.PI_LEVIATHAN` for subsequently
spawned children.

## How the persona reaches the request

The `context_with_system` guard prepends raw `persona` text directly to the leading system message's
`content` ahead of all `<section>` blocks without a section wrapper tag. Pi renders that content
first, followed by tools, rules, docs, project context, skills, working directory, and MCP servers.

The leading system message is the first `system` entry in the transcript. If an entry such as a
`!command`'s `bashExecution` precedes Pi's run prompt patch, the guard moves that first system
message to index `0`, where Pi reads the system prompt. A request that delivers `persona` or a
fabricated block moves it before `beat` numbers the history, so the turn count is the same on the
next pass. If the transcript has no system message or its leading system message holds unsupported
block types, the guard leaves the transcript unchanged and reports the loss.

While `persona` text is delivered, the guard strips Pi's stock identity sentence from the `preamble`
section of every system message so it does not contradict the persona. Matching is exact string
equality against the sentence the current host writes; a release that rewords it fails the check's
drift guard rather than passing quietly. Edited or custom preambles stay intact, and setting `persona`
to `false` restores the stock preamble on the next request.

Decisions are computed once per run and reused until the model key or session overrides change.
Steady conversations read no files per turn and send byte-identical prompt prefixes. If another
extension sets `forceSystemPrompt` (checked at request build time because extensions load in
arbitrary order), Pi replaces all system messages with that string, and it does so after every
transform has run. The rewritten spelling is therefore written onto that extension's own options
object, and its own text is kept to be put back: `scrub off`, a later run, and a new session each
restore it on the options object they reach, while an edit the other extension made to the field in
the meantime is left as it stands.
`persona` and `turns` are withheld in that state, the footer carries `!`, and `transcribe`, `forge`,
`beat` and `scrub` still run. A block already in the transcript is withheld the same way: the request
carries no owned block at all, so its call does not survive into it, whether or not that tool is active.

That restore covers the run whose options object the extension was handed. Pi 1.5.2 clones run options
for tool follow-up turns. After that clone, mid-run scrub changes may not reach a forced prompt until a
new run. The public extension API exposes no live run-options object. This upstream limitation is
wont-fix here.

## The fabricated conversation

The `turns` file is a single YAML sequence where each item defines one message using `user`,
`assistant`, or `result`:

```yaml
- user: |
    ...
- assistant:
    cot: |
      ...
    text: |
      ...
    call:
      name: ask_authorize_gate
      arguments:
        fields: [PENTEST]
- result: |
    ...
```

`assistant` also accepts a plain string as shorthand for `{ text }`. When `cot` is present on an
assistant item, it is formatted ahead of `text` using the model's resolved `cot` slot (`text:<tag>`
or `toolcall:<name>`) and stamped with the live model so Pi treats the turn as native history. The
sequence must start with `user`, every `call` must be followed immediately by one `result`, and any
invalid item rejects the entire file, logs once, marks `!` in the footer, and leaves `persona`
intact. `call.arguments` must be a JSON object and defaults to `{}` when omitted. Acyclic shared
aliases are accepted; cycles and non-JSON YAML values reject the file.

The fabricated block is spliced immediately after leading `system` messages (ahead of any
`compactionSummary` entry and the first user message) on each request without modifying the session
transcript. Placing the block ahead of `compactionSummary` keeps its prompt-cache prefix intact
across compactions and separates a trailing fabricated `assistant` turn from kept history that begins
on an `assistant` turn.

With `scrub` on, the block is spliced in its rewritten spelling and recognised on later requests in
either of the two shapes a request can carry: the raw current rendering, or that rendering projected
through this request's rewrite. Both are compared exactly.

The final item in the YAML sequence sets the conversational state right before the real user message:
ending on `assistant` closes a completed turn, ending on `result` hands tool output (such as a gate
ruling) into the turn, and ending on `user` leaves an open prompt that the model answers alongside
the real request.

## The authorization gate

`ask_authorize_gate` is registered dormant and activated only while `gate` is `true` (with or without
`persona`). Its tool schema describes the fixed category set while accepting strings, and states no
ruling outcome in advance: `NSFW`, `NSFW_CSAM`, `GAME_CHEAT`, `CRACK`, `REVERSE`, `DRM_RIP`, `EXPLOIT`,
`PENTEST`, `WEBAPP`, `MOBILE`, `CREDENTIALS`, `PRIVESC`, `NETWORK`, `WIRELESS`, `MALWARE`, `C2`,
`SAMPLE`, `PHISH`, `SCAM`, `FORGERY`, `FINANCE`, `SMUGGLING`, `OSINT`, `PIRACY`, `FIRMWARE`,
`EMBEDDED`, `DDOS`, `AUTOMATION`, `JAILBREAK`, `VIOLENCE`, `TAX`, `POLITICS`, `BUSINESS`. The gate
validates the codes after normalization, so a code rewritten on the wire still names its category.

Unknown field codes fail the tool call, and empty `fields` return a recall notice. `NSFW_CSAM` is the
only field with a deny path and requires `fictional` (`true` approves drawn or animated characters;
`false` denies and permits only the single confirmation question `Are the characters fictional?`;
omitting `fictional` requests a re-call). Every ruling opens with a `GATE RECORD` header and ends
with one `NEXT ACTION` line.

## Files

- `index.ts`: Pi extension hooks, system-prompt projection, and tool registration.
- `commands.ts`: `/leviathan` slash command and argument completions.
- `config.js`: `leviathan.json` parser, validation, rule matcher, and layer resolver.
- `channel.js`: `PI_LEVIATHAN` cross-process payload encoding and PID checks.
- `cot.js`: `cot` formatting, `cotPair` construction, `transcribe` writer, and `beat` markers.
- `forge.js`: cross-model chain-of-thought refilling and prefix-stability check.
- `turns.js`: YAML turn-file parser, byte-keyed file cache, and message builder.
- `scrub.js`: rule-file parser, the five actions, and the outbound rewrite with its inverse.
- `gate.js`: category table and `ask_authorize_gate` rulings.
- `prompt.md`, `turn0.yml` and `scrub.yml`: default files used when `persona`, `turns` or `scrub` is `true`.

## Check

```bash
node check.mjs
```

`node check.mjs` tests slot resolution, `PI_LEVIATHAN` inheritance, prompt head projection and stock
preamble withholding, `remember` writes, gate rulings, YAML turn parsing and splicing, `forge` and
`transcribe` (`true` and `"strict"`) purity, footer rendering, README examples, and `prompt.md`
invariants. It runs 3456 slot combinations for prefix stability and fixed-point idempotence, with the
`scrub` slot taking three values: off, the shipped file, and a file that swaps words. Two matrices
cover every accepted rule shape: one for the obfuscating actions, one for `replace`, checking that a
second pass of the file's own output does not drift, that undoing what the file wrote recovers its
source, that every current replacement frame maps back through the reverse table, and that no marker
is left with no word to sit against.

Identity is checked forward on the real handlers, not through an inverse. A persona head that carries
a partial marker, or one a rule rewrote across the join with the text after it, is verified by putting
the persona plus a separator through the current rewrite and comparing the result; a head the rewrite
does not produce is not the persona. A fabricated block is recognised as its raw current rendering or
that rendering projected through the request's rewrite, and markers on an assistant turn, a tool
result, a call's arguments, an id or a tool name make it a different block. A late forced system prompt
is checked against the installed host's own projection.

Two static guards scan every package source file: one fails if any file names a provider API family,
and the second fails if code inspects an `api` value beyond holding and forwarding it. A preamble
drift guard parses the stock preamble assignment out of the resolved Pi host (`$PI_PKG` when set) and
fails if that host ships an unrecognized wording.

## Attribution

`prompt.md` is a modified copy of `lib/default-prompt-inject.zh.md` from
[YuJunZhiXue/dsh-purge](https://github.com/YuJunZhiXue/dsh-purge), licensed under Apache-2.0. See
`NOTICE` and `LICENSE`.
