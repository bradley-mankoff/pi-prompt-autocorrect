/**
 * The Weekly harvest: the pass that grows the Kept words list by itself, about weekly, without
 * being asked.
 *
 * When a pi session starts and a week has passed for that pi's sessions root, the harvest runs
 * in the background: each single word the Fixer changed that is not in the Dictionary and not
 * already kept joins the Kept words list when an agent wrote it in a reply in any session under
 * that root. A typo only the Boss makes, such as `jsut`, never joins, because no assistant
 * message wrote it. The first harvest for a root reads the whole Correction log, so names from
 * before the harvest existed join at once; later harvests read only the records since that
 * root's last harvest.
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
 * so keeping the typed word would undo it. Possibly hints are not typo fixes, and a multi-word
 * `from` is a phrase the Fixer changed, not a name, so neither is a candidate. One ripgrep
 * search over the root, with every candidate as a fixed pattern and only the names of matching
 * files asked for, finds the session files to read; each matching line in those files is then
 * parsed, accepting a word only when it appears, exactly as typed, in an assistant message:
 * its text, or the string values in its tool calls' arguments, as the session agent words in
 * `./known-words.ts` treat an assistant message. A differently-cased writing of the word does
 * not count, so an agent's `I` never accepts the typed `i`. Accepted words are appended under
 * one comment line, `# added <date> by the weekly harvest`, and only then is the last-harvest
 * time recorded, so a harvest that fails part-way leaves the time unchanged and tries again at
 * the next session start. The harvest gives up after ten seconds, however far it has got, and
 * any failure ends it quietly: the caller launches it without awaiting it, so it never delays
 * a prompt. Words already accepted when the limit is reached are kept on the list either way,
 * so a slow first harvest over every session on this Mac still adds the names it found before
 * giving up, and the next session start resumes with the rest because the time was not recorded.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadKnownWords } from "./known-words.ts";

/** How long a week is, in milliseconds: a root whose last harvest is younger than this is not due. */
const WEEK_MS = 7 * 86_400_000;

/** How long the harvest may run before it gives up, in milliseconds. */
const HARVEST_TIMEOUT_MS = 10_000;

