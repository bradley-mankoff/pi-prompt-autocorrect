/**
 * The outside service the prompterize tests talk to: a pi provider at the edge that plays
 * both models a typed prompt can reach. The main model answers with PROMPTERIZE_TEST_REPLY.
 * The Fixer's model (opencode-go/deepseek-v4.1-flash by default) answers with the raw text
 * in PROMPTERIZE_TEST_FIX, after PROMPTERIZE_TEST_FIX_DELAY_MS milliseconds when a test sets
 * that, or fails with PROMPTERIZE_TEST_FIX_FAILURE.
 *
 * A test that cannot know its reply in advance, because the protected spans carry random
 * placeholders, sets one of three other Fixer replies instead:
 *
 * - PROMPTERIZE_TEST_FIX_SUBSTITUTIONS, a JSON list of from/to pairs: the model applies each
 *   pair once, at its first occurrence, as a model that fixed those typos would, and lists them
 *   as its changes. An empty list echoes the prompt and reports no change.
 * - PROMPTERIZE_TEST_FIX_UNREPORTED, a JSON list of from/to pairs: the model applies them to
 *   the prompt it received and lists no change, as the model did in the logged
 *   pi-quote-clipboard cases, where it dropped a label line and reported nothing.
 * - PROMPTERIZE_TEST_FIX_PLACEHOLDER_MUTATION, one of "drop", "change", "duplicate" or
 *   "add": the model mishandles the first placeholder, as a model ignoring its instructions
 *   would, so a test can see the extension reject the reply.
 *
 * Each model has its own stream function, so neither has to ask which model it is playing.
 * Every request is written as one JSON object a line to PROMPTERIZE_TEST_LOG, with the
 * provider, model, thinking level, session id, system prompt and message text, so a test can
 * see what each model received without reading inside the extension.
 *
 * The settings above are read at request time, not at load time, so an in-process test can run
 * one pi session per case through a fresh environment. A request whose signal aborts ends with
 * an aborted message, as a real provider does when pi aborts the call.
 *
 * It also registers one command, /prompterize-test-extension, which sends
 * PROMPTERIZE_TEST_EXTENSION_TEXT as a prompt from an extension. A test uses it to show
 * that an extension's prompt reaches the main model without visiting the Fixer.
 *
 * It also registers one tool, prompterize_test_echo, which answers with
 * PROMPTERIZE_TEST_TOOL_RESULT. When PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS holds a JSON object,
 * the main model answers its first request in a turn with a call to that tool carrying those
 * arguments, and answers the request after the tool result with PROMPTERIZE_TEST_REPLY. A test
 * uses it to put words in a tool call's arguments, and words only a tool result returned, into
 * the session branch the way a real tool call would.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, getSystemMessageText } from '@earendil-works/pi-ai';
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Message, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';

/** The ways a Fixer reply can mishandle a placeholder, as a test names one. */
type PlaceholderMutation = "drop" | "change" | "duplicate" | "add";

/**
 * The mutation a test asked for, or none. A name outside the four fails loudly at start-up rather
 * than leaving a test to pass while its reply does nothing.
 */
function placeholderMutation(name: string | undefined): PlaceholderMutation | undefined {
	if (name === undefined) {return undefined;}

	if (name === "drop" || name === "change" || name === "duplicate" || name === "add") {return name;}

	throw new Error(`PROMPTERIZE_TEST_FIX_PLACEHOLDER_MUTATION is not one of drop, change, duplicate or add: ${name}`);
}

const api = "prompterize-test";

/** One test setting, read at request time so a fresh environment per test is enough. */
const setting = (name: string, fallback: string): string => process.env[name] ?? fallback;

const mainReply = (): string => setting("PROMPTERIZE_TEST_REPLY", "answered");
const toolResultText = (): string => setting("PROMPTERIZE_TEST_TOOL_RESULT", "tool result");

/** The tool the main model calls when a test sets PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS. */
const TEST_TOOL = "prompterize_test_echo";

