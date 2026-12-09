/**
 * Known words: the words the Fixer must never change, the ordinary English words it need not
 * look up among real names, and the questions every caller asks about them.
 *
 * A Kept word is a word on the Kept words list: the plain-text file beside the Correction log,
 * outside every repo, that the Boss edits by hand. The package ships no Kept words, so a
 * missing list keeps nothing. A word the main agent wrote earlier in the same session also
 * counts as a Kept word when it is not in the Dictionary: agents spell names correctly, while
 * the Boss's prompts are where the typos are. Those session words are read from the assistant
 * messages on the current session branch, their text and the arguments of their tool calls,
 * never from the Boss's messages or from tool results, and nothing more is sent to the
 * Fixer's model. The Dictionary is sindresorhus's `word-list` package (MIT), the
 * English word list the package ships, loaded once per pi process and checked case-insensitively.
 * The Fixer and real-name lookup both ask this module whether a word is kept, so neither knows
 * where the word came from.
 *
 * The list is `$XDG_DATA_HOME/pi-prompterize/kept-words.txt`, falling back to
 * `~/.local/share/pi-prompterize/kept-words.txt` when `XDG_DATA_HOME` is unset: the same folder
 * as the Correction log. One word per line; blank lines and lines starting with `#` are
 * ignored, and matching ignores case. A missing or unreadable list is treated as empty, so a
 * broken file never stops a prompt.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import wordListPath from "word-list";

/** The known words one Fixer run answers with: the Kept words, and whether a word is in the
 * Dictionary. */
export type KnownWords = {
	/**
	 * Whether `text` holds a Kept word as a whole word, ignoring case: a typo fix whose `from`
	 * holds one, a possibly hint whose word is one, and a suspect word that is one all touch a
	 * Kept word, while a kept word buried inside a longer word does not.
	 */
	touchesKeptWord(text: string): boolean;
	/** Whether `word` is itself a Kept word, ignoring case. */
	isKeptWord(word: string): boolean;
	/** Whether `word` is in the Dictionary, ignoring case. The Dictionary loads once per pi process. */
	isInDictionary(word: string): boolean;
};

/** The slice of one assistant message that this module reads: its role, and what it carries. */
export type AssistantMessageSlice = { role?: unknown; content?: unknown };

/**
 * The slice of one entry on the current session branch that this module reads: its message,
 * when the entry has one. A caller passes `ctx.sessionManager.getBranch()` as it is, so the
 * shapes pi stores are narrowed here, never by the caller.
 */
export type SessionBranchEntry = {
	/** The entry's kind, as pi records it. */
	type?: string;
	message?: AssistantMessageSlice;
};

