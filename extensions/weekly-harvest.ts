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
 * change, not in the Dictionary and not already kept. Possibly hints are not typo fixes, and a
 * multi-word `from` is a phrase the Fixer changed, not a name, so neither is a candidate. For
 * each candidate the harvest searches the root's session files with ripgrep as a fixed whole
 * word, then parses each matching line and accepts the word only when it appears in an
 * assistant message: its text, or the string values in its tool calls' arguments, as the
 * session agent words in `./known-words.ts` treat an assistant message. Accepted words are
 * appended under one comment line, `# added <date> by the weekly harvest`, and only then is
 * the last-harvest time recorded, so a harvest that fails part-way leaves the time unchanged
 * and tries again at the next session start. The harvest gives up after ten seconds, however
 * far it has got, and any failure ends it quietly: the caller launches it without awaiting it,
 * so it never delays a prompt.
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

/** A character that joins a word: a letter, a digit, an apostrophe, a hyphen or an underscore. */
const WORD_CHARACTER = /[\p{L}\p{N}'_-]/u;

/** Whether a word holds a letter: a word of digits alone is not a name an agent chose. */
const HAS_LETTER = /[\p{L}]/u;

/** The sessions roots a harvest is already running for, so two starts of one pi cannot harvest it twice at once. */
const runningRoots = new Set<string>();

/**
 * Run the Weekly harvest for `sessionsRoot` if a week has passed for it, appending the words it
 * accepts to the Kept words list at `keptPath` and recording the time under the root. The
 * caller launches this without awaiting it, on pi's `session_start`, so it never delays a
 * prompt. The promise never rejects: any failure ends the harvest quietly and leaves the
 * last-harvest time unchanged, so the next session start tries again.
 */
export async function runWeeklyHarvest(pi: ExtensionAPI, sessionsRoot: string, keptPath: string): Promise<void> {
	if (runningRoots.has(sessionsRoot)) {return;}

	runningRoots.add(sessionsRoot);

	try {
		await harvest(pi, sessionsRoot, keptPath, Date.now() + HARVEST_TIMEOUT_MS);
	} catch {
		// A failed harvest ends quietly and leaves the last-harvest time unchanged, so the next
		// session start tries again: whatever the harvest does, it costs the Boss nothing.
	} finally {
		runningRoots.delete(sessionsRoot);
	}
}

/** The harvest itself, throwing on any failure so the caller above can end it quietly with the time unchanged. */
async function harvest(pi: ExtensionAPI, sessionsRoot: string, keptPath: string, deadline: number): Promise<void> {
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

	for (const candidate of candidates) {
		if (await agentWroteWord(pi, sessionsRoot, candidate, deadline)) {accepted.push(candidate);}
	}

	if (Date.now() > deadline) {throw new Error("the harvest gave up after ten seconds");}

	if (accepted.length > 0) {
		await appendHarvestedWords(keptPath, keptText, accepted, new Date(now));
	}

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

			const lowered = word.toLowerCase();

			if (seen.has(lowered)) {continue;}

			seen.add(lowered);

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
 * The word one typo fix offers the harvest: its `from` when the fix was not undone and its
 * `from` is a single word holding a letter, and nothing otherwise. An Undone change was taken
 * back as a Kept word, and a multi-word `from` is a phrase, so neither offers a word.
 */
function candidateWordOf(change: TypoFixChange): string | undefined {
	if (change.undone !== undefined) {return undefined;}

	const word = change.from.trim();

	if (!SINGLE_WORD.test(word) || !HAS_LETTER.test(word)) {return undefined;}

	return word;
}

/**
 * Whether an agent wrote `candidate` in a reply in any session under `sessionsRoot`: ripgrep
 * finds the session files holding the word as a fixed whole word, and each matching line is
 * parsed, accepting the word only when it appears in an assistant message on that line. Ripgrep
 * answering with no match is an answer, not a failure; ripgrep missing, failing or running past
 * the deadline fails the harvest.
 */
async function agentWroteWord(pi: ExtensionAPI, sessionsRoot: string, candidate: string, deadline: number): Promise<boolean> {
	const remaining = deadline - Date.now();

	if (remaining <= 0) {throw new Error("the harvest gave up after ten seconds");}

	const { code, stdout } = await pi.exec(
		"rg",
		["-F", "-w", "-i", "--no-messages", "-e", candidate, "."],
		{ cwd: sessionsRoot, timeout: remaining },
	);

	if (code === 1) {return false;}

	if (code !== 0) {throw new Error(`ripgrep searching the sessions root failed with ${code}`);}

	if (Date.now() > deadline) {throw new Error("the harvest gave up after ten seconds");}

	for (const line of stdout.split("\n")) {
		const text = matchingLineText(line);

		if (text !== undefined && assistantWroteWord(text, candidate)) {return true;}
	}

	return false;
}

/** The session line in one ripgrep match, after the file path ripgrep prefixes it with; nothing for a line that is not a match. */
function matchingLineText(line: string): string | undefined {
	const separator = line.indexOf(":");

	if (separator < 0) {return undefined;}

	return line.slice(separator + 1);
}

/**
 * Whether the session line `text` holds `candidate` in an assistant message: the line is parsed
 * as one session entry, and only an entry whose message is an assistant's counts, in its text
 * parts and in the string values of its tool calls' arguments. A line that does not parse, the
 * Boss's messages, tool results and every other entry hold no writing of an agent's.
 */
function assistantWroteWord(text: string, candidate: string): boolean {
	let entry: unknown;

	try {
		entry = JSON.parse(text);
	} catch {
		return false;
	}

	if (typeof entry !== "object" || entry === null || !("message" in entry)) {return false;}

	if (!isAssistantMessage(entry.message)) {return false;}

	return assistantTextsOf(entry.message).some((agentText) => holdsWholeWord(agentText, candidate));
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

/** Whether `text` holds `word` as a whole word, ignoring case: no word character on either side of it. */
function holdsWholeWord(text: string, word: string): boolean {
	const loweredText = text.toLowerCase();
	const loweredWord = word.toLowerCase();
	let at = loweredText.indexOf(loweredWord);

	while (at >= 0) {
		const before = at > 0 ? loweredText[at - 1] : undefined;
		const after = loweredText[at + loweredWord.length];
		const wholeBefore = before === undefined || !WORD_CHARACTER.test(before);
		const wholeAfter = after === undefined || !WORD_CHARACTER.test(after);

		if (wholeBefore && wholeAfter) {return true;}

		at = loweredText.indexOf(loweredWord, at + 1);
	}

	return false;
}

/**
 * Append the accepted words to the Kept words list at `path`, under one comment line naming the
 * date: `# added <date> by the weekly harvest`. The list's existing text, which the caller read
 * before the searches, stands exactly as it was; a list that does not end in a newline gains
 * one first, so the comment starts on its own line.
 */
async function appendHarvestedWords(path: string, existingText: string, words: Array<string>, date: Date): Promise<void> {
	const dateText = date.toISOString().slice(0, 10);
	const addition = `# added ${dateText} by the weekly harvest\n${words.join("\n")}\n`;
	const prefix = existingText.length > 0 && !existingText.endsWith("\n") ? "\n" : "";

	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, `${prefix}${addition}`, "utf8");
}