/**
 * The arguments a test wants the main model to call TEST_TOOL with, or none. The call happens
 * only until the turn's context holds a tool result: after that the main model answers with
 * text, as a model that has seen its tool's answer would.
 */
function mainToolArguments(context: Context): Record<string, string> | undefined {
	const settingValue = process.env.PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS;

	if (settingValue === undefined || context.messages.some((message) => message.role === "toolResult")) {return undefined;}

	const value: unknown = JSON.parse(settingValue);

	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS is not a JSON object: ${settingValue}`);
	}

	const toolArguments: Record<string, string> = {};

	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry !== "string") {
			throw new Error(`PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS is not a JSON object of strings: ${settingValue}`);
		}

		toolArguments[key] = entry;
	}

	return toolArguments;
}

const fixReply = (): string => setting("PROMPTERIZE_TEST_FIX", '{"text":"fixed","changes":[]}');
const fixSubstitutions = (): string | undefined => process.env.PROMPTERIZE_TEST_FIX_SUBSTITUTIONS;
const fixUnreported = (): string | undefined => process.env.PROMPTERIZE_TEST_FIX_UNREPORTED;

const fixPlaceholderMutation = (): PlaceholderMutation | undefined =>
	placeholderMutation(process.env.PROMPTERIZE_TEST_FIX_PLACEHOLDER_MUTATION);

const fixDelay = (): number => Number(process.env.PROMPTERIZE_TEST_FIX_DELAY_MS ?? "0");
const fixFailure = (): string | undefined => process.env.PROMPTERIZE_TEST_FIX_FAILURE;
const extensionText = (): string => setting("PROMPTERIZE_TEST_EXTENSION_TEXT", "sent by an extension");

/**
 * The placeholders the Fixer's request carries: the protected spans the extension swapped out.
 * A test provider playing a real model sees these tokens in the prompt and has to keep them.
 */
const placeholderPattern = /⟦prompterize:[0-9a-f]+:\d+⟧/g;

/**
 * The from/to pairs a test set: each pair the model applies once, as the changes it reports.
 * A list that is not pairs fails loudly at start-up rather than leaving a test to pass while
 * its reply does nothing.
 */
function substitutionPairs(json: string): Array<{ from: string; to: string }> {
	const value: unknown = JSON.parse(json);
	const notPairs = `PROMPTERIZE_TEST_FIX_SUBSTITUTIONS is not a list of from/to pairs: ${json}`;

	if (!Array.isArray(value)) {
		throw new Error(notPairs);
	}

	return value.map((pair) => {
		const item: unknown = pair;

		if (typeof item !== "object" || item === null || !("from" in item) || !("to" in item)) {
			throw new Error(notPairs);
		}

		const { from, to } = item;

		if (typeof from !== "string" || typeof to !== "string") {
			throw new Error(notPairs);
		}

		return { from, to };
	});
}

/**
 * The Fixer's reply to one request. A substitution or mutation reply is built from the prompt the
 * model received, because only then does the reply carry the random placeholders of this request.
 */
function fixReplyFor(prompt: string): string {
	const substitutions = fixSubstitutions();

	if (substitutions !== undefined) {
		const pairs = substitutionPairs(substitutions);
		const text = applyPairs(prompt, pairs);

		return JSON.stringify({ text, changes: pairs });
	}

	const unreported = fixUnreported();

	if (unreported !== undefined) {
		const pairs = substitutionPairs(unreported);

		return JSON.stringify({ text: applyPairs(prompt, pairs), changes: [] });
	}

	const mutation = fixPlaceholderMutation();

	if (mutation !== undefined) {
		return JSON.stringify({ text: mutatePlaceholder(prompt, mutation), changes: [] });
	}

	return fixReply();
}

/**
 * Apply each from/to pair to the prompt in order, replacing only that pair's first occurrence, as a
 * model that reports one fix per place would. Replacing every occurrence, as a split/join would,
 * builds a reply the guard must reject: it allows exactly one replacement for each listed change.
 */
function applyPairs(prompt: string, pairs: Array<{ from: string; to: string }>): string {
	return pairs.reduce((current, { from, to }) => {
		const at = current.indexOf(from);

		if (at < 0) {return current;}

		return current.slice(0, at) + to + current.slice(at + from.length);
	}, prompt);
}

/** A reply that mishandles the first placeholder, as a model that ignored its guard would. */
function mutatePlaceholder(prompt: string, mutation: PlaceholderMutation): string {
	const [first] = prompt.match(placeholderPattern) ?? [];

	if (first === undefined) {return prompt;}

	switch (mutation) {
		case "drop":
			return prompt.replace(first, "");
		case "change":
			return prompt.replace(first, first.replace(/:\d+⟧$/, ":9⟧"));
		case "duplicate":
			return prompt.replace(first, `${first}${first}`);
		case "add":
			return `${prompt}\n⟦prompterize:ffffffffffff:9⟧`;
	}
}

/** The text of the latest message the request carries, which is the prompt the model answers. */
function promptOf(context: Context): string {
	const messages = context.messages.filter((message) => message.role === "user");
	const last = messages.at(-1);

	return last === undefined ? "" : textOf(last);
}

/** The provider that stands in for the Fixer's model. */
const fixerProvider = "opencode-go";

/** The input modality every test model takes: text in, like the real chat models. */
const textInput: Array<"text" | "image"> = ["text"];

const model = (id: string) => ({
	id,
	name: id,
	reasoning: true,
	input: [...textInput],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 4096,
});

/** One assistant message, carrying either its text or, when `failure` is given, that error. */
const message = (
	requested: Model<Api>,
	text: string,
	failure?: string,
	stopReason: "error" | "aborted" = "error",
): AssistantMessage => {
	// The error is kept only when the reply is a failure: omitting the key is not the same as
	// writing it undefined, so it is added after, rather than spread in, the message.
	const reply: AssistantMessage = {
		role: "assistant",
		content: failure === undefined ? [{ type: "text", text }] : [],
		api: requested.api,
		provider: requested.provider,
		model: requested.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: failure === undefined ? "stop" : stopReason,
		timestamp: Date.now(),
	};

	if (failure !== undefined) {reply.errorMessage = failure;}

	return reply;
};

/**
 * The system prompt a request carries: the context's plain prompt, then each system message
 * rendered as pi renders it, sections included. A system message that patches named prompt
 * sections carries no text in `content`, so skipping the sections would hide it.
 */
function systemOf(context: Context): string {
	const systemMessages = context.messages.flatMap((message) =>
		message.role === "system" ? [getSystemMessageText(message)] : [],
	);

	return [context.systemPrompt ?? "", ...systemMessages].filter(Boolean).join("\n");
}

/** The one request the log records, so a test can see what a model was sent. */
function record(requested: Model<Api>, context: Context, options?: SimpleStreamOptions): void {
	appendFileSync(
		setting("PROMPTERIZE_TEST_LOG", "/dev/null"),
		`${JSON.stringify({
			provider: requested.provider,
			model: requested.id,
			reasoning: options?.reasoning ?? null,
			sessionId: options?.sessionId ?? null,
			system: systemOf(context),
			messages: context.messages.filter((message) => message.role !== "system").map(textOf),
		})}\n`,
	);
}

/**
 * One reply, as pi's stream of events, sent after `delayMs` (`0` sends it next tick), or the failure
 * when given. When `signal` aborts first, the reply is an aborted message, as a real provider's is.
 */
function replyOf(
	requested: Model<Api>,
	text: string,
	failure?: string,
	delayMs = 0,
	signal?: AbortSignal,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const reply = message(requested, text, failure);
	const aborted = message(requested, "", "the Fixer's call was cancelled", "aborted");
	let settled = false;

	function stop() {
		settled = true;

		if (timer !== undefined) {clearTimeout(timer);}

		signal?.removeEventListener("abort", onAbort);
	}

	function send() {
		if (settled) {return;}

		stop();

		if (failure !== undefined) {
			stream.push({ type: "error", reason: "error", error: reply });

			return;
		}

		stream.push({ type: "start", partial: reply });
		stream.push({ type: "text_start", contentIndex: 0, partial: reply });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: reply });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: reply });
		stream.push({ type: "done", reason: "stop", message: reply });
	}

	function onAbort() {
		if (settled) {return;}

		stop();
		stream.push({ type: "error", reason: "aborted", error: aborted });
	}

	if (signal?.aborted) {queueMicrotask(onAbort);}
	else {signal?.addEventListener("abort", onAbort, { once: true });}

	const timer = setTimeout(send, delayMs);

	return stream;
}

/**
 * One assistant message calling TEST_TOOL with `toolArguments`, as a tool-using model sends it:
 * the tool call is in the message content, and the stream carries it from start to done.
 */
function toolCallReplyOf(requested: Model<Api>, toolArguments: Record<string, string>, signal?: AbortSignal): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const toolCall = { type: "toolCall" as const, id: "prompterize-test-call", name: TEST_TOOL, arguments: toolArguments };

	const reply: AssistantMessage = {
		role: "assistant",
		content: [toolCall],
		api: requested.api,
		provider: requested.provider,
		model: requested.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};

	const send = () => {
		if (signal?.aborted) {return;}

		stream.push({ type: "start", partial: reply });
		stream.push({ type: "toolcall_start", contentIndex: 0, partial: reply });
		stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(toolArguments), partial: reply });
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: reply });
		stream.push({ type: "done", reason: "toolUse", message: reply });
	};

	if (signal?.aborted) {queueMicrotask(send);}
	else {setTimeout(send, 0);}

	return stream;
}

/** The Fixer's model: the reply the test set, after its delay, or the failure the test asked for. */
const fixerStream = (
	requested: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	record(requested, context, options);

	return replyOf(requested, fixReplyFor(promptOf(context)), fixFailure(), fixDelay(), options?.signal);
};

/** The main model: a tool call when a test set one for this turn, else its text reply, so a test can read what the main agent received. */
const mainStream = (requested: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream => {
	record(requested, context, options);

	const toolArguments = mainToolArguments(context);

	if (toolArguments !== undefined) {return toolCallReplyOf(requested, toolArguments, options?.signal);}

	return replyOf(requested, mainReply(), undefined, 0, options?.signal);
};

export default function prompterizeTestProvider(pi: ExtensionAPI): void {
	pi.registerProvider(fixerProvider, {
		name: "Prompterize test provider: the Fixer's model",
		api,
		apiKey: "test-key",
		baseUrl: "http://localhost:0",
		models: [model("deepseek-v4.1-flash"), model("flash")],
		streamSimple: fixerStream,
	});
	pi.registerProvider("prompterize-test", {
		name: "Prompterize test provider: the main model",
		api,
		apiKey: "test-key",
		baseUrl: "http://localhost:0",
		models: [model("main")],
		streamSimple: mainStream,
	});

	pi.registerTool({
		name: TEST_TOOL,
		label: "Prompterize test echo",
		description: "Answers with the text a test set in PROMPTERIZE_TEST_TOOL_RESULT, whatever it was called with.",
		parameters: {
			type: "object",
			properties: { note: { type: "string" } },
			required: ["note"],
			additionalProperties: false,
		},
		execute: async () => ({ content: [{ type: "text", text: toolResultText() }], details: {} }),
	});

	pi.registerCommand("prompterize-test-extension", {
		description: "Send a prompt from an extension, as another extension would",
		handler: async () => {
			pi.sendUserMessage(extensionText());
		},
	});
}

/** The text a message carries (copied from pi-links, so this fixture stands alone). */
const textOf = (message: Message): string => {
	const { content } = message;

	if (typeof content === "string") {return content;}

	return content
		.flatMap((part) => {
			// Each part is read only after checks prove it carries both fields, so a part of
			// any other shape carries no text.
			if (!("type" in part) || !("text" in part)) {return [];}

			const { type, text } = part;

			return type === "text" && typeof text === "string" ? [text] : [];
		})
		.join("\n");
};
