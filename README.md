# pi-prompt-autocorrect

Prepares each prompt you type into pi before the main agent reads it. The Fixer silently fixes
the typos in a typed prompt and maps near-miss file and symbol names to the names the repo uses,
and the Clarity note lets the main agent ask when a prompt is unclear. The main agent receives the
fixed text, with no note of what changed.

## Install

```bash
pi install git:github.com/bradley-mankoff/pi-prompt-autocorrect
```

Or try it for one session without installing:

```bash
pi -e ./pi-prompt-autocorrect
```

The package was earlier called `pi-prompt-cleaner` and, before that, `pi-prompterize`.
The `prompterize` settings key and the `pi-prompterize` Correction log folder keep the old
name, so installs and logs already set up keep working.

The Fixer uses pi's own model credentials through `ctx.modelRegistry.streamSimple()`, so it
needs no API key of its own.

## What the Fixer touches

Only a **typed prompt** is fixed: input whose pi `input` event `source` is `"interactive"`.
Prompts written by RPC clients, the Factory, or another extension are sent through unchanged,
as are slash commands.

The Fixer has no timeout. If its model call fails, or the reply cannot be used, the prompt
goes on unchanged, so a broken Fixer never blocks your work.

While the Fixer waits on its model, pi's status line shows **fixing prompt…**, so you know pi is
busy rather than stuck. Press Esc to cancel the call: the prompt goes on exactly as you typed it,
and the Correction log records the run as `cancelled` with the time you waited. The status is
cleared however the call ends.

### Real names

Before the Fixer's model call, real-name lookup reads two sources. Git's file list answers inside a
git repo, tracked files and untracked ones alike, so a file an agent just wrote counts. Ripgrep
then harvests the declarations in the working tree: functions, classes, interfaces, types,
constants, class members and object-literal methods and properties, plus Python and Swift
declarations. A symbol typed without its underscores or capitals, such as `getuserbyid`, can find
`getUserById`. The harvest reads the files as they are, so it needs no index, never goes stale,
and works inside a git worktree as well as the main checkout. It reads only files under a
megabyte and gives up after two seconds, so a generated file or a very large tree cannot hang
the prompt.

Outside a git repo there is no working tree to read, so the Fixer offers no real names and sends
the prompt on as typed: it never scans a home folder.

For each word in the prompt that looks like a path or symbol, it finds at most five real names
close to it. The match ignores case, underscores, hyphens and dots, and allows a few wrong,
missing or extra letters, so `authsession`, `auth_sesion` and `src/auth-sesion.ts` all find
`src/auth-session.ts`.

Ordinary English words are not looked up at all. Before any comparison, real-name lookup skips a
word that is in the Dictionary - the English word list the package ships, some 274,000 words from
sindresorhus's `word-list`, loaded once per pi process and checked ignoring case - and skips a
Kept word (see Kept words below). So `still` is not offered `SKILL.md`, `settings` is not offered
`settings.json`, and `claude` is never turned into `CLAUDE.md`. A misspelt name such as
`authsesion` is in neither the Dictionary nor the Kept words list, so it still finds
`src/auth-session.ts`. A word that looks like a path or symbol - holding a dot inside it, a slash
or an underscore, or a capital after its first letter - is still looked up, because such a word is
never in the Dictionary as typed.

Only those close matches go to the Fixer's model, each beside the word it is close to: never the
repo's whole file list or symbol list, and never the conversation. The Fixer's model maps a word
to the real name when it is clearly the one meant. When no real name is a confident match, it
keeps the word as typed and adds a **possibly hint** after it, such as
`(possibly src/auth-session.ts or src/auth-sessions.ts)`. The hint always says "possibly" and
never "likely", so the main agent does its own analysis instead of trusting a guess.

Every fix and every possibly hint, with its close matches, is listed in the Fixer's reply and
lands in the Correction log. Real-name lookup lives in `extensions/real-names.ts`; a repo with no
ripgrep, or a failing one, falls back to git's files alone, so no failure holds up a prompt.

### Protected spans

Text you wrote or chose on purpose is never the Fixer's to change. Before its model call, the
Fixer swaps each of these spans for an opaque placeholder that is random to that request, and puts
each span back afterwards, byte for byte:

