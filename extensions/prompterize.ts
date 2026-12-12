/**
 * pi-prompterize: the Fixer sends each typed prompt to a cheap, fast model that maps near-miss
 * file and symbol names to the repo's real names before the main agent reads it; it fixes no
 * ordinary spelling. The Boss's words are the only thing that changes; nothing is added to the
 * prompt to say what changed. When no word in the prompt has a close real name, no model call
 * is made at all: the prompt reaches the main agent exactly as typed, and the Correction log
 * records the pass as unchanged with no model name.
 *
 * A typed prompt that was not skipped also gets the Clarity note in its run's system prompt,
 * so the main agent knows to act at once on a clear prompt and to ask one Question round
 * when it is unclear.
 *
 * Each Fixer run, and each Question round the Clarity note leads to, also goes to the Correction
 * log, one JSONL file outside every repo, for a later, smarter model to study the Boss's typing
 * and his unclear prompts. The log is a study aid: when it cannot be written, the prompt still
 * goes on.
 *
 * Text the Boss wrote or chose on purpose is never the Fixer's to change: each code fence, inline
 * code span, blockquote line, URL, @ reference and quotation is swapped for a random placeholder
 * before the model call, and put back byte for byte after it. A reply that mishandles a placeholder is
 * rejected by a plain string comparison, and the prompt goes on as typed with the run logged as
 * an error. The reply's text must also match its own changes list: the prompt with each listed
 * fix applied once, in order, and each possibly hint added after its word. Anything else, even an
 * unreported whitespace change, is rejected the same way.
 *
 * After the guard passes, the extension undoes each change that touches a Kept word (see
 * `./known-words.ts`) — a word on the Kept words list, or a word the main agent wrote earlier
 * in this session that is not in the Dictionary — keeping the reply's other changes: the text
 * the main agent receives is built from the checked text by swapping each undone change back
 * to its typed text at the place the guard's application recorded for it, and the Correction
 * log marks each Undone change with `"undone": "kept word"`.
 *
 * While the Fixer's model runs, pi's status line shows "fixing prompt…", and Esc aborts the call.
 * The prompt then goes on as typed and the Correction log records the run as cancelled with the
 * time waited. The status is cleared however the call ends.
 *
 * When a pi session starts, the Weekly harvest may run in the background (see
 * `./weekly-harvest.ts`): it is launched here without awaiting it, with this pi's sessions root
 * and the Kept words list's path captured now, so it never delays a prompt and a failed harvest
 * costs nothing. A pi with no session folder to read -- an in-memory session -- has no sessions
 * root, so no harvest runs for it.
 *
 * The seam is the real pi session (see tests/prompterize.test.ts): this file wires pi's
 * `input`, `before_agent_start` and `agent_end` events to the Fixer, the Clarity note and the
 * Correction log, and the Fixer speaks to its model through `ctx.modelRegistry.streamSimple()`,
 * so pi's own credentials are used. The call names the pi session's id, because opencode's
 * providers answer 400 MissingSessionID unless the request carries a session to route by.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { closeRealNames } from './real-names.ts';
import type { RealNameMatch } from './real-names.ts';
import { keptWordsListPath, loadKnownWords } from './known-words.ts';
import type { KnownWords } from './known-words.ts';
import { runWeeklyHarvest } from './weekly-harvest.ts';

/** The thinking levels pi offers, as the prompterize settings accept them. */
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const THINKING_LEVELS: ReadonlyArray<ThinkingLevel> = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** What pi's settings.json holds under the prompterize key. */
type PrompterizeSettings = {
	fixer?: { enabled?: boolean; model?: string; thinkingLevel?: string };
	clarity?: { enabled?: boolean };
};

/**
 * pi's effective settings as `pi.getSettings()` returns them. The alias exists because pi's
 * own `Settings` type does not name the `prompterize` key and is not exported from the package.
 */
type PiSettings = ReturnType<ExtensionAPI["getSettings"]>;

/** The Fixer's resolved settings, after defaults and validation. */
type FixerSettings = { enabled: boolean; model: string; thinkingLevel: ThinkingLevel };

const DEFAULT_FIXER: FixerSettings = {
	enabled: true,
	model: "opencode-go/deepseek-v4.1-flash",
	thinkingLevel: "low",
};

/**
 * The Clarity note, adapted from severity1's claude-code-prompt-improver evaluation wrapper.
 *
 * MIT License
 *
 * Copyright (c) 2025 severity1
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * The note goes into the system prompt of a run started by a typed prompt that was not
 * skipped. It asks the main agent to judge the prompt before acting, to look things up for
 * itself, and to ask one Question round in the grilling skill's format when the prompt is
 * unclear. A clear prompt costs one judgement and no question.
 */
const CLARITY_NOTE = `Clarity note: before acting, judge whether this prompt is clear enough to act on.

- If it is clear, or the context makes the intent plain, proceed at once and do the work. Do not ask anything.
- If it is not clear, first look up what you can find for yourself: the code, the docs, the Beads and the conversation so far. Then ask exactly one Question round in the grilling skill's format: numbered questions, each with a suggested answer, worded so "yes" accepts every suggestion. Wait for the answer before working. Ask only what the Boss alone can answer.
- If the prompt starts a whole new feature or project, run the grilling skill in full instead of a single Question round.

Do not add or call a tool for this; ask the questions in your reply.`;

/** A mapping the Fixer made: the word as typed, and the real name it maps to. */
type NameMapping = { from: string; to: string; undone?: "kept word" };

/** A possibly hint the Fixer added: the word as typed, and the real names close to it. */
type PossiblyHint = { word: string; possibly: Array<string>; undone?: "kept word" };

/**
 * One entry in the Fixer's changes list: a mapping it made, or a word it left as typed with a
 * possibly hint naming the real names close to it.
 */
type FixerChange = NameMapping | PossiblyHint;

/** What the Fixer's model replies with: the prompt with its mappings applied, and each change it made. */
type FixerReply = { text: string; changes: Array<FixerChange> };

