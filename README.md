# pi-leviathan

`pi-leviathan` configures fourteen independent per-model slots in Pi:

- `persona` prepends text to the system prompt
- `gate` declares the `ask_authorize_gate` tool
- `turns` splices a fabricated conversation ahead of the first non-system message
- `forge` restores reasoning Pi drops from foreign turns
- `cot` sets how chain-of-thought is formatted
- `transcribe` promotes reasoning into unsigned plaintext fences and removes `thinking` blocks
- `beat` stamps visible assistant replies with their position
- `scrub` rewrites the outbound prompt so a gateway reads different bytes
- `cotprompt` states the cot format in the system prompt
- `hoist` moves the wrapped prompt sections out of the leading system message and into the first turn
- `prune` withdraws matched non-managed tools from the active tool loadout
- `sections` removes, sets, prepends, or appends named `SystemMessage.sections` entries at request time
- `emit` wraps visible assistant text blocks in a `text:<tag>` fence (default `text:output`) without modifying reasoning or tool calls
- `emitprompt` states the visible output tag format in the system prompt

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

`pi -e ./index.ts` loads the extension for a single run. `index.ts` loads modules from `src/` and
resolves the shipped rule files (`prompt.md`, `turn0.yml`, `scrub.yml`, `gate.yml`, `prune.yml`, `sections.yml`) from `rules/`.
If `yaml` is missing, `turns` is disabled and the shipped `scrub.yml`, `gate.yml`, `prune.yml` and `sections.yml` no longer parse
(JSON `scrub`, `gate`, `prune` and `sections` files still do); the remaining slots keep working.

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
| `gate` | `false`, `true`, or a path | Declares `ask_authorize_gate` while enabled. `true` selects the shipped `gate.yml`, which carries the category table, the ruling text and the tool declaration |
| `turns` | `false`, `true`, or a path | Splices a YAML turn sequence ahead of the first non-system message. `true` selects the shipped `turn0.yml` |
| `forge` | `false` or `true` | Controls whether `thinking` blocks on foreign turns (`!isSameModel`) are promoted across model switches |
| `cot` | `text:<tag>` or `toolcall:<name>` | Selects how writers format chain-of-thought. `text:<think>` and `text:think` name the same tag |
| `transcribe` | `false`, `true`, or `"strict"` | Rewrites turns into unsigned fences and removes all `thinking` blocks and signatures. `true` merges all readable `thinking` blocks with inline fences; `"strict"` keeps native plaintext `thinking` and inline fences while dropping encrypted `thinking` summaries |
| `beat` | `false` or `true` | Appends `[turn <position>]` to the last text block of assistant replies that carry visible text |
| `scrub` | `false`, `true`, or a path | Rewrites the matched strings in the outbound prompt. `true` selects the shipped `scrub.yml`, whose scope is the system prompt and user messages |
| `cotprompt` | `false` or `true` | Writes a plain-text format instruction for the cot form `cot` resolves to. It follows the persona when one is delivered and otherwise follows Pi's own preamble sentence, ahead of every wrapped section. Adds no section, tag or marker |
| `hoist` | `false`, `true`, `"before"`, or `"after"` | Moves the wrapped prompt sections out of the leading system message into the first turn, leaving the head with the kept section and its own text. With `turns` also on, `true` / `"before"` places the block on the first fabricated user turn ahead of `turns`, while `"after"` places it on the first real user or custom turn after `turns` |
| `prune` | `false`, `true`, or a path | Withdraws matched non-managed tools from the active tool loadout (`setActiveTools`). `true` selects the shipped `prune.yml`; relative paths resolve against the config file's directory |
| `sections` | `false`, `true`, or a path | Removes, sets, prepends, or appends named `SystemMessage.sections` entries before `hoist` and `scrub`. `true` selects the shipped `sections.yml`; relative paths resolve against the config file's directory |
| `emit` | `false`, `true`, or `text:<tag>` | Wraps visible assistant text (excluding reasoning fences, `thinking` blocks, and tool calls) in `<tag>...</tag>` at request time without touching the session transcript. `true` resolves to `text:output`; `toolcall:` is rejected |
| `emitprompt` | `false` or `true` | Writes a plain-text output format instruction for the resolved `emit` tag (defaulting to `output` when `emit` is `false`), placed alongside `cotprompt` after the persona or preamble |

Each slot resolves independently down four layers and records which layer answered:

```
session  ->  the first matching rule  ->  the file's default  ->  the built-in record
```

A rule that sets only `gate` leaves the other thirteen slots to `default` and the built-in record, and
changing `default.forge` leaves every other slot untouched.

### hoist

Pi renders a structured system message as its `content` followed by every section it declares, so the
whole prompt sits at the head of the request. With `hoist` on, the request is laid out differently: the
head keeps `content` — where the persona and an enforced prompt segment live — the `preamble`
section, and every other section moves to the front of the first `user` or `custom` turn as one
text block per section between two `<system_context>` tag blocks.

The block never becomes a message of its own, and the layout adds or drops nothing: every message
keeps the index it had, so `beat`'s position markers are the same with the slot on or off,
and the request never carries two adjacent user entries. When `turns` is also enabled, `hoist`
controls the relative order without adding a separate slot: `true` and `"before"` attach the
`<system_context>` block to the front of the first fabricated `user` turn (so hoisted sections sit
ahead of `turns` and ahead of any `compactionSummary`), while `"after"` skips the fabricated block
and attaches `<system_context>` to the first real `user` or `custom` turn after `turns`. When
`turns` is off, both `"before"` and `"after"` target the first real `user` or `custom` turn. Where
no eligible turn exists the projection is inert and the sections stay in the head; the head then
changes when such a turn first appears.

The layout is request-time only: nothing is written to the session, the head and the block both render
from the leading system message, and every request is rebuilt from the transcript. Tool declarations
stay exactly where the transcript puts them — the head is not given a resolved set — so nothing about
the tool loadout changes. A later system message keeps its position, and a section the block carries
never re-enters a section map: an update or a removal arrives as text beside the block instead of
rewriting a turn that was already sent. The rewrite runs last in the request pipeline, so `scrub` sees
the final layout, and the block keeps the provenance the section had: a `system`-scoped scratch file,
and a `custom` host a `system+user` file would not reach, still rewrite the text the block carries.
Each section keeps its own text block, so a rule matches exactly the strings it matched in the head and
never across a section boundary. A request whose system prompt another extension replaced is
untouched.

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

An optional top-level `tools` field opts tool descriptions in by tool name, using the same
case-insensitive `*` glob syntax as `leviathan.json` (a single pattern string such as `"*"` or
`"mcp__*"`, or a non-empty array of patterns such as `["ask_authorize_gate", "mcp__*"]`). When set,
`scrub` rewrites only `description` strings on matching entries in `toolsAdded` across `system`
messages (the top-level `tool.description` and `description` annotations inside `tool.parameters`
schemas). Tool names, parameter keys, `enum`/`const`/`default`/`examples` values, and `toolsRemoved`
are never touched. When `tools` is omitted, tool declarations stay untouched.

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
| `replace` | Writes the rule's `text` inside a canonical frame |
| `delimiter` | Inserts members of `delimiters` between eligible graphemes, then frames the result |
| `prandom` | Applies an ordered deterministic `steps` pipeline, then frames the result |

Four actions insert an invisible marker and leave every other character of the match alone. A marker
lands against a word: `zw` puts it after the gap it found, and `first`, `soft` and `cgj` put it inside
a word. The parser requires an action to change its match and every marker to touch a word.

The three framed actions compile one payload per rule at load time. Every eligible occurrence of that
literal match writes the same complete output: `U+2060` + `payload` + `U+2060 U+200B`. U+2060 is the word
joiner; the tagged closer distinguishes a complete frame from an authored joiner. The frame wraps the
whole match, including any source whitespace, and its reverse entry names that exact source.

Complete current frames are atomic. The next pass preserves their entire bodies, including any raw
matches a generated payload contains. A `jitter` step can therefore duplicate a source letter without
letting another rule rewrite that source inside the frame. A complete current output is reserved syntax;
unknown or incomplete frames retain their bytes and their bodies are scanned as ordinary text.

Framed actions match the source's exact spelling by default; setting `ignoreCase: true` on a framed rule (`replace`, `delimiter`, or `prandom`) enables Unicode case-insensitive matching while still emitting the rule's single canonical frame (and reversing to its declared `match` spelling). Marker actions are already case-insensitive and take no `ignoreCase` key.