- a code fence, from its opening line to its closing line;
- inline code, between a run of backticks and a closing run of the same length;
- a blockquote line, one that starts with `>`;
- an `http://` or `https://` URL;
- an `@` reference, such as `@src/parser.ts`;
- a quotation, text between straight or curly double quotes on one line.

The Fixer's model is told to keep every placeholder exactly as it is. The extension then checks
the reply by plain string comparison, not with a model: each placeholder must appear exactly once,
unchanged, and the reply may add none of its own. A reply that fails the check is rejected, the
Correction log records the outcome as `error`, and the prompt goes on exactly as typed.

The same comparison checks the reply's text against its own changes list: the text must be the
prompt with each listed typo fix applied once, in order, and each possibly hint added after its
word. Any other difference, even a whitespace change, is an unreported rewrite, so the reply is
rejected the same way.

pi's `input` event carries a prompt's text, its images and where it came from, but nothing that
says which part of the text was pasted. Pasted text that is none of the spans above is therefore
fixed like typed text.

### Kept words

Some words are names, not mistakes: a tool or project name such as `herdr` is one wrong letter
from an ordinary English word, so the Fixer's model may turn it into that word. The **Kept words
list** names the words the Fixer must never change. It is a plain-text file beside the Correction
log, at `$XDG_DATA_HOME/pi-prompterize/kept-words.txt`, falling back to
`~/.local/share/pi-prompterize/kept-words.txt` when `XDG_DATA_HOME` is unset. The Boss edits it by
hand: one word per line, and blank lines and lines starting with `#` are ignored. Matching
ignores case. A missing or unreadable list is treated as empty, so a broken file never stops a
prompt. The package ships no Kept words, so nobody else's names are in your copy.

Words the main agent wrote earlier in the same session count as Kept words too, so a name
missing from the list is safe once the agent has used it. When the Fixer runs, the extension
reads the assistant messages on the current session branch - their text and the arguments of
their tool calls - and keeps every word in them that is not in the Dictionary. Words from your
own earlier prompts do not count, so a typo you repeat still gets fixed, and neither do words
that appear only in tool results. An ordinary English word the agent wrote does not count
either: `form` is in the Dictionary, so a fix of `form` to `from` still reaches the main agent.
Session words are kept for that session only, are written nowhere, and, like words on the list,
are skipped by real-name lookup. Nothing more is sent to the Fixer's model: the session words
are read on this Mac at the moment the Fixer runs, and the undo below is what enforces them.

No Kept words are sent to the Fixer's model. When its reply changes a Kept word anyway, the
extension takes that one change back after its checks pass: it swaps the change back to the
typed text in the checked reply, at the place the checks recorded for it, so the reply's other
fixes still land where the checks found them. A typo fix is taken
back when its `from` holds a Kept word as a whole word, even inside a multi-word `from` such as
`claude bridge`, and a possibly hint is taken back when its word is a Kept word. A run whose every
change was taken back is logged with outcome `unchanged`.

### Weekly harvest

The Kept words list also grows by itself, about weekly, without being asked. When a pi session
starts and a week has passed for that pi's sessions root - the parent of its session folder - the
extension runs the **Weekly harvest** in the background, so it never delays a prompt. Each word
the Fixer changed joins the Kept words list when an agent wrote it in a reply in any session under
that root: a typo only you make, such as `jsut`, never joins, because no assistant message wrote
it. Delete a word's line to remove it, as with any other word on the list.

A harvest candidate is each single word in the `from` of a Fixer typo fix that is not an Undone
change, is not in the Dictionary, and is not already on the Kept words list. A fix that differs
only in case - `github` to `GitHub`, `i` to `I` - is never a candidate, because the Boss keeps
those fixes and keeping the typed word would undo them, and neither is a word holding an
apostrophe - `it's` to `its` stays fixable, and `Cook's` stays on the list only by hand - nor a
word shorter than four characters, so short names stay hand-added too. One ripgrep search over the root's
session files, with every candidate as a fixed pattern, finds the files to read; the harvest
then parses their lines and accepts a word only when it appears exactly as typed in the text
parts of an assistant message, outside any quotation, inline code span or code fence there -
an agent quoting you, a log line or an example is repeating your words, not writing its own.
Words from your own messages, from tool call arguments and from
tool results do not count, and neither does a differently-cased writing of the word. Session
files under a worktrees path do not count either: a build Run session, whose working
directory sits in a worktree, quotes its Bead and Spec and holds test fixtures with
intentional typos, so a word written bare there is Run text repeated, not a name used in
conversation. Only conversational sessions - your panes and the Project Manager panes - count,
and genuine names still reach the harvest there because project discussion happens there.
Accepted words are appended under one comment line, `# added <date> by the weekly harvest`, so you
can see where each word came from.

