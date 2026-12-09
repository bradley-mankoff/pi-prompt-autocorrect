/**
 * The Weekly harvest: the pass that grows the Kept words list by itself, about weekly, without
 * being asked.
 *
 * When a pi session starts and a week has passed for that pi's sessions root, the harvest runs
 * in the background: each single word the Fixer changed that is not in the Dictionary and not
 * already kept joins the Kept words list when an agent wrote it in a reply in any session under
 * that root. A typo only the Boss makes, such as `jsut`, never joins, because no assistant
 * message wrote it. Session files under a worktrees path never count either: a build Run
 * session, whose working directory sits in a worktree, quotes its Bead and Spec and holds test
 * fixtures with intentional typos, so a candidate written bare there is Run text repeated, not
 * a name an agent used in conversation. Only conversational sessions - the Boss's panes and
 * the Project Manager panes - count, and genuine names still reach the harvest there because
 * project discussion happens there. The first harvest for a root reads the whole Correction
 * log, so names from before the harvest existed join at once; later harvests read only the
 * records since that root's last harvest.
 *
 * The harvest state is `kept-words-harvest.json` beside the Correction log and the Kept words
 * list, holding the time of the last harvest for each sessions root as an ISO time under the
 * root's path, so the Boss's pi and the Factory's pi each harvest their own sessions root on
 * their own week. A sessions root is the parent of the session folder, which the caller passes
 * in with the Kept words list's path, both captured when the session started: neither is read
 * from the environment again once the harvest is running in the background.
 *
 * A candidate is each single word in the `from` of a Fixer typo fix that is not an Undone
 * change, not in the Dictionary and not already kept, and not a capitalisation-only fix: a fix
 * whose `from` and `to` differ only in case (github to GitHub, i to I) is a fix the Boss keeps,
 * so keeping the typed word would undo it. A candidate holding an apostrophe is never offered
 * either - grammar fixes such as it's to its stay fixable, and a name such as Cook's stays
 * hand-added - and nor is a candidate shorter than four characters, so j, teh and tk never join
 * and short real names stay hand-added. Possibly hints are not typo fixes, and a multi-word
 * `from` is a phrase the Fixer changed, not a name, so neither is a candidate. One ripgrep
 * search over the root, with every candidate as a fixed pattern and only the names of matching
 * files asked for, finds the session files to read; each matching line in those files is then
 * parsed, accepting a word only when it appears, exactly as typed and unquoted, in the text
 * parts of an assistant message: not in a tool call's arguments, not in a tool result, and not
 * in a quotation, an inline code span or a code fence inside that text, where an agent quoting
 * the Boss or the Correction log would otherwise pass the Boss's own typos off as its writing.
 * A differently-cased writing of the word does not count, so an agent's `I` never accepts the
 * typed `i`. Session files under a worktrees path are skipped before either stage: the search
 * excludes them by glob and the file list is filtered again for the same shapes, because pi
 * names the session folder for a worktree working directory by flattening its path, so that
 * folder holds `-worktrees-` where a literal worktrees folder holds a `worktrees` segment.
 * Accepted words are appended under one comment line, `# added <date> by the weekly harvest`,
 * and only then is the last-harvest time recorded, so a harvest that fails part-way leaves the
 * time unchanged and tries again at the next session start. The harvest gives up after ten
 * seconds, however far it has got, and any failure ends it quietly: the caller launches it
 * without awaiting it, so it never delays a prompt. Words already accepted when the limit is
 * reached are kept on the list either way, so a slow first harvest over every session on this
 * Mac still adds the names it found before giving up, and the next session start resumes with
 * the rest because the time was not recorded.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadKnownWords, assistantTextParts, HAS_LETTER, WORD_IN_TEXT } from "./known-words.ts";
import type { AssistantMessageSlice } from "./known-words.ts";

/** How long a week is, in milliseconds: a root whose last harvest is younger than this is not due. */
const WEEK_MS = 7 * 86_400_000;

/** How long the harvest may run before it gives up, in milliseconds. */
const HARVEST_TIMEOUT_MS = 10_000;