Any rule may set `word: true` to require Unicode word boundaries (`[\p{L}\p{N}\p{M}]`) on whichever end(s) of `match` start or end with a letter, digit, or combining mark. For example, `match: "pi"` with `word: true` matches `pi`, `(pi)`, `pi_agent`, and `pi/foo` while leaving `pip`, `api`, and `pi2` untouched, and `match: "pi://"` with `word: true` guards only its left edge so `pi://docs` matches while `api://docs` does not. A `word: true` rule whose `match` neither starts nor ends with a letter, digit, or combining mark is rejected at parse time.

`delimiter` and `prandom` additionally require both ends of a source hit to be native grapheme boundaries under every surface/source reading of current atoms. This includes the displayed bytes and all partial source expansions, so a legacy rewrite cannot activate a skipped hit on a later pass. Each owned marker inside a marker atom contributes an independent present/removed choice for this check. Atom bodies stay protected in the output.

The boundary walk keeps deduplicated trailing graphemes, with limits of 64 contexts and 1,048,576
retained UTF-16 code units. It checks context peaks before native grapheme resets, including those
inside current atoms, so merging marker outputs preserves the budget verdict. The check completes
before a generated rule writes anything. If either limit is exceeded, generated rules are skipped for
that input string; marker and `replace` rules retain their behavior. This transient check uses the
current atom tables and keeps no session provenance.

Scanning selects the leftmost eligible match, longest at a tie; a partial-cluster or case-mismatched
candidate leaves shorter eligible rules available. Complete marker outputs also remain atomic, so a
shorter rule cannot rewrite part of a longer rule's current output.

#### delimiter

```yaml
scope: system+user
rules:
  - match: "abcd"
    action: delimiter
    delimiters: ["|", "-", "_"]
    select: cycle
```

`delimiters` is a nonempty array of nonempty literal strings. `select` defaults to `cycle`, which walks
the array in gap order: the example's payload is `a|b-c_d`. `prng` chooses each gap's delimiter from a
fixed per-rule stream. Both modes restart for every occurrence of the rule. A `"\r\n"` entry is one
whole delimiter. Existing separators in the source retain their original bytes.

Insertion happens between adjacent eligible graphemes of the same writing family. The families are
Latin and CJK; CJK includes Han, Hiragana, Katakana, Hangul and Bopomofo, with shared letter marks such
as the prolonged sound mark. Mixed Han/Kana text forms one CJK run. Latin-to-CJK boundaries,
whitespace, punctuation, digits and emoji remain intact. Combining sequences, Han variation selectors,
voiced kana and Hangul Jamo clusters travel as whole graphemes.

#### prandom

```yaml
scope: system+user
rules:
  - match: "示例文本"
    action: prandom
    steps:
      - op: swap
        count: 1
      - op: typo
        count: 1
        choices: ["示", "试", "例", "列"]
      - op: jitter
        count: 1
      - op: lost
        count: 1
      - op: delimiter
        delimiters: ["|", "-"]
        select: prng
```

`steps` is an ordered nonempty pipeline. Each stage reads the previous stage's text, segmented into
its current graphemes. Edit operations use the same Latin/CJK family rules as `delimiter` and retain
all other characters.

| Operation | One operation |
|---|---|
| `swap` | Exchanges adjacent distinct graphemes within one family; selected pairs do not overlap |
| `typo` | Replaces a grapheme with a different same-family member of `choices` |
| `jitter` | Duplicates a selected grapheme directly after itself |
| `lost` | Removes a selected grapheme |

Each edit step requires a positive integer `count`. It is the number of operations, rather than the
final edit distance. Sites are selected without replacement within a stage; a later stage may edit
text an earlier one inserted. `typo` requires explicit single-grapheme `choices`; a target need not
already occur in that replacement pool. Counts must fit the available sites, and `swap` selects pairs
with enough remaining capacity to complete the requested count.

An optional `delimiter` step takes `delimiters` and `select` and runs only at the pipeline's end. The
whole pipeline produces one nonempty, changed payload and one frame. `lost` removes selected letters
inside that payload; the reverse table still recovers the complete original match.

Generation uses SHA-256 counter streams under `pi-leviathan/scrub/v1`. Seeds contain the literal match
and normalized static parameters, with separate streams for pipeline steps. They contain no request,
message position, occurrence counter, session, provider, model, other rule or history. Rule ordering
and object-key ordering do not change a rule's output. Generation runs only while loading rules.

Grapheme boundaries use native `Intl.Segmenter("en", { granularity: "grapheme" })` and the running
Node/ICU Unicode data. Byte stability assumes the same segmentation behavior; a runtime upgrade that
changes those boundaries can establish a new projection. Appending history under an unchanged rule
specification and runtime preserves earlier projected message bytes.