The harvest state is `kept-words-harvest.json` beside the Correction log and the Kept words list.
It holds the time of the last harvest for each sessions root, so the Boss's pi and the Factory's pi
each harvest their own sessions root on their own week. A root with no recorded harvest reads the
whole Correction log, so names from before the harvest existed join on the first run; later
harvests for that root read only the records since its last harvest. The harvest gives up after
ten seconds, and on any failure - an unreadable file, a failing search - it ends quietly and
leaves the last-harvest time unchanged, so the next session start tries again. Words it already
accepted before giving up stay on the list, so a slow first harvest over several gigabytes of
sessions still adds the names it found.

### Skip prefix

Start a typed prompt with `*` to send it without the Fixer and without the Clarity note. The
`*` is stripped before the prompt goes on:

```text
*please leave this exactly as i typed it
```

The main agent receives `please leave this exactly as i typed it`.

## The Clarity note

A typed prompt that was not skipped also carries the **Clarity note** to the main agent. It
is added to the run's system prompt and asks the agent to judge the prompt before acting:

- If the prompt is clear, or the context makes the intent plain, the agent proceeds at once,
  so the note costs nothing on a clear prompt.
- If it is not clear, the agent first looks up what it can find for itself, then asks one
  **Question round** in the grilling skill's format: numbered questions, each with a suggested
  answer, where "yes" accepts all of them. It waits for the answer before working.
- If the prompt starts a whole new feature or project, the agent runs the grilling skill in
  full instead of asking one Question round.

The note adds no tool; the agent asks in its reply. Its text is adapted from severity1's
claude-code-prompt-improver (MIT, Copyright (c) 2025 severity1), whose notice sits beside the
text in `extensions/prompterize.ts`.

## Correction log

Every Fixer run is appended to `$XDG_DATA_HOME/pi-prompterize/corrections.jsonl`, falling back
to `~/.local/share/pi-prompterize/corrections.jsonl` when `XDG_DATA_HOME` is unset. The file
lives outside every repo, so it can never be committed or published by accident, and a later,
smarter model can study it. One line holds one run:

```json
{
  "id": "5f0c6c1e-7a4e-4a6c-8d0e-2b3f1a9c7d10",
  "time": "2026-11-18T21:16:00.000Z",
  "sessionId": "2b7c1f4e-...",
  "repoPath": "/Users/you/code/project",
  "remote": "https://github.com/you/project.git",
  "commit": "eabcbd2...",
  "model": "opencode-go/deepseek-v4.1-flash",
  "thinkingLevel": "low",
  "durationMs": 812,
  "outcome": "fixed",
  "original": "pleas fix teh authsesion check",
  "fixed": "Please fix the authsesion (possibly src/auth-session.ts or src/auth-sessions.ts) check",
  "changes": [
    { "from": "pleas", "to": "Please" },
    { "from": "teh", "to": "the" },
    { "word": "authsesion", "possibly": ["src/auth-session.ts", "src/auth-sessions.ts"] }
  ]
}
```

Each entry in `changes` is either a typo fix as a `from`/`to` pair, or a possibly hint: the `word`
as typed with the real names close to it.

A change the extension took back because it touches a Kept word (see Kept words above) stays in
`changes` beside its `from` and `to`, or its `word` and `possibly`, with `"undone": "kept word"`.
For example, a reply that changed `herdr` to `header` while `herdr` is on the Kept words list is
recorded as `{ "from": "herdr", "to": "header", "undone": "kept word" }`, and `fixed` holds the
text the main agent received, with `herdr` as typed and the reply's other changes applied.

`outcome` is `fixed`, `unchanged`, `error` or `cancelled`; an error record carries the failure's
message in `error` and the prompt as typed in `fixed`. A cancelled record carries the prompt as
typed in `fixed`, no error, and the time waited in `durationMs`. A repo with no remote records
`remote` as an empty string. Skipped prompts, slash commands, and prompts from RPC or another
extension are not logged as Fixer runs. Writing the log never stops or changes a prompt: when the
file cannot be written, the prompt still goes on.