/** One word: letters and digits joined by an apostrophe, a hyphen or an underscore between them. */
const SINGLE_WORD = /^[\p{L}\p{N}]+(?:['_-][\p{L}\p{N}]+)*$/u;

/** One word in a piece of agent-written text: letters and digits joined by an apostrophe, a hyphen or an underscore between them, exactly as the session agent words in `./known-words.ts` read them. */
const WORD_IN_TEXT = /[\p{L}\p{N}]+(?:['_-][\p{L}\p{N}]+)*/gu;

/** Whether a word holds a letter: a word of digits alone is not a name an agent chose. */
const HAS_LETTER = /[\p{L}]/u;

/** The sessions roots a harvest is already running for, so two starts of one pi cannot harvest it twice at once. */
const runningRoots = new Set<string>();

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

		if (Date.now() > deadline) {throw new Error("the harvest gave up after ten seconds");}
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
 * is a single word holding a letter, and it is not a capitalisation-only fix, and nothing
 * otherwise. An Undone change was taken back as a Kept word, and a multi-word `from` is a
 * phrase, so neither offers a word. A fix whose `to` differs from its `from` only in case keeps
 * the Boss's capitalisation working, so offering its `from` would undo that fix from then on.
 */
function candidateWordOf(change: TypoFixChange): string | undefined {
	if (change.undone !== undefined) {return undefined;}

	const word = change.from.trim();

	if (!SINGLE_WORD.test(word) || !HAS_LETTER.test(word)) {return undefined;}

	if (word.toLowerCase() === change.to.trim().toLowerCase()) {return undefined;}

	return word;
}

/**
 * Which of `candidates` an agent wrote in a reply in any session under `sessionsRoot`, added to
 * `accepted` as each is found so a failure part-way keeps the words already accepted. One
 * ripgrep search carries every candidate as a fixed pattern and asks only for the names of the
 * files holding a match, so the search scans the root once however many candidates there are
 * and its output stays small however long the matching session lines are. Each named file is
 * then read line by line, accepting a word only when it appears, exactly as typed, in an
 * assistant message on a line. Ripgrep answering with no match is an answer, not a failure;
 * ripgrep missing, failing, a file it named that cannot be read, or running past the deadline
 * fails the harvest.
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

	if (remaining <= 0) {throw new Error("the harvest gave up after ten seconds");}

	const args = ["-F", "-w", "-l", "--no-messages", ...candidates.flatMap((candidate) => ["-e", candidate]), "."];

	const { code, stdout } = await pi.exec("rg", args, { cwd: sessionsRoot, timeout: remaining });

	if (code === 1) {return;}

	if (code !== 0) {throw new Error(`ripgrep searching the sessions root failed with ${code}`);}

	if (Date.now() > deadline) {throw new Error("the harvest gave up after ten seconds");}

	const pending = new Set(candidates);

	for (const file of stdout.split("\n")) {
		if (file.trim().length === 0 || pending.size === 0) {continue;}

		await acceptWordsInFile(join(sessionsRoot, file), pending, accepted, deadline);
	}
}

/**
 * Accept, from the session file at `path`, each still-pending candidate an assistant message on
 * one of its lines wrote exactly as typed, removing it from `pending` and adding it to
 * `accepted`. The file is read whole and its lines scanned in order, checking the deadline as
 * the scan goes, so a long file cannot carry the harvest past its limit unchecked. A line is
 * parsed only when it could be an assistant entry at all - every such entry's JSON holds the
 * word assistant as the role's value, whatever order pi writes its keys in - and a parsed
 * assistant message contributes its words to check against `pending`, so the scan costs one
 * parse per assistant line however many candidates remain. Reading past the deadline fails
 * the harvest with the words accepted so far standing in `accepted`.
 */
async function acceptWordsInFile(path: string, pending: Set<string>, accepted: Array<string>, deadline: number): Promise<void> {
	const text = await readFile(path, "utf8");
	let sinceDeadlineCheck = 0;

	for (const line of text.split("\n")) {
		sinceDeadlineCheck += 1;

		if (sinceDeadlineCheck >= 512) {
			sinceDeadlineCheck = 0;

			if (Date.now() > deadline) {throw new Error("the harvest gave up after ten seconds");}
		}

		if (pending.size === 0) {break;}

		if (!line.includes("assistant")) {continue;}

		for (const agentText of assistantTextsOfLine(line)) {
			for (const word of agentText.match(WORD_IN_TEXT) ?? []) {
				if (pending.has(word)) {
					pending.delete(word);
					accepted.push(word);
				}
			}
		}
	}

	if (pending.size > 0 && Date.now() > deadline) {throw new Error("the harvest gave up after ten seconds");}
}

/**
 * The texts the assistant message on session line `text` carries: the line is parsed as one
 * session entry, and only an entry whose message is an assistant's counts, in its text parts
 * and in the string values of its tool calls' arguments. A line that does not parse, the Boss's
 * messages, tool results and every other entry carry no writing of an agent's.
 */
function assistantTextsOfLine(text: string): Array<string> {
	let entry: unknown;

	try {
		entry = JSON.parse(text);
	} catch {
		return [];
	}

	if (typeof entry !== "object" || entry === null || !("message" in entry)) {return [];}

	if (!isAssistantMessage(entry.message)) {return [];}

	return assistantTextsOf(entry.message);
}

/** The slice of one assistant message that this module reads: its role, and what it carries. */
type AssistantMessageSlice = { role?: unknown; content?: unknown };

/** Whether `message` is an assistant message: an object whose role is the assistant's. */
function isAssistantMessage(message: unknown): message is AssistantMessageSlice {
	return typeof message === "object" && message !== null && "role" in message && message.role === "assistant";
}

/** The texts one assistant message carries: a string content whole, its text parts, and every string value in its tool calls' arguments. */
function assistantTextsOf(message: AssistantMessageSlice): Array<string> {
	const { content } = message;

	if (typeof content === "string") {return [content];}

	if (!Array.isArray(content)) {return [];}

	const texts: Array<string> = [];

	for (const part of content) {
		const item: unknown = part;

		if (typeof item !== "object" || item === null || !("type" in item)) {continue;}

		if (item.type === "text" && "text" in item && typeof item.text === "string") {
			texts.push(item.text);
		} else if (item.type === "toolCall" && "arguments" in item && isJsonValue(item.arguments)) {
			texts.push(...argumentStrings(item.arguments));
		}
	}

	return texts;
}

/** One JSON value, as a tool call's arguments arrive: the shapes the recursion below walks. */
type JsonValue = string | number | boolean | null | Array<JsonValue> | { [key: string]: JsonValue };

/** Whether `value` is a JSON value, checking every entry of an object or array it holds. */
function isJsonValue(value: unknown): value is JsonValue {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {return true;}

	if (Array.isArray(value)) {return value.every((entry) => isJsonValue(entry));}

	if (typeof value === "object") {return Object.values(value).every((entry) => isJsonValue(entry));}

	return false;
}

/** Every string value inside one tool call's arguments, through nested objects and arrays. The argument names are the tool's, not words the agent chose, so they are left out. */
function argumentStrings(value: JsonValue): Array<string> {
	if (typeof value === "string") {return [value];}

	if (Array.isArray(value)) {return value.flatMap((entry) => argumentStrings(entry));}

	if (typeof value === "object" && value !== null) {return Object.values(value).flatMap((entry) => argumentStrings(entry));}

	return [];
}

/**
 * Append the words in `accepted` to the Kept words list at `path`, in the order `candidates`
 * holds them, under one comment line naming the date. Nothing is appended when no word was
 * accepted.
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

	await appendHarvestedWords(path, existingText, words, date);
}

/**
 * Append the accepted words to the Kept words list at `path`, under one comment line naming the
 * date: `# added <date> by the weekly harvest`. The list's existing text, which the caller read
 * before the searches, stands exactly as it was; a list that does not end in a newline gains
 * one first, so the comment starts on its own line.
 */
async function appendHarvestedWords(path: string, existingText: string, words: Array<string>, date: Date): Promise<void> {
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