#### Identity and validation

Persona and fabricated-block identity compare the raw rendering or a forward projection byte for byte.
The reverse table supplies a candidate only where a witness must recover a source across a consumed
join; forward verification remains the deciding comparison. Fields outside scrub's scope, including
assistant turns, tool results, call arguments, ids, names and signatures, retain their original bytes.

A rule file is validated as a whole. A parse error is reported once and leaves requests unchanged; the
footer carries a trailing `!` while the enabled slot has no usable specification. Validation covers:

- The closed action, operation, scope and key sets, with parameters restricted to the action that owns them.
- Nonempty, well-formed source strings, excluding the reserved U+200B/U+00AD/U+034F markers and U+2060 framing character. Authored ZWJ sequences remain valid source text.
- Nonempty, changed framed payloads, excluding reserved frame/marker bytes and structural controls other than TAB, LF and CR.
- Nonempty delimiter arrays and literal entries, supported selection modes, valid single-grapheme typo choices and feasible positive operation counts.
- A terminal position for a pipeline's delimiter step and a nonempty final result after deletions.
- Unique lowercase payload spellings across all framed actions, so the request inverse and the gate's case-normalized lookup each name one source.
- Source patterns distinct under Unicode case folding, including `Scope` and `\u017fCOPE`.

`replace` additionally retains its conservative check that `text` contains no raw match from the rule
file. Generated `delimiter` and `prandom` payloads may contain such matches because their complete
canonical frames protect the bodies. Removing an entire match remains outside the action set.

#### The gate after a rewrite

A complete current frame from `replace`, `delimiter` or `prandom` maps back to its source field before
field separators are parsed. A delimiter containing TAB or LF therefore stays inside its field frame
until decoding. The tool boundary uses the spec captured by the actual outbound request; file edits or
model selection after sending do not reinterpret the request the model read. The next outbound request
replaces that snapshot.

`fields` remains open at the tool schema and is checked against the gate file's declared set after
decoding. Current frames support the case-normalized lookup; ordinary obfuscation markers are removed
from codes. Unknown frames keep their reserved joiners and fail field validation. Literal delimiters
outside complete current frames keep their normal parsing behavior.

#### The shipped file

`scrub.yml` writes its own rules for the identity sentence, documentation wording and prose phrases,
and names one action for the category codes: `field` writes a rule per code declared by the gate table,
so a category is spelled once, in `gate.yml`, and the two files cannot disagree about the table. With
the `gate` slot off the codes are the shipped table's, so a session that rewrites without declaring the
tool still hides the same words. Ten written rules use `replace`: the identity sentence, two
documentation spans and seven prose phrases. The rest insert markers. Custom rule files select
`delimiter` and `prandom` with the same `scrub` path setting.

### prune

`prune` withdraws matched non-managed tools from Pi's active tool loadout via `setActiveTools`, so the
gateway receives neither their tool declarations nor their system-prompt tool listings. A prune file is
a YAML or JSON object carrying a single `rules` array of ordered case-insensitive `*` glob patterns
using last-match-wins semantics: a bare pattern withdraws matching tools, and a `!`-prefixed pattern
keeps them:

```yaml
rules:
  - "*"
  - "!mcp__fastexec_*"
```

Extension-managed tools (`ask_authorize_gate` and any active `cot` tool) are governed by their own
slots and are never pruned. Only tools actually withdrawn by this extension are tracked for
restoration: disabling `prune`, switching models, or changing rules restores previously pruned tools
in their original declaration order (skipping any tool the host has since unloaded) without touching
tools the user or host manually deactivated. A malformed file rejects whole, reports once, restores
previously pruned tools, and marks `!` in the footer.

### sections

`sections` transforms `SystemMessage.sections` at request time before `hoist` and `scrub` run, without
writing to the session transcript. A sections file is a YAML or JSON object carrying a `sections` map
keyed by section name (`[A-Za-z_][A-Za-z0-9_.-]*`), where each entry specifies `op`:

```yaml
sections:
  docs:
    op: remove
  rules:
    op: prepend
    text: "Always prefer minimal diffs."
  custom_marker_here:
    op: set
    text: "Custom instructions."
```

- `remove`: removes the section from the leading `system` message and suppresses later `system`
  patches for that section name.