/** How a Fixer run ended, as the Correction log records it. */
type FixerOutcome = "fixed" | "unchanged" | "error" | "cancelled";

/** One Fixer run: when it started, how long it took, and what came of it. */
type FixerRun = {
	/** When the Boss's prompt arrived, ISO 8601. */
	time: string;
	/** How long the run took, in milliseconds: the model call's wait, or the lookup alone when no call was made. */
	durationMs: number;
	/** The Fixer's model that ran, or an empty string when no model call was made. */
	model: string;
	outcome: FixerOutcome;
	/** The text the prompt goes on as: the reply's, or the prompt as typed when the run failed. */
	fixed: string;
	changes: Array<FixerChange>;
	error?: string;
};

/**
 * One Fixer run as the Correction log keeps it: the run itself, plus where and with what it
 * ran and the text it started from.
 */
type FixerRecord = FixerRun &
	RepoFacts & {
		id: string;
		sessionId: string;
		thinkingLevel: ThinkingLevel;
		original: string;
	};

/**
 * The prompt that caused a Question round: the id of its Fixer record when the Fixer ran, or no
 * id when the Fixer is off. The prompt itself is kept either way, so a study of the log can read
 * which prompt was unclear without first finding the Fixer record.
 */
type QuestionRoundCause = { fixerRecordId?: string; prompt: string };

/** A Question round the agent asked and the Boss has not yet answered, and the prompt that caused it. */
type PendingQuestionRound = QuestionRoundCause & { questions: Array<string> };

/**
 * One Question round as the Correction log keeps it: its own id, the prompt that caused it, the
 * questions and the Boss's answers, and the repo facts a Fixer record carries.
 */
type QuestionRoundRecord = RepoFacts &
	PendingQuestionRound & {
		id: string;
		answers: string;
	};

const INSTRUCTIONS = `You are the Fixer in pi-prompterize. Map near-miss names in the user's prompt to the repo's real names.

Rules:
- Map a word to a listed real name only when that real name is clearly the name the user meant: replace the word with that real name. Change no other word.
- Fix no spelling: change no word that has no listed real name, and do not correct ordinary spelling, capitalisation or grammar. Do not reword, reorder, shorten, expand or add content.
- Keep the user's meaning, language, punctuation, capitalisation and layout as they are apart from the mappings.
- Text in a placeholder such as ⟦prompterize:...⟧ was written or chosen by the user on purpose. Copy each placeholder exactly once, exactly as it is, and add no placeholder of your own.
- Some real names from the repo may be listed below, each beside a word that is close to it. When one of them is clearly the name the user meant, replace the word with that real name.
- When no given real name is a confident match for a word, keep the word exactly as typed and add a possibly hint right after it, with one space before the hint, naming the close real names: "(possibly A or B)". Use the word "possibly" and never "likely".
- Reply with JSON only, with no code fence and no explanation, in exactly this shape:
{"text":"<the prompt with its mappings applied>","changes":[{"from":"<the text as typed>","to":"<the real name>"},{"word":"<the word as typed>","possibly":["<real name>"]}]}
- The changes list holds one entry for each mapping, in the order the mappings appear in the prompt, with the word as typed and the real name it maps to. When the same mapped word appears more than once, list it once for each place. A possibly hint gets its own entry, with the word as typed and the real names close to it.`;

/**
 * The real names the Fixer's model is given, each beside the typed word it is close to, or nothing
 * when no word found a close name. Only these close matches go to the model: never the repo's
 * whole file list or symbol list, and never the conversation.
 */
function realNameSection(matches: Array<RealNameMatch>): string {
	if (matches.length === 0) {return "";}

	const lines = matches.map(({ word, names }) => `- ${word}: ${names.join(", ")}`);

	return `Real names from this repo that are close to words in the prompt. A word may be a misspelling of one of its names:\n${lines.join("\n")}`;
}

/** The prompterize settings pi holds, before any default is filled in. */
function prompterizeSettings(settings: PiSettings): PrompterizeSettings {
	// pi's Settings type names only pi's own keys, so this extension's section is read with `in`
	// and each field is kept only when it already has the type the settings declare.
	const section: unknown = "prompterize" in settings ? settings.prompterize : undefined;

	if (typeof section !== "object" || section === null) {return {};}

	const result: PrompterizeSettings = {};
	const fixer: unknown = "fixer" in section ? section.fixer : undefined;

	if (typeof fixer === "object" && fixer !== null) {
		result.fixer = {
			enabled: "enabled" in fixer && typeof fixer.enabled === "boolean" ? fixer.enabled : undefined,
			model: "model" in fixer && typeof fixer.model === "string" ? fixer.model : undefined,
			thinkingLevel: "thinkingLevel" in fixer && typeof fixer.thinkingLevel === "string" ? fixer.thinkingLevel : undefined,
		};
	}

	const clarity: unknown = "clarity" in section ? section.clarity : undefined;

	if (typeof clarity === "object" && clarity !== null) {
		result.clarity = { enabled: "enabled" in clarity && typeof clarity.enabled === "boolean" ? clarity.enabled : undefined };
	}

	return result;
}

/** The Fixer's resolved settings, after defaults and validation. */
function fixerSettings(settings: PiSettings): FixerSettings {
	const fixer = prompterizeSettings(settings).fixer ?? {};
	const thinkingLevel = THINKING_LEVELS.find((level) => level === fixer.thinkingLevel) ?? DEFAULT_FIXER.thinkingLevel;

	return {
		enabled: typeof fixer.enabled === "boolean" ? fixer.enabled : DEFAULT_FIXER.enabled,
		model: typeof fixer.model === "string" && fixer.model.length > 0 ? fixer.model : DEFAULT_FIXER.model,
		thinkingLevel,
	};
}

/** Whether runs started by a typed prompt carry the Clarity note; on unless the settings say otherwise. */
function clarityEnabled(settings: PiSettings): boolean {
	return prompterizeSettings(settings).clarity?.enabled ?? true;
}

