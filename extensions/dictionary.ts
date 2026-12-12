/**
 * The Dictionary: the English word list the package ships (sindresorhus's `word-list` package,
 * MIT, about 274,000 words), loaded once per pi process and checked ignoring case. Its one job
 * is the real-name lookup skip in `./real-names.ts`: an ordinary English word is never offered a
 * real name close to it, while a misspelt name that is in no Dictionary still finds its file.
 */
import { readFileSync } from "node:fs";
import wordListPath from "word-list";

/** The Dictionary's words, loaded on first use and then held for the rest of this pi process. */
let dictionaryWords: ReadonlySet<string> | undefined;

/** Whether `word` is in the Dictionary, ignoring case. The Dictionary loads on first use. */
export function isInDictionary(word: string): boolean {
	return loadDictionaryWords().has(word.toLowerCase());
}

/**
 * The Dictionary's words, read from the word list the package ships and held for the rest of this
 * pi process, so a pi session reads the file once however many prompts it checks. A list that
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

	dictionaryWords = new Set(
		text
			.split("\n")
			.map((line) => line.trim().toLowerCase())
			.filter((line) => line.length > 0),
	);

	return dictionaryWords;
}