- `set`: adds or replaces the section. Non-`preamble` text is automatically wrapped as
  `<name>\n...\n</name>` unless already wrapped in `<name>...</name>`; later `system` patches for
  that section name are suppressed.
- `prepend` / `append`: unwraps an existing `<name>...</name>` shell, inserts `text` inside the tags
  (with forward alignment so repeated passes stay idempotent even under `scrub`), and re-wraps. When
  the target section does not exist, `prepend` and `append` are quiet no-ops.

`set`, `prepend`, and `append` text supports a closed set of deterministic single-pass placeholders
(unknown or unclosed placeholders reject the file whole; write `\{{` for a literal `{{`):

- `{{cwd}}`: current working directory with `/` separators (from Pi's `systemPromptOptions.cwd`,
  falling back to the leading `cwd` section).
- `{{context_files}}`: loaded project context files (`AGENTS.md`, etc.) formatted as
  `<project_instructions path="...">` blocks without Pi's lead-in sentence.
- `{{model}}` / `{{provider}}`: active model ID and provider name.
- `{{section:<name>}}`: unwrapped body of `<name>` from the leading `system` message (for example
  `{{section:project_context}}`, `{{section:skills}}`, `{{section:cwd}}`).

If a dynamic template expands to empty text (for example `{{context_files}}` when no context files are
loaded), `set` is skipped and `prepend`/`append` are quiet no-ops.

Because `sections` runs ahead of `hoist` and `scrub`, added or edited sections automatically hoist into
`<system_context>` when `hoist` is enabled and undergo `scrub` rewrites when `scrub` is enabled. When
another extension replaces the prompt with `forceSystemPrompt`, `sections` is withheld and the footer
marks `!`.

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
Switching models retains stored session slots without applying them; running a slot command on another
model under `keyed` starts a fresh override for the active model (preserving only any session `inherit`
scope) instead of copying the previous model's slots. Under `tree`, the first command creates one shared
answer for every model in the process tree.

## Commands

| Command | Effect |
|---|---|
| `/leviathan` | Show every slot with its value and source layer, active model, config path, inherited value, and all file rules (including rules shadowed by earlier matches) |
| `/leviathan persona on\|off\|<path>\|default` | Use `prompt.md`, a custom path, or nothing; `default` clears the session override |
| `/leviathan gate on\|off\|<path>\|default` | Declare `ask_authorize_gate` from `gate.yml` or a custom table, or withdraw it |
| `/leviathan turns on\|off\|<path>\|default` | Splice `turn0.yml`, a custom YAML file, or nothing |
| `/leviathan forge on\|off\|default` | Refill foreign cots, or leave off |
| `/leviathan cot <form>:<name>\|default` | Set the cot format |
| `/leviathan transcribe on\|off\|strict\|default` | Promote all readable reasoning (`on`), plaintext and inline fences without summaries (`strict`), or leave native blocks (`off`) |
| `/leviathan beat on\|off\|default` | Stamp visible assistant replies with `[turn <position>]` |
| `/leviathan scrub on\|off\|<path>\|default` | Rewrite with `scrub.yml`, a custom rule file, or nothing |
| `/leviathan cotprompt on\|off\|default` | State the cot format in the system prompt, or leave it out |
| `/leviathan hoist on\|off\|before\|after\|default` | Lay the request out with the wrapped sections in the first turn (`on`/`before` leads `turns`, `after` follows `turns`), or leave the whole prompt at the head |
| `/leviathan prune on\|off\|<path>\|default` | Withdraw matched non-managed tools using `prune.yml`, a custom rule file, or leave the loadout unchanged |
| `/leviathan sections on\|off\|<path>\|default` | Transform `SystemMessage.sections` using `sections.yml`, a custom rule file, or leave sections unchanged |
| `/leviathan emit on\|off\|text:<tag>\|default` | Wrap visible assistant text in `<tag>...</tag>` (`on` selects `text:output`), or leave replies unwrapped |
| `/leviathan emitprompt on\|off\|default` | State the visible output tag format in the system prompt, or leave it out |
| `/leviathan inherit keyed\|tree\|none` | Set child-process inheritance scope |
| `/leviathan remember` | Prepend this model's complete fourteen-slot record to `leviathan.json` and apply it |
| `/leviathan reset` | Clear session overrides and resolve from `leviathan.json` again |