/** One word in a piece of agent-written text: letters and digits joined by an apostrophe, a hyphen or an underscore between them. Exported so `./weekly-harvest.ts` reads agent words exactly as this module does, rather than spelling the pattern a second way that can drift. */
export const WORD_IN_TEXT = /[\p{L}\p{N}]+(?:['_-][\p{L}\p{N}]+)*/gu;

/** A character that joins a word: a letter, a digit, an apostrophe, a hyphen or an underscore. */
const WORD_CHARACTER = /[\p{L}\p{N}'_-]/u;

/** Whether a word holds a letter: a word of digits alone is not a name the agent chose. Exported with `WORD_IN_TEXT`, for the same reason. */
export const HAS_LETTER = /[\p{L}]/u;

/** The Dictionary's words, loaded on first use and then kept for the rest of this pi process. */
let dictionaryWords: ReadonlySet<string> | undefined;

/** The Kept words list's one file, outside every repo: under XDG_DATA_HOME, or ~/.local/share. */
export function keptWordsListPath(): string {
	const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");

	return join(dataHome, "pi-prompterize", "kept-words.txt");
}

/**
 * Read the Kept words list and the session's agent words, and answer with the known words. A
 * list that cannot be read is an empty list: the prompt goes on with nothing kept from the list
 * rather than stopping on a broken file. `sessionBranch` is the current session branch at the
 * moment the Fixer runs; its assistant messages' words that are not in the Dictionary join the
 * list for this run only, and are never written anywhere. `keptPath` is the list to read,
 * defaulting to the Kept words list beside the Correction log; a caller that captured the path
 * earlier passes the path it captured, so where the list lives is settled when it asks.
 */
export async function loadKnownWords(sessionBranch: ReadonlyArray<SessionBranchEntry> = [], keptPath: string = keptWordsListPath()): Promise<KnownWords> {
	let listText = "";

	try {
		listText = await readFile(keptPath, "utf8");
	} catch {
		// A missing or unreadable list keeps nothing, so the words parsed below are empty.
	}

	const words = new Set<string>();

	for (const word of lowerCasedLines(listText)) {
		if (word.startsWith("#")) {continue;}

		words.add(word);
	}

	const dictionary = loadDictionaryWords();

	for (const word of sessionAgentWords(sessionBranch, dictionary)) {
		words.add(word);
	}

	return {
		touchesKeptWord: (text) => holdsKeptWord(text, words),
		isKeptWord: (word) => words.has(word.toLowerCase()),
		isInDictionary: (word) => dictionary.has(word.toLowerCase()),
	};
}

/**
 * The Dictionary's words, read from the word list the package ships and held for the rest of this
 * pi process, so a pi session reads the file once however many prompts it fixes. A list that
 * cannot be read is an empty Dictionary: the prompt goes on with nothing in it rather than
 * stopping on a broken package.
 */
function loadDictionaryWords(): ReadonlySet<string> {
	if (dictionaryWords !== undefined) {return dictionaryWords;}

	let text = "";

	try {
		text = readFileSync(wordListPath, "utf8");
	} catch {
		// An unreadable Dictionary holds no words, so every word is looked up as before.
	}

	dictionaryWords = new Set(lowerCasedLines(text));

	return dictionaryWords;
}

/** The non-empty lines of `text`, trimmed and lower-cased: how both word lists are read. */
function lowerCasedLines(text: string): Array<string> {
	return text
		.split("\n")
		.map((line) => line.trim().toLowerCase())
		.filter((line) => line.length > 0);
}

/** Whether `text` holds one of `words` as a whole word, on either side of which no word character sits. */
function holdsKeptWord(text: string, words: ReadonlySet<string>): boolean {
	const lowered = text.toLowerCase();

	for (const word of words) {
		let at = lowered.indexOf(word);

		while (at >= 0) {
			const before = at > 0 ? lowered[at - 1] : undefined;
			const after = lowered[at + word.length];
			const wholeBefore = before === undefined || !WORD_CHARACTER.test(before);
			const wholeAfter = after === undefined || !WORD_CHARACTER.test(after);

			if (wholeBefore && wholeAfter) {return true;}

			at = lowered.indexOf(word, at + 1);
		}
	}

	return false;
}

/**
 * The Kept words the session's agent wrote: every word in the assistant messages on
 * `sessionBranch` that is not in the Dictionary, lower-cased. An assistant message contributes
 * its text parts and the string values in its tool calls' arguments; the Boss's messages, tool
 * results and every other entry contribute nothing, so a word only the Boss wrote, or only a
 * tool returned, never counts. An ordinary English word the agent wrote does not count either,
 * so a real-word typo such as `form` for `from` is still fixed.
 */
function sessionAgentWords(sessionBranch: ReadonlyArray<SessionBranchEntry>, dictionary: ReadonlySet<string>): Set<string> {
	const words = new Set<string>();

	for (const entry of sessionBranch) {
		const message = entry.message;

		if (message?.role !== "assistant") {continue;}

		for (const agentText of assistantTexts(message)) {
			for (const word of agentText.match(WORD_IN_TEXT) ?? []) {
				const lowered = word.toLowerCase();

				if (!HAS_LETTER.test(lowered) || dictionary.has(lowered)) {continue;}

				words.add(lowered);
			}
		}
	}

	return words;
}

/**
 * The text parts of one assistant message, never its tool calls: a string content whole, and
 * each part of type text carrying a string. Exported for `./weekly-harvest.ts`, which counts
 * only an agent's own text, where the session words above also count the string values in
 * tool call arguments.
 */
export function assistantTextParts(message: AssistantMessageSlice): Array<string> {
	const { content } = message;

	if (typeof content === "string") {return [content];}

	if (!Array.isArray(content)) {return [];}

	const texts: Array<string> = [];

	for (const part of content) {
		const item: unknown = part;

		if (typeof item !== "object" || item === null || !("type" in item)) {continue;}

		if (item.type === "text" && "text" in item && typeof item.text === "string") {
			texts.push(item.text);
		}
	}

	return texts;
}

/** The texts one assistant message carries: its text parts, and every string value in its tool calls' arguments. */
function assistantTexts(message: AssistantMessageSlice): Array<string> {
	const texts = assistantTextParts(message);
	const { content } = message;

	if (!Array.isArray(content)) {return texts;}

	for (const part of content) {
		const item: unknown = part;

		if (typeof item !== "object" || item === null || !("type" in item)) {continue;}

		if (item.type === "toolCall" && "arguments" in item && isJsonValue(item.arguments)) {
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
