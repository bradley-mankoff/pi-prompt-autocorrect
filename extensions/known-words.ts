/**
 * Known words: the words the Fixer must never change, and the one question every caller asks
 * about them, whether a text touches a Kept word.
 *
 * A Kept word is a word on the Kept words list: the plain-text file beside the Correction log,
 * outside every repo, that the Boss edits by hand. The package ships no Kept words, so a
 * missing list keeps nothing. Later work adds the Dictionary and the session's agent words
 * behind this same question, so the Fixer and real-name lookup ask here and never know where
 * a kept word came from.
 *
 * The list is `$XDG_DATA_HOME/pi-prompterize/kept-words.txt`, falling back to
 * `~/.local/share/pi-prompterize/kept-words.txt` when `XDG_DATA_HOME` is unset: the same folder
 * as the Correction log. One word per line; blank lines and lines starting with `#` are
 * ignored, and matching ignores case. A missing or unreadable list is treated as empty, so a
 * broken file never stops a prompt.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** The Kept words one Fixer run answers with. */
export type KeptWords = {
	/**
	 * Whether `text` holds a Kept word as a whole word, ignoring case: a typo fix whose `from`
	 * holds one, a possibly hint whose word is one, and a suspect word that is one all touch a
	 * Kept word, while a kept word buried inside a longer word does not.
	 */
	touchesKeptWord(text: string): boolean;
};

/** A character that joins a word: a letter, a digit, an apostrophe, a hyphen or an underscore. */
const WORD_CHARACTER = /[\p{L}\p{N}'_-]/u;

/** The Kept words list's one file, outside every repo: under XDG_DATA_HOME, or ~/.local/share. */
export function keptWordsListPath(): string {
	const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");

	return join(dataHome, "pi-prompterize", "kept-words.txt");
}

/**
 * Read the Kept words list and answer with its words. A list that cannot be read is an empty
 * list: the prompt goes on with nothing kept rather than stopping on a broken file.
 */
export async function loadKeptWords(): Promise<KeptWords> {
	let listText = "";

	try {
		listText = await readFile(keptWordsListPath(), "utf8");
	} catch {
		// A missing or unreadable list keeps nothing, so the words parsed below are empty.
	}

	const words = new Set<string>();

	for (const line of listText.split("\n")) {
		const word = line.trim().toLowerCase();

		if (word.length === 0 || word.startsWith("#")) {continue;}

		words.add(word);
	}

	return { touchesKeptWord: (text) => holdsKeptWord(text, words) };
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
