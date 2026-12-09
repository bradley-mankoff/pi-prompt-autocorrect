/**
 * Known words: the words the Fixer must never change, the ordinary English words it need not
 * look up among real names, and the questions every caller asks about them.
 *
 * A Kept word is a word on the Kept words list: the plain-text file beside the Correction log,
 * outside every repo, that the Boss edits by hand. The package ships no Kept words, so a
 * missing list keeps nothing. The Dictionary is sindresorhus's `word-list` package (MIT), the
 * English word list the package ships, loaded once per pi process and checked case-insensitively.
 * Later work adds the session's agent words behind this same question, so the Fixer and
 * real-name lookup ask here and never know where a known word came from.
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

/** A character that joins a word: a letter, a digit, an apostrophe, a hyphen or an underscore. */
const WORD_CHARACTER = /[\p{L}\p{N}'_-]/u;

/** The Dictionary's words, loaded on first use and then kept for the rest of this pi process. */
let dictionaryWords: ReadonlySet<string> | undefined;

/** The Kept words list's one file, outside every repo: under XDG_DATA_HOME, or ~/.local/share. */
export function keptWordsListPath(): string {
	const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");

	return join(dataHome, "pi-prompterize", "kept-words.txt");
}

/**
 * Read the Kept words list and answer with the known words. A list that cannot be read is an empty
 * list: the prompt goes on with nothing kept rather than stopping on a broken file.
 */
export async function loadKnownWords(): Promise<KnownWords> {
	let listText = "";

	try {
		listText = await readFile(keptWordsListPath(), "utf8");
	} catch {
		// A missing or unreadable list keeps nothing, so the words parsed below are empty.
	}

	const words = new Set<string>();

	for (const word of lowerCasedLines(listText)) {
		if (word.startsWith("#")) {continue;}

		words.add(word);
	}

	const dictionary = loadDictionaryWords();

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
