# pi-prompterize

A pi package that prepares each prompt the Boss types before the main agent reads it: it fixes typing, and it lets the agent ask when the prompt is unclear.

## Language

**Typed prompt**:
A prompt the Boss types into an interactive pi session. Prompts written by a Factory node, an extension or RPC are not typed prompts.
_Avoid_: user input, message

**Fixer**:
The part that sends a typed prompt to a cheap, fast model and silently replaces typos and near-miss symbol names before the main agent sees it.
_Avoid_: rewriter, enhancer, optimizer

**Real name**:
A symbol declared in the repo's working tree, harvested by ripgrep, or a file path from git's file list, that the Fixer may map a typed word to.
_Avoid_: identifier, candidate

**Protected span**:
Text the Boss wrote or chose on purpose, which the Fixer may never change: a code fence, inline code, a blockquote line, a URL, an `@` reference, or a quotation (text between double quotes on one line).
_Avoid_: ignored text, skip region, mask

**Placeholder**:
An opaque token, random to one Fixer request, that stands in for one protected span in the prompt the Fixer's model sees and is swapped back for that span after the reply passes the guard.
_Avoid_: marker, sentinel

**Possibly hint**:
The words "(possibly `A` or `B`)" the Fixer adds after a word it cannot map with confidence, leaving the word itself unchanged so the main agent checks for itself.
_Avoid_: likely hint, suggestion

**Clarity note**:
A short instruction, adapted from severity1's claude-code-prompt-improver, added to each typed prompt; it asks the main agent to judge whether the prompt is clear enough to act on.
_Avoid_: gate, wrapper, nudge

**Question round**:
The one round of numbered questions, each with a suggested answer, in the grilling skill's format, that the main agent asks when the Clarity note finds a prompt unclear.
_Avoid_: interview, clarification

**Correction log**:
The one JSONL file outside every repo where each Fixer run and each Question round is recorded for later study by a smarter, slower model.
_Avoid_: history, audit log

**Skip prefix**:
A leading `*` on a typed prompt, which sends it with neither the Fixer nor the Clarity note.
_Avoid_: bypass

**Dictionary**:
The English word list the package ships (sindresorhus's `word-list`, MIT, about 274,000 words), used to tell an ordinary English word from a name.
_Avoid_: spell list, lexicon

**Kept word**:
A word the Fixer never changes and never looks up among the real names. A word is kept when it is on the Kept words list, or when it is not in the Dictionary and the main agent wrote it earlier in the same session.
_Avoid_: allowlisted word, whitelisted word, non-word

**Kept words list**:
The plain file of Kept words, one per line, beside the Correction log and outside every repo. The Boss edits it by hand, and the Weekly harvest adds to it.
_Avoid_: allowlist, whitelist, dictionary

**Undone change**:
A change in the Fixer's reply that the extension takes back because it touches a Kept word, while the reply's other changes stand. The Correction log records it.
_Avoid_: vetoed change, rejected change

**Weekly harvest**:
The pass, run when a pi session starts and a week has passed, that adds to the Kept words list each word the Fixer changed that is not in the Dictionary and that an agent wrote in a reply in any pi session on this Mac.
_Avoid_: sync, learning job