/** A model name split into its provider and id, as pi names a model in settings. */
type ModelReference = { provider: string; id: string };

/** Split "provider/model" at its first slash, as pi names a model in settings. */
function splitModel(model: string): ModelReference {
	const slash = model.indexOf("/");

	if (slash <= 0 || slash === model.length - 1) {throw new Error(`the Fixer's model ${model} is not provider/id`);}

	return { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

/** The text of an assistant message, from its text parts alone. */
const textOf = (message: { content: Array<{ type: string; text?: string }> }): string =>
	message.content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("");

/** The agent's final reply in a run: the text of its last assistant message. */
function finalReplyText(messages: ReadonlyArray<{ role: string; content?: unknown }>): string {
	const last = messages.filter((message) => message.role === "assistant").at(-1);

	if (last === undefined || !Array.isArray(last.content)) {return "";}

	// The content is an array of unknown parts; each part is kept only when it is a text part
	// carrying a string, which is all the text below reads.
	const content: Array<{ type: string; text?: string }> = [];

	for (const part of last.content) {
		const item: unknown = part;

		if (typeof item !== "object" || item === null || !("type" in item) || !("text" in item)) {continue;}

		const { type, text } = item;

		if (type === "text" && typeof text === "string") {content.push({ type, text });}
	}

	return textOf({ content });
}

/**
 * A question in the grilling skill's format: the ❓ mark followed by a numbered, bold question.
 * The number runs across the whole grilling, so the marker carries whatever number it reached.
 */
const QUESTION_MARKER = /❓\s*\*\*Q\d+\*\*/;

/**
 * The questions of the Question round in an agent reply, each with its body and suggested answer,
 * or nothing when the reply holds no Question round. The marker starts each question and a rule or
 * the closing "For your information" section ends the last one, so no context outside the round
 * lands in the record.
 */
function questionRoundIn(reply: string): Array<string> {
	const questions: Array<string> = [];
	let current: Array<string> | null = null;

	const finish = (): void => {
		if (current === null) {return;}

		const question = current.join("\n").trim();

		if (question.length > 0) {questions.push(question);}

		current = null;
	};

	for (const line of reply.split("\n")) {
		if (QUESTION_MARKER.test(line)) {
			finish();
			current = [line];
			continue;
		}

		if (current === null) {continue;}

		if (line.trim() === "---" || /^\s*\*\*For your information\*\*/i.test(line)) {
			finish();
			continue;
		}

		current.push(line);
	}

	finish();

	return questions;
}

/** The Fixer's reply as JSON, with the code fence a model sometimes adds removed. */
function parseReply(raw: string): FixerReply {
	const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
	const parsed: unknown = JSON.parse(text);

	if (typeof parsed !== "object" || parsed === null) {throw new Error("the Fixer's reply is not an object");}

	// Each field is read only after an `in` check proves it is there, so a reply with no text
	// and a reply with no changes list fail with the same errors as before.
	const fixed: unknown = "text" in parsed ? parsed.text : undefined;

	if (typeof fixed !== "string") {throw new Error("the Fixer's reply has no text");}

	const changes: unknown = "changes" in parsed ? parsed.changes : undefined;

	if (!Array.isArray(changes)) {throw new Error("the Fixer's reply has no changes list");}

	return {
		text: fixed,
		changes: changes.map((entry) => {
			assertFixerChange(entry);

			return entry;
		}),
	};
}

/**
 * Assert that a JSON value is one entry of the Fixer's changes list: a mapping, or a word left
 * as typed with a Possibly hint. The assertion is the boundary parser for the untrusted reply:
 * a value that is neither fails here with the same errors the parser always gave.
 */
function assertFixerChange(value: unknown): asserts value is FixerChange {
	if (typeof value !== "object" || value === null) {throw new Error("a change is not an object");}

	// Each field is read only after an `in` check proves it is there: a from/to pair of strings
	// wins, then a word with a list of real names, and anything else is neither.
	if ("from" in value && "to" in value && typeof value.from === "string" && typeof value.to === "string") {return;}

	if (
		"word" in value &&
		"possibly" in value &&
		typeof value.word === "string" &&
		Array.isArray(value.possibly) &&
		value.possibly.every((name) => typeof name === "string")
	) {
		return;
	}

	throw new Error("a change is neither a from/to pair nor a possibly hint");
}

/** Half-open `[start, stop)`: where a line or a span starts, and where it ends. */
type Range = { start: number; stop: number };

/** One protected span, and the placeholder that stands in for it in the Fixer's request. */
type ProtectedSpan = { placeholder: string; span: string };

/** The prompt as the Fixer's model sees it, and the spans its placeholders stand for. */
type ProtectedPrompt = { text: string; spans: Array<ProtectedSpan> };

/** The marks that fence a placeholder, so the request and the guard cannot spell one differently. */
const PLACEHOLDER_OPEN = "⟦prompterize:";
const PLACEHOLDER_CLOSE = "⟧";

/**
 * The pattern every placeholder follows: the open mark, a hex token random to one request, the span's
 * index and the close mark. A reply may carry no token of this shape except the ones this request
 * made, so the guard can tell a placeholder the model invented from ordinary text. It is built from
 * the same marks the request is built from, so the two cannot drift apart.
 */
const PLACEHOLDER_PATTERN = new RegExp(`${PLACEHOLDER_OPEN}[0-9a-f]+:\\d+${PLACEHOLDER_CLOSE}`, "g");

/**
 * One prompt's claimed spans: the mask says which characters an earlier kind already holds, and the
 * ranges are the spans themselves. Kinds claim in turn, and a caller never sees the mask.
 */
type SpanClaims = {
	/** Take `[start, stop)` as one span, unless a span claimed earlier already holds part of it. */
	take(start: number, stop: number): boolean;
	/**
	 * Take `[start, stop)` whole, dropping every span claimed earlier that sits wholly inside it,
	 * so those spans become part of this one. Refused, taking nothing, when a claimed span reaches
	 * past either end of `[start, stop)`, because that span also holds text outside it.
	 */
	takeContaining(start: number, stop: number): boolean;
	/** Whether the character at `index` sits inside a claimed span. */
	holds(index: number): boolean;
	/** Every claimed span, in the order it was taken. */
	readonly ranges: Array<Range>;
};

/** The claims of one prompt, `length` characters long, with nothing claimed yet. */
function spanClaims(length: number): SpanClaims {
	const covered = new Uint8Array(length);
	const ranges: Array<Range> = [];

	/** Mark `[start, stop)` covered and record it as one claimed span. */
	const claimRange = (start: number, stop: number): boolean => {
		if (stop <= start) {return false;}

		for (let i = start; i < stop; i += 1) {covered[i] = 1;}

		ranges.push({ start, stop });

		return true;
	};

	return {
		take(start, stop) {
			if (stop <= start) {return false;}

			for (let i = start; i < stop; i += 1) {if (covered[i] === 1) {return false;}}

			return claimRange(start, stop);
		},
		takeContaining(start, stop) {
			if (stop <= start) {return false;}

			for (const range of ranges) {
				const overlaps = range.start < stop && start < range.stop;

				if (overlaps && (range.start < start || range.stop > stop)) {return false;}
			}

			for (let index = ranges.length - 1; index >= 0; index -= 1) {
				const range = ranges[index];

				if (range !== undefined && range.start >= start && range.stop <= stop) {ranges.splice(index, 1);}
			}

			return claimRange(start, stop);
		},
		holds: (index) => covered[index] === 1,
		ranges,
	};
}

/** Where each line of the prompt starts, and where its newline or the prompt ends. */
function linesOf(text: string): Array<Range> {
	const lines: Array<Range> = [];
	let start = 0;

	while (start <= text.length) {
		const newline = text.indexOf("\n", start);
		const stop = newline < 0 ? text.length : newline;
		lines.push({ start, stop });

		if (newline < 0) {break;}

		start = newline + 1;
	}

	return lines;
}

/**
 * Swap each protected span for its own placeholder, so the Fixer's model can fix the words around
 * them but never touch them. The spans are claimed in turn, earlier kinds first, so a blockquote
 * line keeps the inline code inside it and a code fence keeps the URL-shaped text inside it.
 * Placeholders carry a token random to this request, so a reply can only ever answer this prompt.
 */
function protectSpans(prompt: string): ProtectedPrompt {
	const token = randomBytes(6).toString("hex");
	const claims = spanClaims(prompt.length);
	claimFencedBlocks(prompt, claims);
	claimBlockquoteLines(prompt, claims);
	claimInlineCode(prompt, claims);
	claimUrls(prompt, claims);
	claimAtReferences(prompt, claims);
	claimQuotations(prompt, claims);
	const ranges = [...claims.ranges].sort((left, right) => left.start - right.start);
	const spans: Array<ProtectedSpan> = [];
	let text = "";
	let end = 0;

	for (const { start, stop } of ranges) {
		const placeholder = `${PLACEHOLDER_OPEN}${token}:${spans.length}${PLACEHOLDER_CLOSE}`;
		spans.push({ placeholder, span: prompt.slice(start, stop) });
		text += prompt.slice(end, start) + placeholder;
		end = stop;
	}

	return { text: text + prompt.slice(end), spans };
}

/**
 * Claim each code fence, from its opening line through its closing line, or through the prompt's
 * end when it has no closing line. A closing fence is at least as long as its opener and carries
 * nothing else.
 */
function claimFencedBlocks(text: string, claims: SpanClaims): void {
	let open: { start: number; fence: string } | undefined;

	for (const line of linesOf(text)) {
		const body = text.slice(line.start, line.stop);
		const fence = /^\s*(`{3,}|~{3,})/.exec(body)?.[1];

		if (open === undefined) {
			if (fence !== undefined) {open = { start: line.start, fence };}

			continue;
		}

		const closes = fence !== undefined && fence[0] === open.fence[0] && fence.length >= open.fence.length && body.trim() === fence;

		if (!closes) {continue;}

		claims.take(open.start, line.stop);
		open = undefined;
	}

	if (open !== undefined) {claims.take(open.start, text.length);}
}

/** Claim each blockquote line whole: the Boss quoted that text, so none of it is the Fixer's. */
function claimBlockquoteLines(text: string, claims: SpanClaims): void {
	for (const line of linesOf(text)) {
		if (/^\s*>/.test(text.slice(line.start, line.stop))) {claims.take(line.start, line.stop);}
	}
}

/**
 * Claim each inline code span: a run of backticks, its text, and a closing run of the same length.
 * A run with no partner is ordinary text, and a partner inside a fence or another span is not one
 * this span may use.
 */
function claimInlineCode(text: string, claims: SpanClaims): void {
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] !== "`" || claims.holds(i)) {continue;}

		let length = 0;

		while (text[i + length] === "`") {length += 1;}

		for (let j = i + length; j < text.length; ) {
			if (text[j] !== "`") {
				j += 1;
				continue;
			}

			if (claims.holds(j)) {break;}

			let closing = 0;

			while (text[j + closing] === "`") {closing += 1;}

			if (closing !== length) {
				j += closing;
				continue;
			}

			if (claims.take(i, j + closing)) {i = j + closing - 1;}

			break;
		}
	}
}

/**
 * Claim each http(s) URL, leaving the sentence's punctuation and any unbalanced closing bracket
 * outside. A curly quote mark ends a URL just as a straight one does, so a URL at the end of a
 * curly quotation cannot swallow that quotation's closing mark.
 */
function claimUrls(text: string, claims: SpanClaims): void {
	for (const match of text.matchAll(/https?:\/\/[^\s<>"'`“”]+/g)) {
		const start = match.index;
		let stop = start + match[0].length;

		while (stop > start && ".,;:!?'\"".includes(text[stop - 1])) {stop -= 1;}

		for (const [opening, closing] of [
			["(", ")"],
			["[", "]"],
		]) {
			while (stop > start && text[stop - 1] === closing) {
				const url = text.slice(start, stop - 1);

				if (url.split(opening).length > url.split(closing).length) {break;}

				stop -= 1;
			}
		}

		claims.take(start, stop);
	}
}

/** Claim each @ reference, such as @src/file.ts, but never the @ of an email address. */
function claimAtReferences(text: string, claims: SpanClaims): void {
	for (const match of text.matchAll(/@[A-Za-z0-9_][A-Za-z0-9_./-]*/g)) {
		const start = match.index;

		if (start > 0 && /[\w.+-]/.test(text[start - 1])) {continue;}

		claims.take(start, start + match[0].length);
	}
}

/**
 * Claim each quotation whole: text from a straight `"` or a curly “ opening double quote to
 * the next matching closing quote (`"` or `”`) on the same line, quote marks included. An
 * unpaired quote mark protects nothing, and a quote mark a span claimed earlier already holds --
 * inside a code span, say -- neither starts nor ends a quotation here, because quotations are
 * claimed last. A quotation takes the spans claimed earlier inside it (a URL, an `@` reference
 * or a code span the Boss quoted) into itself, so the whole quotation is protected; when an
 * earlier span reaches past the closing quote, the quotation claims nothing. Either way the
 * closing quote is never read again as an opening quote, so it cannot pair with the next
 * quotation's opening quote and lock away the text between them.
 */
function claimQuotations(text: string, claims: SpanClaims): void {
	for (let i = 0; i < text.length; i += 1) {
		if (claims.holds(i)) {continue;}

		const closingQuote = text[i] === '"' ? '"' : text[i] === "“" ? "”" : undefined;

		if (closingQuote === undefined) {continue;}

		let stop = i + 1;

		while (stop < text.length && text[stop] !== "\n") {
			if (text[stop] === closingQuote && !claims.holds(stop)) {break;}

			stop += 1;
		}

		// No matching closing quote on this line, so this quote mark pairs with nothing.
		if (stop >= text.length || text[stop] !== closingQuote) {continue;}

		claims.takeContaining(i, stop + 1);
		i = stop;
	}
}

/**
 * Check the Fixer's reply against the placeholders this request made: each must appear exactly
 * once, unchanged, and the reply must invent none of its own. This is a plain string comparison,
 * not a model's judgement, so a reply that fails it can be rejected outright.
 */
function checkPlaceholders(reply: string, spans: Array<ProtectedSpan>): void {
	for (const { placeholder } of spans) {
		const kept = reply.split(placeholder).length - 1;

		if (kept !== 1) {throw new Error(`the Fixer's reply must keep each protected placeholder exactly once, unchanged: ${placeholder} appears ${kept} times`);}
	}

	const known = new Set(spans.map(({ placeholder }) => placeholder));

	for (const found of reply.match(PLACEHOLDER_PATTERN) ?? []) {
		if (!known.has(found)) {throw new Error(`the Fixer's reply invented the placeholder ${found}`);}
	}
}

/** A letter or digit, in any script, for the whole-word checks below. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Whether one character is a letter or a digit, for the whole-word checks below. */
function isLetterOrDigit(character: string | undefined): boolean {
	return character !== undefined && LETTER_OR_DIGIT.test(character);
}

/**
 * The whole character just before `index` in `text`, or nothing when `index` is at the start: a
 * character held in two UTF-16 units (a letter outside the basic multilingual plane, say) comes
 * back as both units, never as the trailing half alone, which is not a letter or a digit.
 */
function characterBefore(text: string, index: number): string | undefined {
	if (index <= 0) {return undefined;}

	const code = text.codePointAt(index - 1);

	// The unit before `index` is the trailing half of a two-unit character, which starts one unit earlier.
	return code !== undefined && code >= 0xdc_00 && code <= 0xdf_ff ? text.slice(index - 2, index) : text.slice(index - 1, index);
}

/** The whole character at `index` in `text`, or nothing when `index` is past the end. */
function characterAt(text: string, index: number): string | undefined {
	const code = text.codePointAt(index);

	return code === undefined ? undefined : String.fromCodePoint(code);
}

/**
 * The first whole-word occurrence of `needle` in `text` at or after `fromIndex`, or -1 when there
 * is none. Whole word means: when the needle starts with a letter or digit, the character before
 * the occurrence is not a letter or digit (or there is none), and when it ends with a letter or
 * digit, the character after the occurrence is not one either. A needle that starts or ends with
 * any other character carries no check on that side, so ".ts" or "teh," may sit beside letters.
 */
function firstWholeWordOccurrence(text: string, needle: string, fromIndex: number): number {
	if (needle.length === 0) {return -1;}

	const startsWithLetterOrDigit = isLetterOrDigit(characterAt(needle, 0));
	const endsWithLetterOrDigit = isLetterOrDigit(characterBefore(needle, needle.length));
	let at = text.indexOf(needle, fromIndex);

	while (at >= 0) {
		const beforeIsWholeWordBoundary = !startsWithLetterOrDigit || !isLetterOrDigit(characterBefore(text, at));
		const after = at + needle.length;
		const afterIsWholeWordBoundary = !endsWithLetterOrDigit || !isLetterOrDigit(characterAt(text, after));

		if (beforeIsWholeWordBoundary && afterIsWholeWordBoundary) {return at;}

		at = text.indexOf(needle, at + 1);
	}

	return -1;
}

/** Where one change landed when the changes were applied: where its inserted text starts in the applied text, how long that inserted text is, and the typed text it stands in for (nothing for a possibly hint, which replaces nothing). */
type ChangePlacement = { at: number; insertedLength: number; typedText: string };

/** The text with every listed change applied, and where each change landed in it. */
type AppliedChanges = { text: string; placements: Array<ChangePlacement> };

/**
 * Apply each listed change to `request`, in order, and return the resulting text with where each
 * change landed: each mapping replaces its `from`, and each possibly hint is added right after
 * its word. Every change applies at the first whole-word occurrence of its text at or after the
 * end of the previous change, so a mapping of "i" to "I" lands on the word i, never on the i inside
 * "is", and a hint for "ding" lands after the word ding, never inside "dings". A change whose
 * text the prompt does not contain at or after the previous change throws, naming the missing
 * text. The guard calls this to check a reply, and undoing a change later swaps it back at the
 * place recorded here, so the two can never disagree about where a change lands.
 */
function applyChanges(request: string, changes: Array<FixerChange>): AppliedChanges {
	let applied = request;
	let searchFrom = 0;
	const placements: Array<ChangePlacement> = [];

	for (const change of changes) {
		const isNameMapping = "from" in change;
		const needle = isNameMapping ? change.from : change.word;
		const at = firstWholeWordOccurrence(applied, needle, searchFrom);

		if (at < 0) {
			throw new Error(
				isNameMapping
					? `the Fixer's changes list names a mapping the prompt does not contain: ${JSON.stringify(change.from)}`
					: `the Fixer's changes list names a possibly hint for a word the prompt does not contain: ${JSON.stringify(change.word)}`,
			);
		}

		// A mapping replaces its word; a possibly hint is inserted right after its word, replacing nothing.
		const inserted = isNameMapping ? change.to : ` (possibly ${change.possibly.join(" or ")})`;
		const insertAt = isNameMapping ? at : at + needle.length;
		const removedLength = isNameMapping ? needle.length : 0;

		applied = applied.slice(0, insertAt) + inserted + applied.slice(insertAt + removedLength);
		placements.push({ at: insertAt, insertedLength: inserted.length, typedText: isNameMapping ? needle : "" });
		searchFrom = insertAt + inserted.length;
	}

	return { text: applied, placements };
}

/**
 * Check the Fixer's reply against its own changes list: the reply must be the request text with
 * each listed mapping applied once, in order, and each possibly hint added after its word. Any
 * other difference, even a whitespace change, is unreported, and a reply that changes unreported
 * text is rejected so the Boss's words reach the main agent as typed. A passing reply answers
 * with where each change landed, so undoing builds on this same application.
 */
function checkChanges(request: string, reply: string, changes: Array<FixerChange>): Array<ChangePlacement> {
	const { text: expected, placements } = applyChanges(request, changes);

	if (reply === expected) {return placements;}

	const { at, expected: missing, reply: extra } = firstDifference(expected, reply);
	throw new Error(
		`the Fixer's reply changes text its changes list does not name: at character ${at} the prompt, with its changes applied, has ${JSON.stringify(missing)} where the reply has ${JSON.stringify(extra)}`,
	);
}

/**
 * Build the text the main agent receives when a checked reply holds undone changes: start from
 * that checked text, with every change applied, and swap each undone change back to the typed
 * text it stands in for, at the place the guard's application recorded for it. Undoing works
 * backwards, so swapping one change back never moves the place an earlier one is swapped at,
 * and a standing change keeps the occurrence the guard checked even when an undone change
 * before it named the same word again.
 */
function swapUndoneChangesBack(checkedText: string, placements: Array<ChangePlacement>, changes: Array<FixerChange>): string {
	let received = checkedText;

	for (let index = changes.length - 1; index >= 0; index -= 1) {
		if (changes[index]?.undone === undefined) {continue;}

		const placement = placements[index];

		if (placement === undefined) {continue;}

		received = received.slice(0, placement.at) + placement.typedText + received.slice(placement.at + placement.insertedLength);
	}

	return received;
}

/** Where two texts first differ: the shared prefix's length, and what each text holds past it. */
type TextDifference = { at: number; expected: string; reply: string };

/** The first stretch at which two texts differ, ignoring their common start and end. */
function firstDifference(expected: string, reply: string): TextDifference {
	let start = 0;

	while (start < expected.length && start < reply.length && expected[start] === reply[start]) {start += 1;}

	let end = 0;

	while (
		end < expected.length - start &&
		end < reply.length - start &&
		expected[expected.length - 1 - end] === reply[reply.length - 1 - end]
	) {
		end += 1;
	}

	return { at: start, expected: expected.slice(start, expected.length - end), reply: reply.slice(start, reply.length - end) };
}

/** Put each protected span back in place of its placeholder. */
function restoreSpans(text: string, spans: Array<ProtectedSpan>): string {
	return spans.reduce((restored, { placeholder, span }) => restored.split(placeholder).join(span), text);
}

/** Put each protected span back in a change's text, whichever kind of change it is. */
function restoreChange(change: FixerChange, spans: Array<ProtectedSpan>): FixerChange {
	if ("from" in change) {return { from: restoreSpans(change.from, spans), to: restoreSpans(change.to, spans) };}

	return { word: restoreSpans(change.word, spans), possibly: change.possibly.map((name) => restoreSpans(name, spans)) };
}

/**
 * The change marked undone when it touches a Kept word, and the change itself when it does
 * not. A mapping touches one when its `from` holds a Kept word as a whole word, and a
 * possibly hint when its word is one.
 */
function markChangeUndoneForKeptWord(change: FixerChange, keptWords: Pick<KnownWords, "touchesKeptWord">): FixerChange {
	const text = "from" in change ? change.from : change.word;

	if (!keptWords.touchesKeptWord(text)) {return change;}

	return { ...change, undone: "kept word" };
}

/** The status line pi shows while the Fixer waits on its model. */
const FIXER_STATUS_KEY = "prompterize";
const FIXER_STATUS_TEXT = "fixing prompt…";

/** The record a run ends with: when it started, how long the run took, and what came of it. */
function runEnded(started: number, run: Omit<FixerRun, "time" | "durationMs">): FixerRun {
	return { time: new Date(started).toISOString(), durationMs: Date.now() - started, ...run };
}

/**
 * The record a call that Esc cancelled ends with: the prompt goes on as typed, and the Correction
 * log records how long the Boss waited before pressing Esc.
 */
function cancelledRun(started: number, prompt: string, model: string): FixerRun {
	return runEnded(started, { model, outcome: "cancelled", fixed: prompt, changes: [] });
}

/**
 * Wait for `reply` unless `signal` aborts first, which answers `undefined`. The stream keeps its
 * own abort handling; this only decides when the Fixer stops waiting, so a provider that ignores
 * the signal cannot hold the Boss's prompt.
 */
function unlessAborted<T>(reply: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		const abort = () => resolve(undefined);

		if (signal.aborted) {
			reply.catch(() => {});
			abort();

			return;
		}

		signal.addEventListener("abort", abort, { once: true });

		const settle = async (): Promise<void> => {
			try {
				resolve(await reply);
			} catch (error: unknown) {
				reject(error);
			} finally {
				signal.removeEventListener("abort", abort);
			}
		};

		void settle();
	});
}

/**
 * Send one prompt to the Fixer's model and return what the run did to it, showing pi's status
 * line while it waits. Esc during the wait aborts the call and leaves the prompt as typed. The
 * result is total: a failure comes back as the error outcome, so the caller never has to catch
 * one.
 */
async function fixPrompt(pi: ExtensionAPI, ctx: ExtensionContext, prompt: string, settings: FixerSettings): Promise<FixerRun> {
	const started = Date.now();
	const controller = new AbortController();

	// Esc during the wait cancels the call, so the Boss is never stuck behind a slow or hung model.
	const stopListening = ctx.ui.onTerminalInput((data) => {
		if (data !== "\u001b") {return undefined;}

		controller.abort();

		return { consume: true };
	});

	let statusShown = false;
	// The model the log names: empty until a call is actually made, so a pass that ends in the
	// lookup, or fails before the call, records no model name.
	let modelForLog = "";

	try {
		const protectedPrompt = protectSpans(prompt);
		const knownWords = await loadKnownWords(ctx.sessionManager.getBranch());
		const realNames = await closeRealNames(pi, ctx.cwd, protectedPrompt.text, knownWords);

		// No suspect word has a close real name, so there is nothing for the Fixer's model to map:
		// make no model call, and let the prompt go on exactly as typed.
		if (realNames.length === 0) {
			return runEnded(started, { model: modelForLog, outcome: "unchanged", fixed: prompt, changes: [] });
		}

		ctx.ui.setStatus(FIXER_STATUS_KEY, FIXER_STATUS_TEXT);
		statusShown = true;

		const { provider, id } = splitModel(settings.model);
		const model: Model<Api> | undefined = ctx.modelRegistry.find(provider, id);

		if (!model) {throw new Error(`the Fixer's model ${settings.model} is not available`);}

		modelForLog = settings.model;

		const context: Context = {
			systemPrompt: [INSTRUCTIONS, realNameSection(realNames)].filter((section) => section.length > 0).join("\n\n"),
			messages: [{ role: "user", content: [{ type: "text", text: protectedPrompt.text }], timestamp: started }],
		};

		const reply = await unlessAborted(
			ctx.modelRegistry
				.streamSimple(model, context, {
					reasoning: settings.thinkingLevel,
					// opencode's providers answer `400 MissingSessionID` to a request that names
					// no session, so pi turns this id into the `x-opencode-session` header.
					sessionId: ctx.sessionManager.getSessionId(),
					signal: controller.signal,
				})
				.result(),
			controller.signal,
		);

		if (reply === undefined || reply.stopReason === "aborted") {return cancelledRun(started, prompt, modelForLog);}

		if (reply.stopReason !== "stop") {throw new Error(reply.errorMessage ?? `the Fixer stopped with ${reply.stopReason}`);}

		const parsed = parseReply(textOf(reply));
		checkPlaceholders(parsed.text, protectedPrompt.spans);

		const placements = checkChanges(protectedPrompt.text, parsed.text, parsed.changes);

		// The guard has passed, so undo each change that touches a Kept word on the checked
		// text itself: swap each undone change back at the place the guard recorded for it,
		// so a standing change keeps the occurrence the guard checked.
		const changes = parsed.changes
			.map((change) => restoreChange(change, protectedPrompt.spans))
			.map((change) => markChangeUndoneForKeptWord(change, knownWords));

		const fixed = restoreSpans(swapUndoneChangesBack(parsed.text, placements, changes), protectedPrompt.spans);

		return runEnded(started, {
			model: modelForLog,
			outcome: fixed === prompt ? "unchanged" : "fixed",
			fixed,
			changes,
		});
	} catch (error) {
		// A provider that fails on the abort, rather than reporting it, still ends as cancelled.
		if (controller.signal.aborted) {return cancelledRun(started, prompt, modelForLog);}

		return runEnded(started, {
			model: modelForLog,
			outcome: "error",
			fixed: prompt,
			changes: [],
			error: error instanceof Error ? error.message : String(error),
		});
	} finally {
		// However the call ended, pi stops saying it is fixing the prompt. A pass that made no
		// model call never showed the status, so it has none to clear.
		if (statusShown) {ctx.ui.setStatus(FIXER_STATUS_KEY, undefined);}

		stopListening();
	}
}

/** The Correction log's one file, outside every repo, beside the Kept words list: the same folder, so the two paths can never drift apart. */
function correctionLogPath(): string {
	return join(dirname(keptWordsListPath()), "corrections.jsonl");
}

/** The repo a prompt was typed in, so a correction can be judged against the code as it was then. */
type RepoFacts = { repoPath: string; remote: string; commit: string };

/**
 * The repo's path, its first remote's URL and its current commit, asked of git in `cwd`. A
 * folder git does not know, or a repo with no remote, gives an empty field instead of a failure.
 */
async function repoFacts(pi: ExtensionAPI, cwd: string): Promise<RepoFacts> {
	const pathAndCommit = await pi.exec("git", ["rev-parse", "--show-toplevel", "HEAD"], { cwd });

	if (pathAndCommit.code !== 0) {return { repoPath: cwd, remote: "", commit: "" };}

	// One call answers both questions, one line each: the repo's top level, then HEAD.
	const [repoPath, commit = ""] = pathAndCommit.stdout.trim().split("\n");
	const remoteNames = await pi.exec("git", ["remote"], { cwd });
	const remoteName = remoteNames.stdout.split("\n").find((name) => name.trim().length > 0);

	if (remoteName === undefined) {return { repoPath, remote: "", commit };}

	const url = await pi.exec("git", ["remote", "get-url", remoteName.trim()], { cwd });

	return { repoPath, remote: url.code === 0 ? url.stdout.trim() : "", commit };
}

/**
 * Append one record to the Correction log with the repo it was typed in filled in, and answer
 * whether it was written. The log is a study aid, so a log that cannot be made or written is
 * dropped: whatever the log does, the Boss's prompt still goes on.
 */
async function appendCorrectionRecord(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	record: Omit<FixerRecord, keyof RepoFacts> | Omit<QuestionRoundRecord, keyof RepoFacts>,
): Promise<boolean> {
	try {
		const facts = await repoFacts(pi, ctx.cwd);
		const path = correctionLogPath();
		await mkdir(dirname(path), { recursive: true });
		await appendFile(path, `${JSON.stringify({ ...record, ...facts })}\n`, "utf8");

		return true;
	} catch {
		// A Correction log that cannot be written never stops or changes the prompt.
		return false;
	}
}

/**
 * Append one Fixer record to the Correction log and answer its id, so a Question round can link
 * back to the run that caused it, or undefined when the log could not be written.
 */
async function logFixerRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: FixerSettings,
	original: string,
	run: FixerRun,
): Promise<string | undefined> {
	const record = {
		id: randomUUID(),
		sessionId: ctx.sessionManager.getSessionId(),
		thinkingLevel: settings.thinkingLevel,
		original,
		...run,
	};

	return (await appendCorrectionRecord(pi, ctx, record)) ? record.id : undefined;
}

/**
 * Append one Question round, with the Boss's answers to it, to the Correction log. Like a Fixer
 * record, the log is a study aid: a log that cannot be written never stops or changes the Boss's
 * next prompt.
 */
async function logQuestionRound(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	round: PendingQuestionRound,
	answers: string,
): Promise<void> {
	// The link back to the Fixer run is kept only when there was one: omitting the key is not
	// the same as writing it undefined, so it is added after, rather than spread in, the record.
	const record: Omit<QuestionRoundRecord, keyof RepoFacts> = {
		id: randomUUID(),
		prompt: round.prompt,
		questions: round.questions,
		answers,
	};

	if (round.fixerRecordId !== undefined) {record.fixerRecordId = round.fixerRecordId;}

	await appendCorrectionRecord(pi, ctx, record);
}

export default function prompterize(pi: ExtensionAPI): void {
	/**
	 * The prompt and cause of the next run when that run should carry the Clarity note, or null.
	 * The input handler sets it; `before_agent_start` consumes it, and matches the prompt against
	 * the run's prompt so a run started by another extension or RPC can never pick it up.
	 */
	let nextClarityRun: { prompt: string; cause: QuestionRoundCause } | null = null;
	/**
	 * The cause of the run now under way when that run carried the Clarity note, or null. Its end
	 * is the only place the agent's reply can be read for a Question round.
	 */
	let clarityRunCause: QuestionRoundCause | null = null;
	/**
	 * The Question round the last Clarity run asked, waiting for the Boss's next typed prompt to
	 * answer it, or null. Only a typed prompt can answer a Question round, so a slash command or
	 * a prompt from RPC or another extension leaves it waiting.
	 */
	let unansweredRound: PendingQuestionRound | null = null;

	pi.on("session_start", (_event, ctx) => {
		const sessionDir = ctx.sessionManager.getSessionDir();

		if (!sessionDir) {return;}

		const sessionsRoot = dirname(sessionDir);

		if (sessionsRoot === sessionDir) {return;}

		// Launched, not awaited: the harvest runs in the background and never delays a prompt,
		// and both paths are captured now, before the background work reads anything.
		void runWeeklyHarvest(pi, sessionsRoot, keptWordsListPath());
	});

	pi.on("before_agent_start", (event) => {
		const waiting = nextClarityRun;
		nextClarityRun = null;

		if (event.messageType !== "user") {return;}

		if (waiting === null || event.prompt !== waiting.prompt) {return;}

		event.systemPromptOptions.sections.clarity_note = CLARITY_NOTE;
		clarityRunCause = waiting.cause;
	});

	pi.on("agent_end", (event) => {
		const cause = clarityRunCause;
		clarityRunCause = null;

		if (cause === null) {return;}

		const questions = questionRoundIn(finalReplyText(event.messages));

		if (questions.length > 0) {unansweredRound = { ...cause, questions };}
	});

	pi.on("input", async (event, ctx) => {
		nextClarityRun = null;

		// Only the Boss's own typing is a typed prompt (GLOSSARY.md).
		if (event.source !== "interactive") {return { action: "continue" };}

		// Slash commands are pi's, not the Fixer's, and carry no Clarity note.
		if (event.text.startsWith("/")) {return { action: "continue" };}

		// The Skip prefix sends the rest with neither the Fixer nor the Clarity note.
		const skipped = event.text.startsWith("*");
		const typed = skipped ? event.text.slice(1) : event.text;

		// A typed prompt after a Question round is the Boss's answer to it.
		if (unansweredRound !== null) {
			await logQuestionRound(pi, ctx, unansweredRound, typed);
			unansweredRound = null;
		}

		if (skipped) {return { action: "transform", text: typed };}

		const piSettings = pi.getSettings();
		const settings = fixerSettings(piSettings);
		let text = event.text;
		let fixerRecordId: string | undefined;

		if (settings.enabled) {
			const run = await fixPrompt(pi, ctx, event.text, settings);
			fixerRecordId = await logFixerRun(pi, ctx, settings, event.text, run);

			if (run.outcome === "fixed") {text = run.fixed;}
		}

		if (clarityEnabled(piSettings)) {nextClarityRun = { prompt: text, cause: { fixerRecordId, prompt: event.text } };}

		return text === event.text ? { action: "continue" } : { action: "transform", text };
	});
}