/** One word whole: `WORD_IN_TEXT` from `./known-words.ts` anchored, so a candidate is read as one word exactly as agent text is read into words there, and the two patterns cannot drift apart. */
const SINGLE_WORD = new RegExp(`^${WORD_IN_TEXT.source}$`, "u");

/** A code fence at a line's start: three or more backticks or tildes, before any of the line's other text. */
const FENCE_AT_LINE_START = /^\s*(`{3,}|~{3,})/u;

/** The sessions roots a harvest is already running for, so two starts of one pi cannot harvest it twice at once. */
const runningRoots = new Set<string>();

/** Whether the harvest's deadline, in milliseconds since the epoch, has passed. */
function pastDeadline(deadline: number): boolean {
	return Date.now() > deadline;
}

/**
 * Give up the harvest at its deadline. The one place that says so, so every check on the way
 * fails the same way; the caller ends the harvest quietly with the time unchanged, keeping
 * the words already accepted.
 */
function giveUp(): never {
	throw new Error("the harvest gave up after its time limit");
}

/**
 * Run the Weekly harvest for `sessionsRoot` if a week has passed for it, appending the words it
 * accepts to the Kept words list at `keptPath` and recording the time under the root. The
 * caller launches this without awaiting it, on pi's `session_start`, so it never delays a
 * prompt. The promise never rejects: any failure ends the harvest quietly and leaves the
 * last-harvest time unchanged, so the next session start tries again. `timeoutMs` is how long
 * the harvest may run before it gives up, ten seconds unless a caller says otherwise.
 */
export async function runWeeklyHarvest(pi: Pick<ExtensionAPI, "exec">, sessionsRoot: string, keptPath: string, timeoutMs: number = HARVEST_TIMEOUT_MS): Promise<void> {
	if (runningRoots.has(sessionsRoot)) {return;}

	runningRoots.add(sessionsRoot);

	try {
		await harvest(pi, sessionsRoot, keptPath, Date.now() + timeoutMs);
	} catch {
		// A failed harvest ends quietly and leaves the last-harvest time unchanged, so the next
		// session start tries again: whatever the harvest does, it costs the Boss nothing.
	} finally {
		runningRoots.delete(sessionsRoot);
	}
}

/** The harvest itself, throwing on any failure so the caller above can end it quietly with the time unchanged. */
async function harvest(pi: Pick<ExtensionAPI, "exec">, sessionsRoot: string, keptPath: string, deadline: number): Promise<void> {
	const dataDir = dirname(keptPath);
	const statePath = join(dataDir, "kept-words-harvest.json");
	const state = await readHarvestState(statePath);
	const lastHarvest = state[sessionsRoot] === undefined ? undefined : Date.parse(state[sessionsRoot]);
	const now = Date.now();

	// Within the week this root was last harvested, there is nothing to do: the records since
	// then belong to next week's pass, and the log is not even read. An unreadable recorded
	// time is no recorded time, so the root reads the whole log as on its first harvest.
	if (lastHarvest !== undefined && !Number.isNaN(lastHarvest) && now - lastHarvest < WEEK_MS) {return;}

	const since = lastHarvest !== undefined && !Number.isNaN(lastHarvest) ? lastHarvest : undefined;
	const keptText = await readKeptWordsText(keptPath);
	const knownWords = await loadKnownWords([], keptPath);
	const candidates = await harvestCandidates(join(dataDir, "corrections.jsonl"), since, knownWords);
	const accepted: Array<string> = [];

	try {
		await agentWroteCandidates(pi, sessionsRoot, candidates, deadline, accepted);

		if (pastDeadline(deadline)) {giveUp();}
	} catch (error) {
		// Words accepted before the failure are kept even though the pass failed: on a first
		// harvest over every session on this Mac the limit can arrive with names already found,
		// and throwing them away would make every later start repeat the same search for the
		// same nothing. The last-harvest time still stands, so the next start resumes with the
		// words not yet found rather than losing the week.
		await appendAcceptedWords(keptPath, keptText, candidates, accepted, new Date(now)).catch(() => undefined);

		throw error;
	}

	await appendAcceptedWords(keptPath, keptText, candidates, accepted, new Date(now));

	// The time is recorded last, after every word is written: recording it earlier would lose
	// a failed harvest's words for a week, while recording it now means a failure here only
	// makes the next harvest re-read and find the words it already added kept.
	await mkdir(dataDir, { recursive: true });
	await writeFile(statePath, `${JSON.stringify({ ...state, [sessionsRoot]: new Date(now).toISOString() }, null, 2)}\n`, "utf8");
}

/** The recorded last-harvest time for each sessions root, as `kept-words-harvest.json` holds them. */
type HarvestState = Record<string, string>;

/**
 * The harvest state at `path`: an object from sessions roots to ISO times. A missing file is
 * an empty state, so every root has its first harvest; a file that is there but cannot be read
 * or is not that object fails the harvest, leaving the recorded times as they are.
 */
async function readHarvestState(path: string): Promise<HarvestState> {
	let text: string;

	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) {return {};}

		throw error;
	}

	const parsed: unknown = JSON.parse(text);

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("the harvest state is not an object");
	}

	const state: HarvestState = {};

	for (const [root, time] of Object.entries(parsed)) {
		if (typeof time !== "string") {throw new Error("a recorded harvest time is not a string");}

		state[root] = time;
	}

	return state;
}

/** Whether `error` is a missing file: the one absence every file read here treats as empty. */
function isMissing(error: unknown): error is { code: string } {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * The Kept words list at `path` as it stands, so the harvest appends after the Boss's own
 * words and comments exactly as they are. A missing list is an empty text the append then
 * creates; a list that cannot be read fails the harvest, because appending to it would lose
 * the words already there.
 */
async function readKeptWordsText(path: string): Promise<string> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) {return "";}

		throw error;
	}
}

/**
 * The harvest candidates in the Correction log at `path`: each single word in the `from` of a
 * Fixer typo fix, in the order the log first changes it, that is not in the Dictionary, not
 * already kept, and not an Undone change. When `since` is given, only records at or after it
 * count, so a later harvest reads only what changed since its root's last harvest; with no
 * `since`, the whole log is read. A missing log holds no candidates, and a line that is not a
 * Fixer record with changes -- a Question round, a torn last line -- holds none either.
 */
async function harvestCandidates(
	path: string,
	since: number | undefined,
	knownWords: Pick<Awaited<ReturnType<typeof loadKnownWords>>, "isKeptWord" | "isInDictionary">,
): Promise<Array<string>> {
	let text: string;

	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) {return [];}

		throw error;
	}

	const candidates: Array<string> = [];
	const seen = new Set<string>();

	for (const line of text.split("\n")) {
		if (line.trim().length === 0) {continue;}

		let record: unknown;

		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}

		if (!holdsCandidateChanges(record, since)) {continue;}

		for (const change of record.changes) {
			const word = isTypoFixChange(change) ? candidateWordOf(change) : undefined;

			if (word === undefined) {continue;}

			if (seen.has(word)) {continue;}

			seen.add(word);

			if (knownWords.isInDictionary(word) || knownWords.isKeptWord(word)) {continue;}

			candidates.push(word);
		}
	}

	return candidates;
}

/** Whether `record` is a Fixer record holding a changes list, at or after `since` when one is given. */
function holdsCandidateChanges(record: unknown, since: number | undefined): record is { changes: Array<unknown> } {
	if (typeof record !== "object" || record === null || !("changes" in record) || !Array.isArray(record.changes)) {return false;}

	if (since === undefined) {return true;}

	// A record with no readable time cannot be shown to be since the last harvest, so a later
	// harvest leaves it to the whole-log first harvest it has already passed.
	if (!("time" in record) || typeof record.time !== "string") {return false;}

	const time = Date.parse(record.time);

	return !Number.isNaN(time) && time >= since;
}

/** One typo fix in a Correction log record, as the harvest reads it: the text as typed and after fixing. */
type TypoFixChange = { from: string; to: string; undone?: unknown };

/** Whether `change` is a typo fix: a `from`/`to` pair of strings, which a possibly hint is not. */
function isTypoFixChange(change: unknown): change is TypoFixChange {
	return (
		typeof change === "object" &&
		change !== null &&
		"from" in change &&
		"to" in change &&
		typeof change.from === "string" &&
		typeof change.to === "string"
	);
}

/**
 * The word one typo fix offers the harvest: its `from` when the fix was not undone, its `from`
 * is a single word holding a letter and at least four characters, it holds no apostrophe, and
 * it is not a capitalisation-only fix, and nothing otherwise. An Undone change was taken back
 * as a Kept word, and a multi-word `from` is a phrase, so neither offers a word. A fix whose
 * `to` differs from its `from` only in case keeps the Boss's capitalisation working, so
 * offering its `from` would undo that fix from then on, as would offering a grammar fix's
 * apostrophe word - it's to its, you're to your - however often agents write it. A short
 * `from` is likewise never offered: a token of fewer than four characters turns up in code
 * and quoted examples alike, and a short real name stays on the list only by hand.
 */
function candidateWordOf(change: TypoFixChange): string | undefined {
	if (change.undone !== undefined) {return undefined;}

	const word = change.from.trim();

	if (!SINGLE_WORD.test(word) || !HAS_LETTER.test(word)) {return undefined;}

	if (word.length < 4 || word.includes("'")) {return undefined;}

	if (word.toLowerCase() === change.to.trim().toLowerCase()) {return undefined;}

	return word;
}

/**
 * The candidates a search still waits for, and the words it has accepted so far, in the order it found them: the two halves of one search, passed to each file it reads together so neither half travels without the other.
 */
type CandidateSearch = { pending: Set<string>; accepted: Array<string> };

/** A literal worktrees folder: one path segment, `worktrees`. */
const WORKTREES_SEGMENT = "worktrees";

/** The flattened folder pi names for a worktree working directory, holding `-worktrees-` where the path's slashes were. */
const FLATTENED_WORKTREES = "-worktrees-";

/** The ripgrep globs excluding session files under either worktrees shape; `isWorktreeSessionPath` is the same rule read back off a named path, so the two stages cannot drift apart. */
const WORKTREE_EXCLUSIONS = [`!**/${WORKTREES_SEGMENT}/**`, `!**/*${FLATTENED_WORKTREES}*/**`];

/**
 * Which of `candidates` an agent wrote in a reply in any session under `sessionsRoot`, added to
 * `accepted` as each is found so a failure part-way keeps the words already accepted. One
 * ripgrep search carries every candidate as a fixed pattern and asks only for the names of the
 * files holding a match, so the search scans the root once however many candidates there are
 * and its output stays small however long the matching session lines are. The search excludes
 * session files under a worktrees path by glob, and each named file is filtered for the same
 * shapes again before it is read, so a file the search should not have named is never opened.
 * Each remaining named file is then read line by line, accepting a word only when it appears,
 * exactly as typed, in an assistant message on a line. Ripgrep answering with no match is an
 * answer, not a failure; ripgrep missing, failing, a file it named that cannot be read, or
 * running past the deadline fails the harvest.
 */
async function agentWroteCandidates(
	pi: Pick<ExtensionAPI, "exec">,
	sessionsRoot: string,
	candidates: Array<string>,
	deadline: number,
	accepted: Array<string>,
): Promise<void> {
	if (candidates.length === 0) {return;}

	const remaining = deadline - Date.now();

	if (remaining <= 0) {giveUp();}

	const args = [
		"-F",
		"-w",
		"-l",
		"--no-messages",
		// A build Run session's files are never searched: its folder holds a literal `worktrees`
		// segment or, in the flattened folder pi names for a worktree working directory, the
		// `-worktrees-` that flattening leaves where the path's slashes were.
		...WORKTREE_EXCLUSIONS.flatMap((glob) => ["-g", glob]),
		...candidates.flatMap((candidate) => ["-e", candidate]),
		".",
	];

	const { code, stdout } = await pi.exec("rg", args, { cwd: sessionsRoot, timeout: remaining });

	if (code === 1) {return;}

	if (code !== 0) {throw new Error(`ripgrep searching the sessions root failed with ${code}`);}

	if (pastDeadline(deadline)) {giveUp();}

	const search: CandidateSearch = { pending: new Set(candidates), accepted };

	for (const file of stdout.split("\n")) {
		if (file.trim().length === 0 || search.pending.size === 0) {continue;}

		if (isWorktreeSessionPath(file)) {continue;}

		await acceptWordsInFile(join(sessionsRoot, file), search, deadline);
	}
}

/**
 * Whether the session file at `relativePath` under the sessions root sits under a worktrees
 * path: a folder segment that is `worktrees`, or the flattened session folder pi names for a
 * working directory inside a worktree, which holds `-worktrees-` in place of the slashes of
 * the path it encodes. The file name itself never counts, matching the search globs above,
 * which exclude only files under such a folder. The path is the one ripgrep named relative to
 * the root, so a sessions root that itself sits anywhere at all never costs the harvest its
 * own sessions. Such files are build Run sessions - quoting Beads, Specs and test fixtures -
 * and never count as an agent writing a name in conversation.
 */
function isWorktreeSessionPath(relativePath: string): boolean {
	const segments = relativePath.split(/[\\/]/u);

	return segments.slice(0, -1).some((segment) => segment === WORKTREES_SEGMENT || segment.includes(FLATTENED_WORKTREES));
}

/**
 * Accept, from the session file at `path`, each still-pending candidate an assistant message on
 * one of its lines wrote exactly as typed, removing it from `search.pending` and adding it to
 * `search.accepted`. The file is read whole and its lines scanned in order, checking the deadline as
 * the scan goes, so a long file cannot carry the harvest past its limit unchecked. A line is
 * parsed only when it could be an assistant entry at all - every such entry's JSON holds the
 * word assistant as the role's value, whatever order pi writes its keys in - and a parsed
 * assistant message contributes its words to check against `search.pending`, so the scan costs one
 * parse per assistant line however many candidates remain. Reading past the deadline fails
 * the harvest with the words accepted so far standing in `search.accepted`.
 */
async function acceptWordsInFile(path: string, search: CandidateSearch, deadline: number): Promise<void> {
	const text = await readFile(path, "utf8");
	let sinceDeadlineCheck = 0;

	for (const line of text.split("\n")) {
		sinceDeadlineCheck += 1;

		if (sinceDeadlineCheck >= 512) {
			sinceDeadlineCheck = 0;

			if (pastDeadline(deadline)) {giveUp();}
		}

		if (search.pending.size === 0) {break;}

		if (!line.includes("assistant")) {continue;}

		for (const agentText of assistantTextsOfLine(line)) {
			for (const word of unquotedText(agentText).match(WORD_IN_TEXT) ?? []) {
				if (search.pending.has(word)) {
					search.pending.delete(word);
					search.accepted.push(word);
				}
			}
		}
	}

	if (search.pending.size > 0 && pastDeadline(deadline)) {giveUp();}
}

/**
 * The texts the assistant message on session `line` carries: the line is parsed as one
 * session entry, and only an entry whose message is an assistant's counts, in its text parts
 * alone. A line that does not parse, the Boss's messages, tool calls, tool results and every
 * other entry carry no writing of an agent's for the harvest: an agent quoting the Boss in a
 * tool argument is not the agent writing a name in its own reply.
 */
function assistantTextsOfLine(line: string): Array<string> {
	let entry: unknown;

	try {
		entry = JSON.parse(line);
	} catch {
		return [];
	}

	if (typeof entry !== "object" || entry === null || !("message" in entry)) {return [];}

	if (!isAssistantMessage(entry.message)) {return [];}

	return assistantTextParts(entry.message);
}

/** Whether `message` is an assistant message: an object whose role is the assistant's. */
function isAssistantMessage(message: unknown): message is AssistantMessageSlice {
	return typeof message === "object" && message !== null && "role" in message && message.role === "assistant";
}

/**
 * `text` with its quoted spans taken out, leaving a space where each stood so the words either
 * side never join: code fences, inline code spans and double quotations, straight or curly.
 * An agent quoting the Boss, a log line or an example in any of those is repeating the Boss's
 * words, not writing its own, so a candidate found only there never earns its place. A fence
 * runs from its opening line through its closing line, or to the end of the text when it has
 * no closing line; an inline code span is a run of backticks and a closing run of the same
 * length; a quotation runs from a straight or curly opening double quote to the next matching
 * closing quote on the same line, and an unpaired quote mark takes nothing out. Fences are
 * taken first and quotations last, so a quote mark inside code neither starts nor ends a
 * quotation, as the protected spans in `./prompterize.ts` are claimed.
 */
function unquotedText(text: string): string {
	return stripQuotations(stripInlineCode(stripFencedBlocks(text)));
}

/** `text` with each code fence taken out: its opening line through its closing line, or through the text's end when it has no closing line. */
function stripFencedBlocks(text: string): string {
	const kept: Array<string> = [];
	let openFence: string | undefined;

	for (const line of text.split("\n")) {
		const fence = FENCE_AT_LINE_START.exec(line)?.[1];

		if (openFence === undefined) {
			if (fence !== undefined) {
				openFence = fence;
				continue;
			}

			kept.push(line);
			continue;
		}

		const closes = fence !== undefined && fence[0] === openFence[0] && fence.length >= openFence.length && line.trim() === fence;

		if (closes) {openFence = undefined;}
	}

	return kept.join("\n");
}

/** `text` with each inline code span taken out: a run of backticks, its text, and a closing run of the same length. A run with no partner is ordinary text and stands. */
function stripInlineCode(text: string): string {
	let stripped = "";

	for (let i = 0; i < text.length; ) {
		if (text[i] !== "`") {
			stripped += text[i];
			i += 1;
			continue;
		}

		let length = 0;

		while (text[i + length] === "`") {length += 1;}

		let closing = -1;

		for (let j = i + length; j < text.length; ) {
			if (text[j] !== "`") {
				j += 1;
				continue;
			}

			let run = 0;

			while (text[j + run] === "`") {run += 1;}

			if (run === length) {
				closing = j;
				break;
			}

			j += run;
		}

		if (closing === -1) {
			stripped += text.slice(i, i + length);
			i += length;
		} else {
			stripped += " ";
			i = closing + length;
		}
	}

	return stripped;
}

/** `text` with each double quotation taken out: from a straight or curly opening quote to the next matching closing quote on the same line. An unpaired quote mark takes nothing out. */
function stripQuotations(text: string): string {
	let stripped = "";

	for (let i = 0; i < text.length; ) {
		const closingQuote = text[i] === '"' ? '"' : text[i] === "\u201c" ? "\u201d" : undefined;

		if (closingQuote === undefined) {
			stripped += text[i];
			i += 1;
			continue;
		}

		let stop = i + 1;

		while (stop < text.length && text[stop] !== "\n" && text[stop] !== closingQuote) {stop += 1;}

		if (stop >= text.length || text[stop] !== closingQuote) {
			stripped += text[i];
			i += 1;
			continue;
		}

		stripped += " ";
		i = stop + 1;
	}

	return stripped;
}

/**
 * Append the words in `accepted` to the Kept words list at `path`, in the order `candidates`
 * holds them, under one comment line naming the date: `# added <date> by the weekly harvest`.
 * Nothing is appended when no word was accepted. The list's existing text, which the caller
 * read before the searches, stands exactly as it was; a list that does not end in a newline
 * gains one first, so the comment starts on its own line.
 */
async function appendAcceptedWords(
	path: string,
	existingText: string,
	candidates: Array<string>,
	accepted: Array<string>,
	date: Date,
): Promise<void> {
	const acceptedSet = new Set(accepted);
	const words = candidates.filter((candidate) => acceptedSet.has(candidate));

	if (words.length === 0) {return;}

	// The local date, not the UTC one: in the Boss's evening in US time the UTC date is already
	// tomorrow, and the line is his record of when the harvest ran.
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	const dateText = `${date.getFullYear()}-${month}-${day}`;
	const addition = `# added ${dateText} by the weekly harvest\n${words.join("\n")}\n`;
	const prefix = existingText.length > 0 && !existingText.endsWith("\n") ? "\n" : "";

	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, `${prefix}${addition}`, "utf8");
}