When the Clarity note leads the main agent to ask a Question round, the Boss's next typed prompt
is its answer, and the round is appended to the same file as a Question round record. The round is
recognised by the grilling skill's `❓ **Q` marker in the agent's final reply. One line holds one
round:

```json
{
  "id": "9a1d7c2e-3f5b-4d8a-9c1e-6b0f2a4d8e13",
  "fixerRecordId": "5f0c6c1e-7a4e-4a6c-8d0e-2b3f1a9c7d10",
  "prompt": "fix the parser",
  "questions": [
    "❓ **Q1** - **Which parser?**\n\nThe repo has two parsers.\n\nShould I change the JSON parser?\n\n➡️ Yes, change the JSON parser.",
    "❓ **Q2** - **Which call site?**\n\nI found two callers.\n\nShould I change both?\n\n➡️ Yes, change both."
  ],
  "answers": "yes",
  "repoPath": "/Users/you/code/project",
  "remote": "https://github.com/you/project.git",
  "commit": "eabcbd2..."
}
```

`fixerRecordId` is the id of the Fixer record for the prompt that caused the round, so the two can
be studied together. With the Fixer off there is no such record, so that field is left out and
`prompt` holds the prompt itself. Each question keeps its body and suggested answer. A slash
command, or a prompt from RPC or another extension, is not the Boss's next typed prompt, so the
record waits for the next one. A typed prompt that starts with the Skip prefix still answers the
round: the prefix changes only how the answer is sent, so it is left out of `answers`.

## Settings

Settings live under a `prompterize` key in pi's `settings.json`, either the global file
(`~/.pi/agent/settings.json`) or a project's `.pi/settings.json`:

```json
{
  "prompterize": {
    "fixer": {
      "enabled": true,
      "model": "opencode-go/deepseek-v4.1-flash",
      "thinkingLevel": "low"
    },
    "clarity": {
      "enabled": true
    }
  }
}
```

| Setting | Default | What it means |
|---|---|---|
| `prompterize.fixer.enabled` | `true` | Whether typed prompts go to the Fixer. `false` sends them unchanged. |
| `prompterize.fixer.model` | `"opencode-go/deepseek-v4.1-flash"` | The Fixer's model, as `provider/id`. |
| `prompterize.fixer.thinkingLevel` | `"low"` | The Fixer's thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. |
| `prompterize.clarity.enabled` | `true` | Whether typed prompts carry the Clarity note. `false` leaves it out while the Fixer still runs. |

An omitted setting takes its default. A thinking level pi does not offer falls back to the
default level. A model that pi cannot find sends the prompt on unchanged.

## Development

```bash
npm test
```

The tests drive the seam the Spec names: a real pi session that loads the extension, with a
test provider at the provider edge playing both the Fixer's model and the main model, under a
temporary `HOME`, `XDG_DATA_HOME` and git repo. They check what the main model received,
including the Clarity note, and what the Correction log holds, not how the extension is built.

The status line and Esc need an interactive session. Their tests run the same pi session
in-process through pi's SDK, with a stand-in at pi's UI edge that records the statuses the
footer would show and presses Esc; the provider fixture stays at the provider edge.

## Where this comes from

This work started from **pi-promptimize** by **Dimitri Tholen**
([github.com/dimitritholen/pi-promptimize](https://github.com/dimitritholen/pi-promptimize)),
a pi prompt rewriter with a model picker and a review popup, first seen in his
r/PiCodingAgent post. pi-prompt-autocorrect takes a different design: no popup and no review step,
and only typos and real names change.

The rest of the design credits these projects:

- **severity1's claude-code-prompt-improver** (MIT): the Clarity note that asks the main agent
  whether a prompt is clear enough to act on.
- **tigercat1124's pi-optimize-prompt**: leaving `@` references alone and the placeholder
  guard that rejects a reply which changes protected text.
- **Matt Pocock's grilling skill**: the Question round format the main agent uses when a
  prompt is unclear.

Where text is adapted from those projects, their copyright notice is kept beside it.

## License

MIT. See [LICENSE](LICENSE).