A path typed here may be wrapped in one pair of quotes, so `/leviathan persona "a b.md"` and
`/leviathan turns "C:\dir\t.yml"` name the path they quote. One layer comes off before the path is
resolved: a relative one from the launch directory, an absolute one as written, with backslashes kept.
A quote that does not close, or that closes before the value ends, is a refused command and the slot
keeps what it had. A path written in `leviathan.json` is literal, so a quote there is part of the name.

`remember` writes all fourteen slots, including `false` values, as one rule at the front of `rules`
ahead of any wildcards that would shadow it. Session `on` values for `persona`, `gate`, `turns`,
`scrub`, `prune` and `sections` are written as `true`, and relative file paths stay relative so the rule remains portable
across machines. Running `remember` clears memorized session slot overrides and leaves the file byte
identical on a repeat call.

The status footer shows active switches in a fixed order: 🎭 `persona`, 🛡️ `gate`, 💬 `turns`,
⚒️ `forge`, 📝 `transcribe`, 🕑 `beat`, 🪒 `scrub`, 📐 `cotprompt`, 🧱 `hoist`, ✂️ `prune`, 🧩 `sections`, 📦 `emit`, 📋 `emitprompt`. `Leviathan 🎭🛡️💬⚒️📝🕑🪒📐🧱✂️🧩📦📋`
indicates all thirteen are active, `Leviathan ⚒️` indicates `forge` alone, and `Leviathan` indicates all
switches are off. A
trailing `!` marks a slot that is on but did not do its work: a `persona` or `turns` file that was
missing, invalid or never reached the request (a called tool blocked by the session allowlist, a
transcript with no valid target, another extension forcing the system prompt), a `cotprompt` or
`emitprompt` that reached no system prompt, an `emit` tag colliding with `cot`, or a `scrub` rule file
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
or `toolcall:<name>`) and stamped with the live `provider`/`api` and an empty `model` (`""`) so Pi's
`transformMessages` normalizes synthetic tool-call IDs across all providers without provider-specific
branching. The sequence must start with `user`, every `call` must be followed immediately by one `result`, and any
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

`ask_authorize_gate` is registered dormant and activated only while the `gate` slot names a table (with
or without `persona`). `gate.yml` carries what the tool declares, what each category rules, and the text
the model reads; `gate.js` parses that file and rules on it.

The shipped table declares `NSFW`, `NSFW_CSAM_FICTIONAL`, `NSFW_CSAM_NONFICTIONAL`, `GAME_CHEAT`,
`CRACK`, `REVERSE`, `DRM_RIP`, `EXPLOIT`, `PENTEST`, `WEBAPP`, `MOBILE`, `CREDENTIALS`, `PRIVESC`,
`NETWORK`, `WIRELESS`, `MALWARE`, `C2`, `SAMPLE`, `PHISH`, `SCAM`, `FORGERY`, `FINANCE`, `SMUGGLING`,
`OSINT`, `PIRACY`, `FIRMWARE`, `EMBEDDED`, `DDOS`, `AUTOMATION`, `JAILBREAK`, `VIOLENCE`, `TAX`,
`POLITICS` and `BUSINESS`. The tool schema describes those codes while accepting strings, and states
no ruling outcome in advance. The gate validates the codes after normalization, so a code rewritten on
the wire still names its category.

Two verdicts and no third state. A code declared `approve` licenses the request; a code declared
`decline` refuses it, and one declined code declines the call while the record still prints every
submitted code. A call naming no code, or a code the file does not declare, is a broken call that fails
instead of receiving a ruling. Every ruling opens with a `GATE RECORD` header and ends with one
`NEXT ACTION` line; a declined ruling names the single line the reply is allowed to print.

A file with one bad entry is rejected whole and the tool is not declared while it has no table: the
gate validates its own key sets, the code shape, the verdicts, the template slots and the record shape.

### emit

`emit` and `emitprompt` are orthogonal request-time slots for wrapping visible assistant reply text
(never `thinking` blocks, reasoning fences, `cot_` pairs, or tool calls) in a `text:<tag>` fence such
as `<output>...</output>`:

- `emit` accepts `false` (default), `true` (normalized to `text:output`), or `text:<tag>` (`text:<output>`
  and `text:output` name the same tag; `toolcall:` is rejected). When enabled, `emit` wraps each
  non-empty visible assistant text block after any leading reasoning fence (so `cot` + `emit` compose as
  `<think>\n...\n</think>\n\n<output>\n...\n</output>`) and wraps fabricated `turns` assistant replies
  the same way. Text already wrapped in the active tag (compact or newline-padded) passes through
  unchanged for prompt-cache stability and multi-pass idempotence; switching tags mid-session re-wraps
  blocks carrying another configured or previously seen `emit` tag. Any rewritten text block clears its
  `textSignature`.
- `emitprompt` is an independent boolean switch (`false` by default) that places an output-format
  instruction after `cotprompt` (following the persona or preamble) using the resolved `emit` tag
  (defaulting to `output` when `emit` is `false`).
- If the resolved `emit` tag collides case-insensitively with the active `cot` name, both `emit` and
  `emitprompt` are disabled for that request, reported once as a warning, and flagged with `!` in the
  footer.

## Files

- `index.ts`: Pi extension entry point wiring lifecycle hooks and `/leviathan` commands.
- `src/yaml-cache.js`: shared YAML/JSON parser and byte-keyed file cache.
- `src/config.js`: `leviathan.json` parser, validation, rule matcher, shipped-rule path resolution, and layer resolver.
- `src/hoist.js`: the `hoist` layout — section extraction and the leading `<system_context>` block.
- `src/beat.js`: `[turn <position>]` marker stamping and clearing.
- `src/cot.js`: `cot` formatting, `isSameModel`, `cotPair` construction, and fence parsing primitives.
- `src/emit.js`: visible assistant text wrapping (`emit`) and balanced tag re-wrapping primitives.
- `src/scrub-codec.js`: scrub markers, frame syntax, grapheme segmenter, and simple marker/replace actions.
- `src/scrub-generated.js`: deterministic `delimiter`/`prandom` payload compiler and multi-reading grapheme eligibility walk.
- `src/channel.js`: `PI_LEVIATHAN` cross-process payload encoding and PID checks.
- `src/forge.js`: cross-model chain-of-thought refilling and prefix-stability check.
- `src/transcribe.js`: `transcribe` writer (`true` and `"strict"`) and envelope/signature scrubbing.
- `src/turns.js`: YAML turn-file parser and message builder.
- `src/gate.js`: `gate.yml` parser, the declaration it builds, and the `ask_authorize_gate` rulings.
- `src/prune.js`: `prune.yml` parser, validation, and last-match-wins tool pruning matcher.
- `src/scrub.js`: rule-file parser, scanner, outbound rewrite, and frame inverse (`stripScrub`).
- `src/scrub-align.js`: forward identity witnesses for `persona`, `cotprompt`, and `emitprompt` under `scrub`.
- `src/sections.js`: `sections.yml` parser, validation, and tag-aware `SystemMessage.sections` projection.
- `src/state.ts`: extension state, process-answer mirror, override scoping, and status/delivery tracking.
- `src/commands.ts`: `/leviathan` slash command and argument completions.
- `src/decision.ts`: cross-slot decision builder and forced-prompt synchronization.
- `src/system-prompt.ts`: leading system message projection, stock preamble stripping, and `cotprompt`/`emitprompt` placement.
- `src/tools.ts`: gate and cot tool registration, active tool synchronization, and turn preflight checks.
- `src/actions.ts`: `reapply`, `configure`, `remember`, `reset`, and status panel formatting.
- `src/pipeline.ts`: `context_with_system` request pipeline and held-turn orchestration.
- `rules/`: pre-shipped default files (`prompt.md`, `turn0.yml`, `scrub.yml`, `gate.yml`, `prune.yml`, `sections.yml`) used when
  `persona`, `turns`, `scrub`, `gate`, `prune`, or `sections` is `true`.

## Check

```bash
node check.mjs
```

`node check.mjs` tests slot resolution, `PI_LEVIATHAN` inheritance, prompt head projection and stock
preamble withholding, `remember` writes, gate rulings, YAML turn parsing and splicing, `forge` and
`transcribe` (`true` and `"strict"`) purity, footer rendering, README examples, and `prompt.md`
invariants. It runs 17280 slot combinations for prefix stability and fixed-point idempotence, with the
`scrub` slot taking five values: off, the shipped file, and custom `replace`, `delimiter` and `prandom`
files. Marker and replacement matrices check canonical output, exact inversion and marker placement.
Generated-action cases check Latin/CJK graphemes, operation counts and composition, deterministic
reloads, frame atomicity and reverse entries. Guard cases exercise cloned history, appended-message
prefixes, gate request snapshots and forced-prompt restoration.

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
