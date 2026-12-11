/**
 * The seam the Spec names: a real pi session that loads the extension, with a test provider
 * at the provider edge playing both the Fixer's model and the main model, under a temporary
 * HOME. A test types a prompt the way the Boss does and checks what the main model received
 * and what the Correction log holds; it never reads inside the extension.
 *
 * pi in print mode calls session.prompt() without a source, and PromptOptions defaults that
 * source to "interactive", so a -p prompt is the typed prompt this Bead fixes (settled
 * 2026-11-18 with bd remember).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { javaScriptTypoCases, pythonTypoCases, swiftTypoCases, typescriptTypoCases } from './fixtures/real-name-harvest/cases.ts';
import type { TypoCase } from './fixtures/real-name-harvest/cases.ts';
import { runWeeklyHarvest } from "../extensions/weekly-harvest.ts";
import { loadKnownWords } from "../extensions/known-words.ts";

const root = join(import.meta.dirname, "..");
const extension = join(root, "extensions", "prompterize.ts");
const testProvider = join(root, "tests", "fixtures", "prompterize-test-provider.ts");
const harvestFixture = join(root, "tests", "fixtures", "real-name-harvest");

/** The text of one source file from the real-name harvest fixture. */
const fixtureSource = (name: string): string => readFileSync(join(harvestFixture, name), "utf8");

/** The pi session id every test runs under, so a Correction log record's sessionId has a known value. */
const SESSION_ID = "prompterize-test-session";

/** The two typo fixes that turn "pleas fix teh parser" into "Please fix the parser". */
const parserFixes = [
	{ from: "pleas", to: "Please" },
	{ from: "teh", to: "the" },
];

/** The three typo fixes that turn "pleas fix teh bug in teh parser" into "Please fix the bug in the parser", listing "teh" once for each place it appears. */
const bugFixes = [...parserFixes, { from: "teh", to: "the" }];

/**
 * No typo fixes: the test provider's Fixer model given an empty list echoes the prompt it received
 * and reports no change, so a test that is not about a fix passes the prompt through untouched.
 */
const noSubstitutions = "[]";

/**
 * The pi arguments both session modes share: no discovery, the extension, the test provider, and
 * a session id the test knows.
 */
const SHARED_ARGS = [
	"--no-session",
	"--session-id",
	SESSION_ID,
	"-ne",
	"-e",
	extension,
	"-e",
	testProvider,
	"--model",
	"prompterize-test/main",
];

/** One request the test provider saw, as it wrote it to the log. */
type Request = {
	provider: string;
	model: string;
	reasoning: string | null;
	sessionId: string | null;
	system: string;
	messages: Array<string>;
};

/** A git repo a test runs pi in, with the facts the Correction log should record about it. */
type Repo = { path: string; remote: string; commit: string };

/**
 * One temporary Mac: a HOME, an agent folder, a data folder pi writes the Correction log under
 * (XDG_DATA_HOME), a folder for the stub commands a test puts on PATH, a git repo with one commit
 * to run pi in, and the test provider's log.
 */
type Workspace = {
	dir: string;
	home: string;
	agentDir: string;
	bin: string;
	data: string;
	log: string;
	repo: Repo;
};

/**
 * What a test sets up before pi runs: the settings pi reads, the repo's remote (null for none), the
 * files git tracks besides README.md, which are the real names the Fixer may offer, and the text of
 * the tracked source files whose declarations the harvest reads. A `sources` file is tracked and
 * committed with the rest; a test that wants an untracked file writes it after `makeWorkspace`.
 */
type WorkspaceOptions = {
	settings?: object;
	remote?: string | null;
	files?: Array<string>;
	sources?: Record<string, string>;
};

/** The remote a temporary repo has unless its test says otherwise. */
const TEST_REMOTE = "https://example.com/boss/pi-prompterize-test.git";

/** Every workspace this file made, removed once its tests are done. */
const workspaces: Array<Workspace> = [];

/** Every folder outside a git repo this file made, removed once its tests are done. */
const outsideDirs: Array<string> = [];

after(() => {
	for (const workspace of workspaces) {rmSync(workspace.dir, { recursive: true, force: true });}

	for (const dir of outsideDirs) {rmSync(dir, { recursive: true, force: true });}
});

/** Run one git command in a test's repo and return its trimmed stdout, failing the test when git fails. */
function git(cwd: string, args: Array<string>): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);

	return result.stdout.trim();
}

/** A temporary Mac for one test: a HOME, an agent folder, a data folder, a git repo, and the test provider's log. */
function makeWorkspace(options: WorkspaceOptions = {}): Workspace {
	const dir = mkdtempSync(join(tmpdir(), "pi-prompterize-"));
	const home = join(dir, "home");
	const agentDir = join(dir, "pi-agent");
	const log = join(dir, "requests.jsonl");
	mkdirSync(home, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	// The log exists, empty, from the start: a test reads it before any request is written, so a
	// missing file stays a fault instead of answering the same as no request.
	writeFileSync(log, "");

	if (options.settings !== undefined) {writeFileSync(join(agentDir, "settings.json"), JSON.stringify(options.settings));}

	writeFileSync(join(dir, "README.md"), "# a temporary repo\n");
	// The test's own folders and log stay out of the paths and declarations the Fixer reads, as a
	// repo's build output would be ignored.
	writeFileSync(join(dir, ".gitignore"), ["home/", "pi-agent/", "data/", "bin/", "worktree/", "requests.jsonl", ""].join("\n"));
	// Each file a test names is a tracked real name, so the Fixer may offer it to its model.
	const files = options.files ?? [];

	for (const file of files) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), "// a real file in the temporary repo\n");
	}

	// Each source file carries the declarations a test wants the harvest to read.
	for (const [file, text] of Object.entries(options.sources ?? {})) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
	}

	git(dir, ["init", "--quiet", "--initial-branch=main"]);
	const remote = options.remote === undefined ? TEST_REMOTE : options.remote;

	if (remote !== null) {git(dir, ["remote", "add", "origin", remote]);}

	git(dir, ["add", "README.md", ".gitignore", ...files, ...Object.keys(options.sources ?? {})]);
	git(dir, [
		"-c",
		"user.name=prompterize test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--quiet",
		"-m",
		"the code as it was when the prompt was typed",
	]);

	const repo = {
		path: git(dir, ["rev-parse", "--show-toplevel"]),
		remote: remote ?? "",
		commit: git(dir, ["rev-parse", "HEAD"]),
	};

	// Made after the commit, so the command a test writes is never one of the tracked files.
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const workspace = { dir, home, agentDir, bin, data: join(dir, "data"), log, repo };
	workspaces.push(workspace);

	return workspace;
}

/**
 * The environment a pi process runs in: a temporary HOME and data folder, the workspace's own
 * commands first on PATH, the test provider's log, then `extra`. A test unsets XDG_DATA_HOME by
 * passing it as undefined.
 */
const piEnv = (workspace: Workspace, extra: Record<string, string | undefined>) => ({
	...process.env,
	HOME: workspace.home,
	XDG_DATA_HOME: workspace.data,
	PI_CODING_AGENT_DIR: workspace.agentDir,
	PATH: `${workspace.bin}${delimiter}${process.env.PATH ?? ""}`,
	PI_SKIP_VERSION_CHECK: "1",
	PI_OFFLINE: "1",
	PI_TELEMETRY: "0",
	PROMPTERIZE_TEST_LOG: workspace.log,
	...extra,
});

/** What one pi process printed and how it exited. */
type PiOutput = { status: number | null; stdout: string; stderr: string };

/** A pi session in print mode with the extension, the test provider and one typed prompt. */
function runPi(workspace: Workspace, prompt: string, env: Record<string, string | undefined> = {}, cwd = workspace.dir): PiOutput {
	const result = spawnSync("pi", [...SHARED_ARGS, "-p", prompt], {
		cwd,
		encoding: "utf8",
		env: piEnv(workspace, env),
	});

	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A pi session in RPC mode, given one prompt command and run until it settles. */
async function runRpc(
	workspace: Workspace,
	prompt: string,
	env: Record<string, string | undefined> = {},
): Promise<PiOutput> {
	return new Promise((resolve, reject) => {
		const child = spawn("pi", ["--mode", "rpc", ...SHARED_ARGS], {
			cwd: workspace.dir,
			env: piEnv(workspace, env),
		});

		let stdout = "";
		let stderr = "";
		let buffer = "";
		let settled = false;

		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`the RPC session did not settle: ${stderr}`));
		}, 30_000);

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
			buffer += chunk;
			let newline: number;

			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);

				if (!line.trim()) {continue;}

				let record: { type?: string };

				try {
					record = JSON.parse(line);
				} catch {
					continue;
				}

				if (record.type === "agent_settled" && !settled) {
					settled = true;
					child.stdin.end();
				}
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (status) => {
			clearTimeout(timer);

			if (!settled) {
				reject(new Error(`the RPC session closed before it settled: ${stderr}`));

				return;
			}

			resolve({ status, stdout, stderr });
		});
		child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: prompt })}\n`);
	});
}

/** One JSON line of a test log, checked to be an object before its fields are read. */
function jsonObject(line: string): object {
	const value: unknown = JSON.parse(line);

	if (typeof value !== "object" || value === null) {throw new Error(`a test log line is not an object: ${line}`);}

	return value;
}

/** One request the test provider wrote, parsed and checked field by field. */
function requestFromJson(line: string): Request {
	const value = jsonObject(line);
	const provider: unknown = "provider" in value ? value.provider : undefined;
	const model: unknown = "model" in value ? value.model : undefined;
	const reasoning: unknown = "reasoning" in value ? value.reasoning : undefined;
	const sessionId: unknown = "sessionId" in value ? value.sessionId : undefined;
	const system: unknown = "system" in value ? value.system : undefined;
	const messagesValue: unknown = "messages" in value ? value.messages : undefined;

	if (typeof provider !== "string" || typeof model !== "string" || typeof system !== "string") {
		throw new Error(`a provider log line is not a request: ${line}`);
	}

	if ((reasoning !== null && typeof reasoning !== "string") || (sessionId !== null && typeof sessionId !== "string")) {
		throw new Error(`a provider log line is not a request: ${line}`);
	}

	if (!Array.isArray(messagesValue)) {throw new Error(`a provider log line is not a request: ${line}`);}

	const messages: Array<string> = [];

	for (const entry of messagesValue) {
		const item: unknown = entry;

		if (typeof item !== "string") {throw new Error(`a provider log line is not a request: ${line}`);}

		messages.push(item);
	}

	return { provider, model, reasoning, sessionId, system, messages };
}

/** Every request the test provider wrote, in order. */
function requests(workspace: Workspace): Array<Request> {
	return readFileSync(workspace.log, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => requestFromJson(line));
}

/** The requests that reached one provider, which stands for one of the two models. */
const reached = (workspace: Workspace, provider: string): Array<Request> =>
	requests(workspace).filter((request) => request.provider === provider);

/** The placeholders one text carries, in the order they appear. */
const placeholdersIn = (text: string): Array<string> => text.match(/⟦prompterize:[0-9a-f]+:\d+⟧/g) ?? [];

/** One Fixer record, as the Bead names its fields. */
type FixerRecord = {
	id: string;
	time: string;
	sessionId: string;
	repoPath: string;
	remote: string;
	commit: string;
	model: string;
	thinkingLevel: string;
	durationMs: number;
	outcome: string;
	original: string;
	fixed: string;
	changes: Array<
		| { from: string; to: string; undone?: string }
		| { word: string; possibly: Array<string>; undone?: string }
	>;
	error?: string;
};

/** One Question round, as the Bead names its fields. */
type QuestionRoundRecord = {
	id: string;
	fixerRecordId?: string;
	prompt: string;
	questions: Array<string>;
	answers: string;
	repoPath: string;
	remote: string;
	commit: string;
};

/** A line of the Correction log: a Fixer record or a Question round record. */
type CorrectionRecord = FixerRecord | QuestionRoundRecord;

/** Where a test's Correction log lives: under the data folder piEnv hands pi as XDG_DATA_HOME. */
const correctionLog = (workspace: Workspace): string => join(workspace.data, "pi-prompterize", "corrections.jsonl");

/** Where the Kept words list lives beside the Correction log, under XDG_DATA_HOME. */
const keptWordsList = (workspace: Workspace): string => join(workspace.data, "pi-prompterize", "kept-words.txt");

/** Write a Kept words list beside the Correction log, as the Boss would by hand. */
function writeKeptWords(workspace: Workspace, text: string): void {
	mkdirSync(dirname(keptWordsList(workspace)), { recursive: true });
	writeFileSync(keptWordsList(workspace), text);
}

/** The `undone` field one change in a Fixer record carries, checked as a string when it is there. */
function undoneFieldOf(item: { undone?: unknown }, line: string): string | undefined {
	const undone: unknown = "undone" in item ? item.undone : undefined;

	if (undone !== undefined && typeof undone !== "string") {
		throw new Error(`a Correction log line is not a Fixer record: ${line}`);
	}

	return undone;
}

/** One Fixer record of the Correction log, parsed and checked field by field. */
function fixerRecordFromJson(line: string): FixerRecord {
	const value = jsonObject(line);
	const id: unknown = "id" in value ? value.id : undefined;
	const time: unknown = "time" in value ? value.time : undefined;
	const sessionId: unknown = "sessionId" in value ? value.sessionId : undefined;
	const repoPath: unknown = "repoPath" in value ? value.repoPath : undefined;
	const remote: unknown = "remote" in value ? value.remote : undefined;
	const commit: unknown = "commit" in value ? value.commit : undefined;
	const model: unknown = "model" in value ? value.model : undefined;
	const thinkingLevel: unknown = "thinkingLevel" in value ? value.thinkingLevel : undefined;
	const durationMs: unknown = "durationMs" in value ? value.durationMs : undefined;
	const outcome: unknown = "outcome" in value ? value.outcome : undefined;
	const original: unknown = "original" in value ? value.original : undefined;
	const fixed: unknown = "fixed" in value ? value.fixed : undefined;
	const changesValue: unknown = "changes" in value ? value.changes : undefined;
	const errorValue: unknown = "error" in value ? value.error : undefined;

	if (
		typeof id !== "string" ||
		typeof time !== "string" ||
		typeof sessionId !== "string" ||
		typeof repoPath !== "string" ||
		typeof remote !== "string" ||
		typeof commit !== "string" ||
		typeof model !== "string" ||
		typeof thinkingLevel !== "string" ||
		typeof durationMs !== "number" ||
		typeof outcome !== "string" ||
		typeof original !== "string" ||
		typeof fixed !== "string"
	) {
		throw new Error(`a Correction log line is not a Fixer record: ${line}`);
	}

	if (!Array.isArray(changesValue)) {throw new Error(`a Correction log line is not a Fixer record: ${line}`);}

	const changes: FixerRecord["changes"] = [];

	for (const entry of changesValue) {
		const item: unknown = entry;

		if (typeof item !== "object" || item === null) {
			throw new Error(`a Correction log line is not a Fixer record: ${line}`);
		}

		if ("from" in item && "to" in item && typeof item.from === "string" && typeof item.to === "string") {
			const undone = undoneFieldOf(item, line);

			changes.push(undone === undefined ? { from: item.from, to: item.to } : { from: item.from, to: item.to, undone });

			continue;
		}

		if ("word" in item && "possibly" in item && typeof item.word === "string" && Array.isArray(item.possibly)) {
			const possibly: Array<string> = [];

			for (const name of item.possibly) {
				const candidate: unknown = name;

				if (typeof candidate !== "string") {throw new Error(`a Correction log line is not a Fixer record: ${line}`);}

				possibly.push(candidate);
			}

			const undone = undoneFieldOf(item, line);

			changes.push(undone === undefined ? { word: item.word, possibly } : { word: item.word, possibly, undone });

			continue;
		}

		throw new Error(`a Correction log line is not a Fixer record: ${line}`);
	}

	if (errorValue !== undefined && typeof errorValue !== "string") {
		throw new Error(`a Correction log line is not a Fixer record: ${line}`);
	}

	return {
		id,
		time,
		sessionId,
		repoPath,
		remote,
		commit,
		model,
		thinkingLevel,
		durationMs,
		outcome,
		original,
		fixed,
		changes,
		error: errorValue,
	};
}

/** One Question round of the Correction log, parsed and checked field by field. */
function questionRecordFromJson(line: string): QuestionRoundRecord {
	const value = jsonObject(line);
	const id: unknown = "id" in value ? value.id : undefined;
	const fixerRecordId: unknown = "fixerRecordId" in value ? value.fixerRecordId : undefined;
	const prompt: unknown = "prompt" in value ? value.prompt : undefined;
	const questionsValue: unknown = "questions" in value ? value.questions : undefined;
	const answers: unknown = "answers" in value ? value.answers : undefined;
	const repoPath: unknown = "repoPath" in value ? value.repoPath : undefined;
	const remote: unknown = "remote" in value ? value.remote : undefined;
	const commit: unknown = "commit" in value ? value.commit : undefined;

	if (
		typeof id !== "string" ||
		typeof prompt !== "string" ||
		typeof answers !== "string" ||
		typeof repoPath !== "string" ||
		typeof remote !== "string" ||
		typeof commit !== "string"
	) {
		throw new Error(`a Correction log line is not a Question round record: ${line}`);
	}

	if (fixerRecordId !== undefined && typeof fixerRecordId !== "string") {
		throw new Error(`a Correction log line is not a Question round record: ${line}`);
	}

	if (!Array.isArray(questionsValue)) {throw new Error(`a Correction log line is not a Question round record: ${line}`);}

	const questions: Array<string> = [];

	for (const entry of questionsValue) {
		const item: unknown = entry;

		if (typeof item !== "string") {throw new Error(`a Correction log line is not a Question round record: ${line}`);}

		questions.push(item);
	}

	return { id, fixerRecordId, prompt, questions, answers, repoPath, remote, commit };
}

/** Every record in the Correction log at `path`, in the order it was written. */
function correctionRecords(path: string): Array<CorrectionRecord> {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => ("outcome" in jsonObject(line) ? fixerRecordFromJson(line) : questionRecordFromJson(line)));
}

/** The Fixer records in the Correction log at `path`, in the order they were written. */
const fixerRecords = (path: string): Array<FixerRecord> =>
	correctionRecords(path).filter((record): record is FixerRecord => "outcome" in record);

/** The Question round records in the Correction log at `path`, in the order they were written. */
const questionRoundRecords = (path: string): Array<QuestionRoundRecord> =>
	correctionRecords(path).filter((record): record is QuestionRoundRecord => "questions" in record);

/**
 * Check that the Fixer's reply was rejected as an unreported rewrite: the main model received the
 * prompt unchanged, and the one Fixer record says the changes list did not name the change, quoting
 * the unreported text that `named` matches.
 */
function assertRejectedAsUnreported(workspace: Workspace, received: string, named: RegExp): void {
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), received, "the main model received the prompt unchanged");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the rejected run was logged");
	assert.equal(records[0].outcome, "error", "a reply that rewrites unlisted text is an error outcome");
	assert.match(records[0].error ?? "", /changes list does not name/i, "the record says the change was unreported");
	assert.match(records[0].error ?? "", named, "the record quotes the unreported change");
}

test("a typed prompt with a near-miss name reaches the main model mapped, its typos left as typed, with no note of what changed", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh bug in teh authsesion";
	const fixed = "pleas fix teh bug in teh src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(fixer[0].messages.at(-1), typed, "the Fixer saw the words the Boss typed");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the fixed text and nothing else");
});

test("a typed prompt carries the Clarity note, which tells the main agent when to act and when to ask", () => {
	const workspace = makeWorkspace();

	const run = runPi(workspace, "pleas fix teh parser", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the parser", changes: parserFixes }),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	const request = main[0].system;
	assert.match(request, /clear enough to act on/i, "the note asks the agent to judge the prompt's clarity");
	assert.match(request, /proceed at once/i, "a clear prompt is acted on at once");
	assert.match(request, /context makes the intent plain/i, "context can make the intent plain");
	assert.match(request, /look up what you can/i, "the agent looks things up for itself first");
	assert.match(request, /one Question round/i, "an unclear prompt gets one Question round");
	assert.match(request, /numbered questions/i, "the Question round is numbered, as the grilling skill formats it");
	assert.match(request, /suggested answer/i, "each question carries a suggested answer");
	assert.match(request, /"yes"/, "yes accepts the suggested answers");
	assert.match(request, /wait for the answer/i, "the agent waits for the answer before working");
	assert.match(request, /whole new feature or project/i, "a whole new feature or project is told apart");
	assert.match(request, /grilling skill in full/i, "a whole new feature or project gets the full grilling skill");
});

test("a typed prompt starting with * reaches the main model with the * stripped and no Fixer call or Clarity note", () => {
	const workspace = makeWorkspace();
	const typed = "*pleas fix teh bug in teh parser";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug in the parser", changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "the Fixer was not called");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), typed.slice(1), "the main model received the prompt without its *");
	assert.doesNotMatch(main[0].system, /Clarity note/i, "a skipped prompt carries no Clarity note");
});

test("a slash command reaches pi untouched, with no Fixer call and no Clarity note", () => {
	const workspace = makeWorkspace();
	const typed = "/model opencode-go/deepseek-v4.1-flash";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "fixed", changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "the Fixer was not called");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), typed, "the main model received the command exactly as typed");
	assert.doesNotMatch(main[0].system, /Clarity note/i, "a slash command carries no Clarity note");
});

test("a prompt from RPC is not sent to the Fixer and carries no Clarity note", async () => {
	const workspace = makeWorkspace();
	const typed = "pleas fix teh bug from rpc";

	const run = await runRpc(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug from RPC.", changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "the Fixer was not called");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), typed, "the main model received the prompt exactly as RPC sent it");
	assert.doesNotMatch(main[0].system, /Clarity note/i, "a prompt from RPC carries no Clarity note");
});

test("a prompt sent by another extension is not sent to the Fixer and carries no Clarity note", async () => {
	const workspace = makeWorkspace();
	const typed = "pleas fix teh bug from an extension";

	const run = await runRpc(workspace, "/prompterize-test-extension", {
		PROMPTERIZE_TEST_EXTENSION_TEXT: typed,
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug from an extension.", changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "the Fixer was not called");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), typed, "the main model received the extension's prompt unchanged");
	assert.doesNotMatch(main[0].system, /Clarity note/i, "a prompt from another extension carries no Clarity note");
});

test("when the Fixer's model call fails, the prompt reaches the main model unchanged", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh bug in teh authsesion";
	const run = runPi(workspace, typed, { PROMPTERIZE_TEST_FIX_FAILURE: "the Fixer's model is down" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 1, "the Fixer tried its model");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), typed, "the main model received the prompt unchanged");
});

test("the Fixer uses opencode-go/deepseek-v4.1-flash at low thinking by default", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh bug in teh src/auth-session.ts", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1);
	assert.equal(fixer[0].model, "deepseek-v4.1-flash", "the default Fixer model");
	assert.equal(fixer[0].reasoning, "low", "the default thinking level");
});

test("the Fixer's model call carries the pi session's id, which opencode's providers need to route it", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh bug in teh src/auth-session.ts", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(fixer[0].sessionId, SESSION_ID, "the id pi gave this session");
});

test("the Fixer's model and thinking level come from the prompterize settings", () => {
	const settings = { prompterize: { fixer: { model: "opencode-go/flash", thinkingLevel: "high" } } };
	const workspace = makeWorkspace({ settings, files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh bug in teh src/auth-session.ts", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1);
	assert.equal(fixer[0].model, "flash", "the model named in the settings");
	assert.equal(fixer[0].reasoning, "high", "the thinking level named in the settings");
});

test("turning the Fixer off sends typed prompts to the main model unchanged, with the Clarity note still on", () => {
	const settings = { prompterize: { fixer: { enabled: false } } };
	const workspace = makeWorkspace({ settings });
	const typed = "pleas fix teh bug in teh parser";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug in the parser", changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "the Fixer was not called");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), typed, "the main model received the prompt unchanged");
	assert.match(main[0].system, /Clarity note/i, "the Clarity note is still on when the Fixer is off");
});

test("turning the Clarity note off leaves the Fixer mapping typed prompts", () => {
	const settings = { prompterize: { clarity: { enabled: false } } };
	const workspace = makeWorkspace({ settings, files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh bug in teh authsesion";
	const fixed = "pleas fix teh bug in teh src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 1, "the Fixer still ran");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1);
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the mapped text");
	assert.doesNotMatch(main[0].system, /Clarity note/i, "the Clarity note was turned off");
});

test("the Fixer's instructions tell its model to fix no spelling and change nothing else", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "pleas fix teh authsesion check", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh src/auth-session.ts check", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1);
	assert.match(fixer[0].system, /fix no spelling/i, "the instructions forbid fixing ordinary spelling");
	assert.match(fixer[0].system, /change no word that has no listed real name/i, "a word with no listed real name stays as typed");
	assert.match(fixer[0].system, /change no other word/i);
	assert.match(fixer[0].system, /do not reword/i);
	assert.match(fixer[0].system, /add content/i);
	assert.equal(fixer[0].messages.at(-1), "pleas fix teh authsesion check", "the model saw the prompt as typed");
});

/**
 * A typed prompt with one of each protected span. The typo "teh" sits inside every span as well as
 * outside them, so a Fixer that saw a span would change it. Outside the spans sits one near-miss
 * name, authsesion, which is the one mapping the Fixer may make; the typos outside stay as typed.
 */
const typedWithProtectedSpans = [
	"pleas fix teh authsesion in the build",
	"",
	"Use `tehConfig` and mind the fence:",
	"",
	"```ts",
	"const teh = 1;",
	"```",
	"",
	"> teh quoted complaint, kept as it was",
	"",
	'She quoted "tehConfig" back.',
	"",
	"Read https://example.com/docs/teh-config and @src/teh-config.ts first.",
].join("\n");

/** The same prompt with its near-miss name outside the spans mapped, its typos left as typed, and every span byte for byte as typed. */
const fixedWithProtectedSpans = [
	"pleas fix teh src/auth-session.ts in the build",
	"",
	"Use `tehConfig` and mind the fence:",
	"",
	"```ts",
	"const teh = 1;",
	"```",
	"",
	"> teh quoted complaint, kept as it was",
	"",
	'She quoted "tehConfig" back.',
	"",
	"Read https://example.com/docs/teh-config and @src/teh-config.ts first.",
].join("\n");

/** The one mapping the test's Fixer model makes, as the from/to pair it reports back. */
const protectedSpanFixes = JSON.stringify([{ from: "authsesion", to: "src/auth-session.ts" }]);

test("code fences, inline code, blockquote lines, URLs, @ references and quotations reach the main model byte for byte, while the near-miss name around them is mapped and typos are left as typed", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, typedWithProtectedSpans, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixedWithProtectedSpans);
});

/**
 * Run one typed prompt through a real pi session with the test Fixer model applying `env`'s
 * substitutions, and return what the Fixer's model saw and what reaches the main model.
 */
function runTypedPrompt(typed: string, env: Record<string, string>) {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, typed, env);

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");

	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	const main = reached(workspace, "prompterize-test");

	assert.equal(main.length, 1, "the prompt reached the main model once");

	return { fixerRequest: fixer[0].messages.at(-1) ?? "", mainText: main[0].messages.at(-1) };
}

test("text between straight double quotes reaches the Fixer's model as a placeholder and the main model byte for byte, while a near-miss name outside the quotation is mapped and a typo is left as typed", () => {
	const typed = 'pleas fix "tehConfig" and teh authsesion build';

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes('"tehConfig"'), false, "the Fixer's model did not see the quotation");
	assert.equal(placeholdersIn(fixerRequest).length, 1, "the quotation became one placeholder");
	assert.equal(mainText, 'pleas fix "tehConfig" and teh src/auth-session.ts build');
});

test("text between curly double quotes reaches the Fixer's model as a placeholder and the main model byte for byte, while a near-miss name outside the quotation is mapped and a typo is left as typed", () => {
	const typed = "pleas fix “tehConfig” and teh authsesion build";

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes("“tehConfig”"), false, "the Fixer's model did not see the quotation");
	assert.equal(placeholdersIn(fixerRequest).length, 1, "the quotation became one placeholder");
	assert.equal(mainText, "pleas fix “tehConfig” and teh src/auth-session.ts build");
});

test("an unpaired quote mark protects nothing, so the Fixer's model sees the text and its mapping lands", () => {
	const typed = 'pleas fix teh "unclosed authsesion';

	const fixes = JSON.stringify([{ from: "authsesion", to: "src/auth-session.ts" }]);

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: fixes,
	});

	assert.equal(fixerRequest.includes('"unclosed authsesion'), true, "the Fixer's model saw the text after the unpaired quote");
	assert.equal(placeholdersIn(fixerRequest).length, 0, "the unpaired quote made no placeholder");
	assert.equal(mainText, 'pleas fix teh "unclosed src/auth-session.ts');
});

test("a quote mark inside a code span stays part of the code span", () => {
	const typed = 'pleas read `say "tehConfig" aloud` and fix teh authsesion';

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes('say "tehConfig" aloud'), false, "the Fixer's model did not see the code span");
	assert.equal(placeholdersIn(fixerRequest).length, 1, "the code span became one placeholder, not a quotation inside it");
	assert.equal(mainText, 'pleas read `say "tehConfig" aloud` and fix teh src/auth-session.ts');
});

test("a quotation holding an @ reference reaches the Fixer's model as one placeholder and the main model byte for byte, while a near-miss name and a second quotation after it are handled on their own", () => {
	const typed = 'pleas He said "see @src/teh-config.ts" and fix authsesion "b" build';

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes('"see'), false, "the Fixer's model did not see the start of the quotation");
	assert.equal(fixerRequest.includes("@src/teh-config.ts"), false, "the Fixer's model did not see the @ reference on its own");
	assert.equal(placeholdersIn(fixerRequest).length, 2, "the first quotation and the second quotation each became one placeholder");
	assert.equal(mainText, 'pleas He said "see @src/teh-config.ts" and fix src/auth-session.ts "b" build');
});

test("a quotation holding a URL reaches the Fixer's model as one placeholder and the main model byte for byte, while a near-miss name and a second quotation after it are handled on their own", () => {
	const typed = 'pleas She wrote "read https://example.com/teh-config now" then authsesion "c" fails';

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes('"read'), false, "the Fixer's model did not see the start of the quotation");
	assert.equal(fixerRequest.includes("https://"), false, "the Fixer's model did not see the URL on its own");
	assert.equal(placeholdersIn(fixerRequest).length, 2, "the first quotation and the second quotation each became one placeholder");
	assert.equal(mainText, 'pleas She wrote "read https://example.com/teh-config now" then src/auth-session.ts "c" fails');
});

test("a curly quotation holding a URL at its end reaches the Fixer's model as one placeholder and the main model byte for byte, while a near-miss name and a second quotation after it are handled on their own", () => {
	const typed = 'pleas She wrote “see https://example.com/teh-config” and fix authsesion “b” build';

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes("“see"), false, "the Fixer's model did not see the start of the quotation");
	assert.equal(fixerRequest.includes("https://"), false, "the Fixer's model did not see the URL on its own");
	assert.equal(placeholdersIn(fixerRequest).length, 2, "the first quotation and the second quotation each became one placeholder");
	assert.equal(mainText, 'pleas She wrote “see https://example.com/teh-config” and fix src/auth-session.ts “b” build');
});

test("a quotation holding inline code reaches the Fixer's model as one placeholder and the main model byte for byte, while a near-miss name and a second quotation after it are handled on their own", () => {
	const typed = 'pleas say "run `tehConfig` now" and authsesion "b" build';

	const { fixerRequest, mainText } = runTypedPrompt(typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(fixerRequest.includes('"run'), false, "the Fixer's model did not see the start of the quotation");
	assert.equal(fixerRequest.includes("`tehConfig`"), false, "the Fixer's model did not see the inline code on its own");
	assert.equal(placeholdersIn(fixerRequest).length, 2, "the first quotation and the second quotation each became one placeholder");
	assert.equal(mainText, 'pleas say "run `tehConfig` now" and src/auth-session.ts "b" build');
});

test("a mapped prompt appends one Fixer record to the Correction log under XDG_DATA_HOME", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh bug in teh authsesion";
	const fixed = "pleas fix teh bug in teh src/auth-session.ts";
	const before = Date.now();

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
		PROMPTERIZE_TEST_FIX_DELAY_MS: "50",
	});

	const after = Date.now();
	assert.equal(run.status, 0, run.stderr);
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run wrote one line, one Fixer record");
	const record = records[0];
	assert.equal(record.outcome, "fixed");
	assert.equal(record.original, typed, "the text as the Boss typed it");
	assert.equal(record.fixed, fixed, "the text the main model received");
	assert.deepEqual(record.changes, [{ from: "authsesion", to: "src/auth-session.ts" }], "each change the Fixer made, as a from/to pair");
	assert.equal(record.sessionId, SESSION_ID);
	assert.equal(record.repoPath, workspace.repo.path);
	assert.equal(record.remote, workspace.repo.remote);
	assert.equal(record.commit, workspace.repo.commit);
	assert.equal(record.model, "opencode-go/deepseek-v4.1-flash");
	assert.equal(record.thinkingLevel, "low");
	assert.match(
		record.id,
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		"the record's id is a UUID",
	);
	assert.ok(record.durationMs >= 50, `the Fixer call took the 50ms the test provider delayed: ${record.durationMs}`);
	assert.ok(
		Date.parse(record.time) >= before && Date.parse(record.time) <= after,
		`the time is when the prompt was typed: ${record.time}`,
	);
	assert.equal(record.error, undefined, "a fixed run has no error");
});

test("a prompt the Fixer left as it was is logged with outcome unchanged", () => {
	const workspace = makeWorkspace();
	const typed = "pleas fix teh bug in teh parser";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: typed, changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1);
	assert.equal(records[0].outcome, "unchanged");
	assert.equal(records[0].fixed, typed, "the text the main model received is the text as typed");
});

test("a typed prompt with typos and no close real names reaches the main model verbatim, with no Fixer model call and an unchanged log record carrying no model name", () => {
	const workspace = makeWorkspace();
	const typed = "pleas fix teh bug in teh parser";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug in the parser", changes: bugFixes }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "the Fixer's model was not called");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), typed, "the main model received the prompt exactly as typed");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the pass was logged");
	assert.equal(records[0].outcome, "unchanged", "the log records the pass as unchanged");
	assert.equal(records[0].model, "", "the log record carries no model name");
	assert.equal(records[0].fixed, typed, "the log holds the text the main model received");
	assert.deepEqual(records[0].changes, [], "no changes are logged");
});

test("a Kept word is never changed by the Fixer, while the prompt's other mapping still reaches the main model", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "herdr\n");

	const run = runPi(workspace, "check herdr and teh authsesion", {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "herdr", to: "header" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), "check herdr and teh src/auth-session.ts", "the main model receives herdr as typed, teh as typed, and authsesion mapped");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].outcome, "fixed", "the standing mapping is a fixed run");
	assert.equal(records[0].fixed, "check herdr and teh src/auth-session.ts", "the record's fixed text is what the main model received");
	assert.deepEqual(records[0].changes, [
		{ from: "herdr", to: "header", undone: "kept word" },
		{ from: "authsesion", to: "src/auth-session.ts" },
	], "the herdr change is kept in the record and marked undone");
});

test("undoing a Kept word change leaves a later fix on the occurrence the Fixer changed", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "herdr\n");

	const run = runPi(workspace, "form herdr form authsesion", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: "form header from src/auth-session.ts",
			changes: [
				{ from: "herdr", to: "header" },
				{ from: "form", to: "from" },
				{ from: "authsesion", to: "src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), "form herdr from src/auth-session.ts", "undoing herdr does not move the form fix onto the first form");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].fixed, "form herdr from src/auth-session.ts", "the record's fixed text is what the main model received");
	assert.deepEqual(records[0].changes, [
		{ from: "herdr", to: "header", undone: "kept word" },
		{ from: "form", to: "from" },
		{ from: "authsesion", to: "src/auth-session.ts" },
	], "the herdr change is marked undone and the form fix stands at its own place");
});

test("Kept word matching ignores case and ignores blank lines and # comment lines in the list", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "\n# words the Fixer never changes\n   \nHERDR\n");

	const run = runPi(workspace, "check herdr and teh authsesion", {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "herdr", to: "header" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "check herdr and teh src/auth-session.ts", "HERDR in the list keeps a typed herdr");
});

test("a word named only in a # comment line of the Kept words list is not kept", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "# bau\n");

	const run = runPi(workspace, "bau and teh authsesion", {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "bau", to: "bad" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "bad and teh src/auth-session.ts", "a commented word does not stop the Fixer");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(records[0].changes, [
		{ from: "bau", to: "bad" },
		{ from: "authsesion", to: "src/auth-session.ts" },
	], "no change is marked undone");
});

test("a Kept word inside a multi-word from undoes that whole change", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "claude\n");

	const run = runPi(workspace, "claude bridge and teh authsesion", {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "claude bridge", to: "the bridge" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "claude bridge and teh src/auth-session.ts", "the multi-word change holding claude is undone, the mapping still stands");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(records[0].changes, [
		{ from: "claude bridge", to: "the bridge", undone: "kept word" },
		{ from: "authsesion", to: "src/auth-session.ts" },
	], "the multi-word change is marked undone");
});

test("a possibly hint on a Kept word is undone the same way", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "herdr\n");
	const typed = "check herdr teh authsesion";
	const hinted = "check herdr (possibly header) teh src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: hinted,
			changes: [
				{ word: "herdr", possibly: ["header"] },
				{ from: "authsesion", to: "src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "check herdr teh src/auth-session.ts", "no possibly hint follows the Kept word");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(records[0].changes, [
		{ word: "herdr", possibly: ["header"], undone: "kept word" },
		{ from: "authsesion", to: "src/auth-session.ts" },
	], "the possibly hint is marked undone");
});

test("a run whose every change was undone is logged with outcome unchanged", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "herdr\n");
	const typed = "check herdr authsesion now";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([{ from: "herdr authsesion", to: "header src/auth-session.ts" }]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), typed, "the main model receives the prompt as typed");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records[0].outcome, "unchanged", "every change undone logs as unchanged");
	assert.equal(records[0].fixed, typed, "the record's fixed text is the text as typed");
	assert.deepEqual(records[0].changes, [{ from: "herdr authsesion", to: "header src/auth-session.ts", undone: "kept word" }]);
});

test("a possibly hint on a Kept word, with every other change undone, leaves the run unchanged", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	writeKeptWords(workspace, "herdr\n");
	const typed = "check herdr now herdr authsesion";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: "check herdr (possibly header) now header src/auth-session.ts",
			changes: [
				{ word: "herdr", possibly: ["header"] },
				{ from: "herdr authsesion", to: "header src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), typed, "the main model receives the prompt as typed, with no hint");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records[0].outcome, "unchanged");
	assert.deepEqual(records[0].changes, [
		{ word: "herdr", possibly: ["header"], undone: "kept word" },
		{ from: "herdr authsesion", to: "header src/auth-session.ts", undone: "kept word" },
	]);
});

test("a missing Kept words list is treated as empty and the prompt still goes on", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "check herdr and teh authsesion", {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "herdr", to: "header" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "check header and teh src/auth-session.ts", "with no list the Fixer's changes stand");
});

test("an unreadable Kept words list is treated as empty and the prompt still goes on", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	mkdirSync(keptWordsList(workspace), { recursive: true });

	const run = runPi(workspace, "check herdr and teh authsesion", {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "herdr", to: "header" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "check header and teh src/auth-session.ts", "a list that cannot be read keeps nothing");
});

test("the Kept words list falls back to ~/.local/share beside the Correction log when XDG_DATA_HOME is unset", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const fallbackDir = join(workspace.home, ".local", "share", "pi-prompterize");
	mkdirSync(fallbackDir, { recursive: true });
	writeFileSync(join(fallbackDir, "kept-words.txt"), "herdr\n");

	const run = runPi(workspace, "check herdr and teh authsesion", {
		XDG_DATA_HOME: undefined,
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "herdr", to: "header" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main[0].messages.at(-1), "check herdr and teh src/auth-session.ts", "the fallback list keeps herdr");
	const records = fixerRecords(join(fallbackDir, "corrections.jsonl"));
	assert.equal(records.length, 1, "the Correction log sits in the same fallback folder");
});

test("each Fixer run appends its own line, so the log keeps every run in order", () => {
	const workspace = makeWorkspace();

	const first = runPi(workspace, "pleas fix teh parser", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the parser", changes: parserFixes }),
	});

	assert.equal(first.status, 0, first.stderr);

	const second = runPi(workspace, "pleas fix teh reader", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the reader", changes: parserFixes }),
	});

	assert.equal(second.status, 0, second.stderr);
	const records = fixerRecords(correctionLog(workspace));
	const originals = records.map((record) => record.original);
	assert.deepEqual(originals, ["pleas fix teh parser", "pleas fix teh reader"]);
});

test("a failed Fixer call is logged with outcome error and the error's message", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		PROMPTERIZE_TEST_FIX_FAILURE: "the Fixer's model is down",
	});

	assert.equal(run.status, 0, run.stderr);
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1);
	assert.equal(records[0].outcome, "error");
	assert.equal(records[0].error, "the Fixer's model is down");
});

test("the Correction log falls back to ~/.local/share when XDG_DATA_HOME is unset", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		XDG_DATA_HOME: undefined,
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh bug in teh src/auth-session.ts", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const records = fixerRecords(join(workspace.home, ".local", "share", "pi-prompterize", "corrections.jsonl"));
	assert.equal(records.length, 1);
	assert.equal(records[0].outcome, "fixed");
});

test("a skipped prompt and a slash command are not logged", () => {
	const workspace = makeWorkspace();

	const skipped = runPi(workspace, "*pleas fix teh bug in teh parser", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug in the parser", changes: [] }),
	});

	assert.equal(skipped.status, 0, skipped.stderr);

	const command = runPi(workspace, "/model prompterize-test/main", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug in the parser", changes: [] }),
	});

	assert.equal(command.status, 0, command.stderr);
	assert.equal(existsSync(correctionLog(workspace)), false, "neither prompt wrote a Fixer record");
});

test("a repo with no git remote logs the remote as empty and lets the mapped prompt through", () => {
	const workspace = makeWorkspace({ remote: null, files: ["src/auth-session.ts"] });
	const fixed = "pleas fix teh bug in teh src/auth-session.ts";

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1);
	assert.equal(records[0].remote, "");
	assert.equal(records[0].commit, workspace.repo.commit, "the commit is still recorded");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), fixed, "the mapped prompt still reached the main model");
});

test("a Correction log that cannot be written leaves the prompt to go on", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const blocked = join(workspace.dir, "blocked-data-home");
	writeFileSync(blocked, "a file where the data home's folder should be\n");
	const fixed = "pleas fix teh bug in teh src/auth-session.ts";

	const run = runPi(workspace, "pleas fix teh bug in teh authsesion", {
		XDG_DATA_HOME: blocked,
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assert.equal(existsSync(join(blocked, "pi-prompterize")), false, "the log could not be written");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), fixed, "the mapped prompt still reached the main model");
});

test("the Fixer's model sees a placeholder in place of each protected span and never the span itself", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const run = runPi(workspace, typedWithProtectedSpans, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes,
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	const request = fixer[0].messages.at(-1) ?? "";

	const spans = [
		"`tehConfig`",
		["```ts", "const teh = 1;", "```"].join("\n"),
		"> teh quoted complaint, kept as it was",
		'"tehConfig"',
		"https://example.com/docs/teh-config",
		"@src/teh-config.ts",
	];

	for (const span of spans) {
		assert.equal(request.includes(span), false, `the Fixer's model did not see ${JSON.stringify(span)}`);
	}

	assert.equal(placeholdersIn(request).length, spans.length, "each span became its own placeholder");
});

test("each request gets placeholders of its own, so a reply can only ever answer the prompt it was made for", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const first = runPi(workspace, typedWithProtectedSpans, { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes });
	assert.equal(first.status, 0, first.stderr);
	const second = runPi(workspace, typedWithProtectedSpans, { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes });
	assert.equal(second.status, 0, second.stderr);
	const placeholders = reached(workspace, "opencode-go").map((request) => placeholdersIn(request.messages.at(-1) ?? ""));
	assert.equal(placeholders.length, 2, "both prompts reached the Fixer's model");
	assert.notDeepEqual(placeholders[0], placeholders[1], "the placeholders differ from one request to the next");
});

/** The ways a Fixer reply can mishandle a placeholder, each with the word a test name uses for it. */
const placeholderMishandlings = [
	{ mutation: "drop", verb: "drops" },
	{ mutation: "change", verb: "changes" },
	{ mutation: "duplicate", verb: "duplicates" },
	{ mutation: "add", verb: "adds" },
] as const;

/** Each prompt whose placeholder a mishandled reply must not lose, named as a test name names it. */
const placeholderRejectionPrompts = [
	{ label: "a placeholder", typed: typedWithProtectedSpans },
	{ label: "a quotation's placeholder", typed: 'pleas fix "tehConfig" and authsesion now' },
] as const;

for (const { mutation, verb } of placeholderMishandlings) {
	for (const { label, typed } of placeholderRejectionPrompts) {
		test(`a Fixer reply that ${verb} ${label} is rejected, so the prompt goes on as typed and the Correction log records error`, () => {
			const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

			const run = runPi(workspace, typed, {
				PROMPTERIZE_TEST_FIX_PLACEHOLDER_MUTATION: mutation,
			});

			assert.equal(run.status, 0, run.stderr);
			const main = reached(workspace, "prompterize-test");
			assert.equal(main.length, 1, "the prompt reached the main model once");
			assert.equal(main[0].messages.at(-1), typed, "the main model received the prompt exactly as typed");
			const records = fixerRecords(correctionLog(workspace));
			assert.equal(records.length, 1, "the rejected run was logged");
			assert.equal(records[0].outcome, "error", "a rejected reply is an error outcome");
			assert.match(records[0].error ?? "", /placeholder/i, "the record says a placeholder was mishandled");
		});
	}
}

/**
 * The pi-quote-clipboard cases, replayed from the Correction log as the Bead records them. Each
 * prompt is what the extension built: a "Responding to:" label, one or more quoted lines, then a
 * "My response:" line. The model behind each case returned the text with label lines gone, or
 * unchanged, and always with an empty changes list; the extension must prefer the Boss's text
 * over any reply that rewrote it.
 */

/** Correction log record e8a09604: the model dropped "My response:" and reported no change. */
const quoteWithEmptyResponse = ['Responding to:', '> "your comment no"', '', 'My response:'].join("\n");

/** Correction log record 125a8cd2: the model returned the quote as it received it. */
const quoteWithTypedResponse = ['Responding to:', '> "renders outside the quote. Updating"', '', 'My response: testing'].join("\n");

/** Correction log record 94ff8775: the model dropped the leading "Responding to:" line. */
const quoteWithLongReply = `Responding to:
> "your comment no longer renders as part of the quote. The changes are not committed yet. Run /reload in pi
>  to pick up the fix, since pi loads this extension straight from this folder.
>
>  Cause: there was no blank line between the quote and the My response: line.
>
>  The fix is one line in lib/quote.ts, plus a new test and updated docs.
>
>  Should I commit and push to github.com/bradley-mankoff/pi-quote-clipboard? The work Mac would then get the fix with pi
>  update.
>
>  Reloaded keybindings, extensions, skills, prompts, themes, and context files
>
>
>  Responding to:"

My response:`;

test("a reply that drops a pi-quote-clipboard line its changes list does not name is rejected, so the prompt reaches the main model as built", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = `${quoteWithEmptyResponse} authsesion`;

	const run = runPi(workspace, typed, {
		// The logged model's rewrite: the blank line and the "My response:" label it dropped.
		PROMPTERIZE_TEST_FIX_UNREPORTED: JSON.stringify([{ from: "\n\nMy response:", to: "" }]),
	});

	assert.equal(run.status, 0, run.stderr);
	assertRejectedAsUnreported(workspace, typed, /My response:/);
});

test("a reply that drops the Responding to: label from a long pi-quote-clipboard prompt is rejected the same way", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = `${quoteWithLongReply} authsesion`;

	const run = runPi(workspace, typed, {
		// The logged model's rewrite: the label before the quote and the response label after it.
		PROMPTERIZE_TEST_FIX_UNREPORTED: JSON.stringify([
			{ from: "Responding to:\n", to: "" },
			{ from: "\n\nMy response:", to: "" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	assertRejectedAsUnreported(workspace, typed, /Responding to:/);
});

test("a pi-quote-clipboard prompt the Fixer returns unchanged reaches the main model as built and is logged unchanged", () => {
	const workspace = makeWorkspace();
	const run = runPi(workspace, quoteWithTypedResponse, { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions });
	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), quoteWithTypedResponse, "the main model received the prompt exactly as pi-quote-clipboard built it");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].outcome, "unchanged", "a reply that changes nothing is logged unchanged");
	assert.equal(records[0].fixed, quoteWithTypedResponse, "the log holds the text the main model received");
});

test("a pi-quote-clipboard prompt with a reply typed after My response: is mapped when its changes list names the mapping", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = ['Responding to:', '> "renders outside the quote. Updating"', '', 'My response: pleas fix teh authsesion'].join("\n");
	const fixed = ['Responding to:', '> "renders outside the quote. Updating"', '', 'My response: pleas fix teh src/auth-session.ts'].join("\n");
	const run = runPi(workspace, typed, { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: protectedSpanFixes });
	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the quote and the typed reply with its near-miss name mapped, its typos left as typed");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the mapped run was logged");
	assert.equal(records[0].outcome, "fixed", "a reply whose text matches its changes list is accepted");
});

test("a reply that deletes a line its changes list does not name is rejected, so the prompt reaches the main model as typed", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh authsesion\nand keep the reader";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh src/auth-session.ts", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assertRejectedAsUnreported(workspace, typed, /and keep the reader/);
});

test("a reply whose only difference is an unlisted whitespace change is rejected, so the prompt reaches the main model as typed", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh authsesion";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix  teh authsesion", changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	assertRejectedAsUnreported(workspace, typed, /where the reply has " "/);
});

test("fixing i to I in \"is it i who\" reaches the main model as \"is it I who\" with outcome fixed", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "is it i who authsesion";
	const fixed = "is it I who src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: fixed,
			changes: [
				{ from: "i", to: "I" },
				{ from: "authsesion", to: "src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the whole word i fixed, not the i inside is or it");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].outcome, "fixed", "the guard accepted the reply");
	assert.equal(records[0].fixed, fixed, "the Correction log holds the text the main model received");
});

test("a possibly hint for ding lands after the whole word ding, never inside dings", () => {
	const workspace = makeWorkspace({ files: ["extensions/ding.ts", "src/auth-session.ts"] });
	const typed = "fix the dings and the ding file authsesion";
	const hinted = "fix the dings and the ding (possibly extensions/ding.ts) file src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: hinted,
			changes: [
				{ word: "ding", possibly: ["extensions/ding.ts"] },
				{ from: "authsesion", to: "src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), hinted, "the possibly hint follows the whole word ding and leaves dings untouched");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].outcome, "fixed", "the guard accepted the reply");
});

test("each mapping applies at or after the end of the previous change", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "a b authsesion";
	const fixed = "b c src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: fixed,
			changes: [
				{ from: "a", to: "b" },
				{ from: "b", to: "c" },
				{ from: "authsesion", to: "src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the second fix lands on the typed b, not on the b the first fix made");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].outcome, "fixed", "the guard accepted the reply");
});

test("a fix for i lands on the whole word i beside a letter held in two UTF-16 units, never on the i touching it", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	// U+10348 is a Gothic letter: one character, held in two UTF-16 units, so an i beside it is inside a word.
	const astralLetter = "\u{10348}";
	const typed = `${astralLetter}i i${astralLetter} i who authsesion`;
	const fixed = `${astralLetter}i i${astralLetter} I who src/auth-session.ts`;

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: fixed,
			changes: [
				{ from: "i", to: "I" },
				{ from: "authsesion", to: "src/auth-session.ts" },
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the whole word i fixed, not an i touching the two-unit letter");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run was logged");
	assert.equal(records[0].outcome, "fixed", "the guard accepted the reply");
});

/**
 * The real-name tests: the same pi session seam, in a repo whose tracked files are the real names
 * the Fixer may offer its model. A test reads what the Fixer's model was sent and what the main
 * model received, never how the lookup is built.
 */

/** The lines of a Fixer request's system prompt that carry `word` beside `name`, so a test can see the pair without fixing the section's format. */
const linesBeside = (system: string, word: string, name: string): Array<string> =>
	system.split("\n").filter((line) => line.includes(word) && line.includes(name));

test("matching real names ignores case, underscores, hyphens and dots and tolerates small spelling errors", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "fix authsession, Auth.Session, auth_sesion and src/auth-sesion.ts please";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: typed, changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");

	// Each word is close to src/auth-session.ts once case and separators are ignored and one letter
	// is allowed to be wrong: authsession has no separators at all, Auth.Session carries a dot and
	// capitals, auth_sesion an underscore and a missing s, and src/auth-sesion.ts a missing s.
	for (const word of ["authsession", "Auth.Session", "auth_sesion", "src/auth-sesion.ts"]) {
		assert.equal(
			linesBeside(fixer[0].system, word, "src/auth-session.ts").length,
			1,
			`the Fixer's model saw ${word} beside the real name src/auth-session.ts`,
		);
	}
});

test("the Fixer's model request carries only the close real names, never the whole file list and never the conversation", () => {
	const files = ["src/auth-session.ts", "src/unrelated-widget.ts", "docs/notes.md"];
	const workspace = makeWorkspace({ files });
	const typed = "fix the authsession check";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "fix the auth-session.ts check", changes: [{ from: "authsession", to: "auth-session.ts" }] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(linesBeside(fixer[0].system, "authsession", "src/auth-session.ts").length, 1, "the close real name is given to the Fixer's model");

	for (const name of ["README.md", ...files]) {
		if (name === "src/auth-session.ts") {continue;}

		assert.equal(fixer[0].system.includes(name), false, `a real name no typed word is close to stays out of the request: ${name}`);
	}

	assert.deepEqual(fixer[0].messages, [typed], "the request carries the typed prompt and no conversation");
});

test("a misspelled file path in a typed prompt reaches the main model as the real tracked path", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts", "src/parser.ts"] });
	const typed = "pleas fix the bug in src/auth-sesion.ts";
	const fixed = "pleas fix the bug in src/auth-session.ts";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: fixed,
			changes: [{ from: "src/auth-sesion.ts", to: "src/auth-session.ts" }],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(
		linesBeside(fixer[0].system, "src/auth-sesion.ts", "src/auth-session.ts").length,
		1,
		"the tracked path is given to the Fixer's model as the real name for the misspelled one",
	);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the real tracked path");
});

/** The two real names a word with no confident match is close to, as the test's Fixer model names them. */
const closeAuthNames = ["src/auth-session.ts", "src/auth-sessions.ts"];

test("a word with several close matches and no confident one reaches the main model unchanged and followed by a possibly hint", () => {
	const workspace = makeWorkspace({ files: closeAuthNames });
	const typed = "check the authsesion flow";
	const hinted = "check the authsesion (possibly src/auth-session.ts or src/auth-sessions.ts) flow";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: hinted,
			changes: [{ word: "authsesion", possibly: closeAuthNames }],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");

	for (const name of closeAuthNames) {
		assert.equal(linesBeside(fixer[0].system, "authsesion", name).length, 1, `the Fixer's model saw ${name} beside the word it may be close to`);
	}

	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), hinted, "the word stays as typed, followed by the possibly hint");
	assert.match(main[0].messages.at(-1) ?? "", /\(possibly src\/auth-session\.ts or src\/auth-sessions\.ts\)/, "the hint uses the word possibly and names the close matches");
	assert.doesNotMatch(main[0].messages.at(-1) ?? "", /likely/i, "the hint never says likely");
});

test("each change and each possibly hint, with its matches, appears in the Fixer record's list of changes", () => {
	const workspace = makeWorkspace({ files: closeAuthNames });
	const typed = "pleas check the authsesion flow";

	const changes = [{ word: "authsesion", possibly: closeAuthNames }];

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: "pleas check the authsesion (possibly src/auth-session.ts or src/auth-sessions.ts) flow",
			changes,
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the run wrote one Fixer record");
	assert.equal(records[0].outcome, "fixed");
	assert.deepEqual(records[0].changes, changes, "the record holds the possibly hint with its matches");
});

test("the Fixer's instructions tell its model to map a confidently meant word to its real name and otherwise to use a possibly hint, never likely", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "check the authsession flow";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({ text: typed, changes: [] }),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	const system = fixer[0].system;
	assert.match(system, /replace the word with that real name/i, "a confident match is mapped to the real name");
	assert.match(system, /no given real name is a confident match/i, "the model decides confidence, and the instructions name it");
	assert.match(system, /keep the word exactly as typed/i, "an unconfident word stays as typed");
	assert.match(system, /possibly/i, "the hint uses the word possibly");
	assert.match(system, /never "likely"/i, "the instructions forbid likely");
});

/**
 * The real-name harvest tests: the same pi session seam, with the repo's own working tree at the
 * outside edge. The declarations in a source file are the symbols the Fixer may offer its model.
 * A test proves what the Fixer's model was offered and what the main model received; it never
 * reads how the lookup is built.
 */

/** The real names the Fixer's model was offered for `word`, nearest first. */
function namesBeside(system: string, word: string): Array<string> {
	const prefix = `- ${word}: `;
	const line = system.split("\n").find((text) => text.startsWith(prefix));

	return line === undefined ? [] : line.slice(prefix.length).split(", ");
}

/** Run one prompt through the Fixer and return the system prompt its model was sent. */
function fixerSystemFor(workspace: Workspace, typed: string, cwd = workspace.dir): string {
	const run = runPi(workspace, typed, { PROMPTERIZE_TEST_FIX: JSON.stringify({ text: typed, changes: [] }) }, cwd);
	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");

	return fixer[0].system;
}

/** Assert that each typo case's real name is the first name offered for the word typed. */
function assertRightNamesRankFirst(system: string, cases: Array<TypoCase>): void {
	for (const { typed, realName } of cases) {
		assert.equal(namesBeside(system, typed)[0], realName, `the first real name offered for ${typed}`);
	}
}

/** A workspace whose repo holds the four source files of the typo fixture. */
const makeHarvestWorkspace = (): Workspace =>
	makeWorkspace({
		sources: {
			"src/store.ts": fixtureSource("store.ts"),
			"src/layout.js": fixtureSource("layout.js"),
			"src/archive.py": fixtureSource("archive.py"),
			"src/badge.swift": fixtureSource("badge.swift"),
		},
	});

test("the right TypeScript declaration or class member ranks first for each typo in the fixture", () => {
	const workspace = makeHarvestWorkspace();
	const typed = `check ${typescriptTypoCases.map(({ typed }) => typed).join(" ")} please`;
	assertRightNamesRankFirst(fixerSystemFor(workspace, typed), typescriptTypoCases);
});

test("the right JavaScript object-literal method or property ranks first for each typo in the fixture", () => {
	const workspace = makeHarvestWorkspace();
	const typed = `check ${javaScriptTypoCases.map(({ typed }) => typed).join(" ")} please`;
	assertRightNamesRankFirst(fixerSystemFor(workspace, typed), javaScriptTypoCases);
});

test("the right Python declaration, class member or dict key ranks first for each typo in the fixture", () => {
	const workspace = makeHarvestWorkspace();
	const typed = `check ${pythonTypoCases.map(({ typed }) => typed).join(" ")} please`;
	assertRightNamesRankFirst(fixerSystemFor(workspace, typed), pythonTypoCases);
});

test("the right Swift declaration, property or method ranks first for each typo in the fixture", () => {
	const workspace = makeHarvestWorkspace();
	const typed = `check ${swiftTypoCases.map(({ typed }) => typed).join(" ")} please`;
	assertRightNamesRankFirst(fixerSystemFor(workspace, typed), swiftTypoCases);
});

test("a symbol declared in a tracked file is offered to the Fixer's model, and the real symbol reaches the main model", () => {
	const workspace = makeWorkspace({
		sources: { "src/users.ts": "export function getUserById(id: string): string {\n\treturn id;\n}\n" },
	});

	const typed = "pleas fix the getuserbyid call";
	const fixed = "pleas fix the getUserById call";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: fixed,
			changes: [{ from: "getuserbyid", to: "getUserById" }],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(
		namesBeside(fixer[0].system, "getuserbyid")[0],
		"getUserById",
		"the tracked declaration was offered beside the word typed without its capitals",
	);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), fixed, "the main model received the real symbol");
});

test("a half-remembered long symbol with several close declarations reaches the main model unchanged, followed by a possibly hint naming them", () => {
	const symbols = ["loadPromptCatalogFromDisk", "loadPromptCatalogFromDir", "loadPromptCatalogFromUrl"];

	const sources = {
		"src/catalog.ts":
			symbols.map((name) => `export function ${name}(): string[] {\n\treturn [];\n}`).join("\n\n") + "\n",
	};

	const workspace = makeWorkspace({ sources });
	const typed = "check the loadpromptcatalogfrom path";

	const hinted =
		"check the loadpromptcatalogfrom (possibly loadPromptCatalogFromDir or loadPromptCatalogFromUrl or loadPromptCatalogFromDisk) path";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: hinted,
			changes: [
				{
					word: "loadpromptcatalogfrom",
					possibly: ["loadPromptCatalogFromDir", "loadPromptCatalogFromUrl", "loadPromptCatalogFromDisk"],
				},
			],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.deepEqual(
		namesBeside(fixer[0].system, "loadpromptcatalogfrom"),
		["loadPromptCatalogFromDir", "loadPromptCatalogFromUrl", "loadPromptCatalogFromDisk"],
		"each close declaration was offered beside the half-remembered word",
	);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), hinted, "the word stays as typed, followed by the possibly hint");
	assert.doesNotMatch(main[0].messages.at(-1) ?? "", /likely/i, "the hint never says likely");
});

test("a declaration in an untracked file is harvested, so a file written after the commit is offered", () => {
	const workspace = makeWorkspace();
	const file = join(workspace.dir, "src", "fresh-helper.ts");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "export function freshlyWrittenHelper(): string {\n\treturn \"fresh\";\n}\n");
	const system = fixerSystemFor(workspace, "check the freshlyWrittenHeler call");
	assert.equal(
		namesBeside(system, "freshlyWrittenHeler")[0],
		"freshlyWrittenHelper",
		"the untracked file's declaration is offered",
	);
});

test("a session in a git worktree harvests the declarations in that worktree", () => {
	const workspace = makeWorkspace({
		sources: { "src/main-helper.ts": "export function mainCheckoutHelper(): string {\n\treturn \"main\";\n}\n" },
	});

	const worktree = join(workspace.dir, "worktree");
	git(workspace.dir, ["worktree", "add", "--detach", worktree, "HEAD"]);
	const file = join(worktree, "src", "worktree-helper.ts");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "export function onlyInWorktreeHelper(): string {\n\treturn \"worktree\";\n}\n");
	git(worktree, ["add", "src/worktree-helper.ts"]);
	git(worktree, [
		"-c",
		"user.name=prompterize test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--quiet",
		"-m",
		"a declaration that lives only in the worktree",
	]);
	const system = fixerSystemFor(workspace, "check the onlyinworktreehelper call", worktree);
	assert.equal(
		namesBeside(system, "onlyinworktreehelper")[0],
		"onlyInWorktreeHelper",
		"the worktree's declaration is offered",
	);
});

test("a repo with one unreadable file still harvests the declarations in the files it can read", () => {
	const workspace = makeWorkspace({
		sources: {
			"src/readable.ts": "export function goodHelperName(): string {\n\treturn \"good\";\n}\n",
			"src/unreadable.ts": "export function secretHelperName(): string {\n\treturn \"secret\";\n}\n",
		},
	});

	const unreadable = join(workspace.dir, "src", "unreadable.ts");
	chmodSync(unreadable, 0o000);

	try {
		const system = fixerSystemFor(workspace, "check the goodHelerName call");
		assert.equal(
			namesBeside(system, "goodHelerName")[0],
			"goodHelperName",
			"a file ripgrep could not read does not throw away the harvest from the files it could",
		);
	} finally {
		chmodSync(unreadable, 0o644);
	}
});

test("a session in a folder outside a git repo does not scan it for declarations, and the prompt still reaches the main model as typed, with no Fixer model call", () => {
	const workspace = makeWorkspace();
	const outside = mkdtempSync(join(tmpdir(), "pi-prompterize-outside-"));
	outsideDirs.push(outside);
	// A folder outside a repo may hold anything, and a scan of it is unbounded: the stub records
	// any ripgrep run, and the real command would print its whole output for the harvest to hold.
	const marker = join(workspace.dir, "ripgrep-ran");
	writeFileSync(join(workspace.bin, "rg"), `#!/bin/sh\necho ran >> ${marker}\nexit 1\n`, { mode: 0o755 });
	const typed = "fix the someting call";
	const fixed = "fix the something call";

	const run = runPi(
		workspace,
		typed,
		{ PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "someting", to: "something" }] }) },
		outside,
	);

	assert.equal(run.status, 0, run.stderr);
	assert.equal(reached(workspace, "opencode-go").length, 0, "outside a git repo no real names are offered, so the Fixer's model is not called");
	assert.equal(existsSync(marker), false, "a folder outside a git repo is not scanned for declarations");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), typed, "the prompt as typed reached the main model");
});

test("a repo with no declarations still offers git's tracked paths", () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const system = fixerSystemFor(workspace, "check authsesion");
	assert.equal(
		namesBeside(system, "authsesion")[0],
		"src/auth-session.ts",
		"the tracked path is offered when the harvest finds nothing",
	);
});

test("an ordinary English word in the Dictionary is not looked up among real names, while a misspelt name still is", () => {
	const workspace = makeWorkspace({ files: ["SKILL.md", "src/auth-session.ts"] });
	const system = fixerSystemFor(workspace, "Still check authsesion please");

	assert.deepEqual(namesBeside(system, "Still"), [], "Still is in the Dictionary, so no real name is looked up for it");
	assert.equal(system.includes("SKILL.md"), false, "SKILL.md is close to still, so it reached the Fixer's model only through that lookup");
	assert.equal(
		linesBeside(system, "authsesion", "src/auth-session.ts").length,
		1,
		"authsesion is no Dictionary word, so src/auth-session.ts is still offered for it",
	);
});

test("an ordinary English word at the end of a sentence is not looked up among real names", () => {
	const workspace = makeWorkspace({ files: ["SKILL.md", "players.py", "src/auth-session.ts"] });
	const system = fixerSystemFor(workspace, "update the players. is it still authsesion.");

	assert.deepEqual(namesBeside(system, "players"), [], "players at the end of a sentence is in the Dictionary, so no real name is looked up for it");
	assert.equal(system.includes("players.py"), false, "players.py is close to players, so it reached the Fixer's model only through that lookup");
	assert.deepEqual(namesBeside(system, "still"), [], "still at the end of a sentence is in the Dictionary, so no real name is looked up for it");
	assert.equal(system.includes("SKILL.md"), false, "SKILL.md is close to still, so it reached the Fixer's model only through that lookup");
});

test("a Kept word is never looked up among real names", () => {
	const workspace = makeWorkspace({ files: ["CLAUDE.md", "src/auth-session.ts"] });
	writeKeptWords(workspace, "claude\n");
	const system = fixerSystemFor(workspace, "when is claude usage back authsesion");

	assert.deepEqual(namesBeside(system, "claude"), [], "claude is a Kept word, so no real name is looked up for it");
	assert.equal(system.includes("CLAUDE.md"), false, "CLAUDE.md is the real name claude would have been looked up against");
});

test("a word that looks like a path or symbol is still looked up among real names", () => {
	const workspace = makeWorkspace({ files: ["SKILL.md", "src/auth-session.ts"] });
	const system = fixerSystemFor(workspace, "check sTill Auth.Session auth_sesion and src/auth-sesion.ts please");

	// sTill carries a capital after its first letter, Auth.Session a dot and capitals, auth_sesion an
	// underscore and a missing s, and src/auth-sesion.ts slashes, dots and a missing s: none of them is
	// looked up as the plain Dictionary word still or as a whole Dictionary word at all.
	const symbolLikeWords: Array<[string, string]> = [
		["sTill", "SKILL.md"],
		["Auth.Session", "src/auth-session.ts"],
		["auth_sesion", "src/auth-session.ts"],
		["src/auth-sesion.ts", "src/auth-session.ts"],
	];

	for (const [word, name] of symbolLikeWords) {
		assert.equal(linesBeside(system, word, name).length, 1, `the Fixer's model saw ${name} beside the symbol-like word ${word}`);
	}
});

test("a harvest that cannot run falls back to git's tracked paths, and the fixed prompt still reaches the main model", () => {
	const workspace = makeWorkspace({
		files: ["src/auth-session.ts"],
		sources: { "src/session-store.ts": "export function renewSessionToken(): string {\n\treturn \"token\";\n}\n" },
	});

	// A command whose interpreter is absent fails to start, exactly as an uninstalled ripgrep does,
	// so the harvest takes the path a repo without ripgrep takes.
	writeFileSync(join(workspace.bin, "rg"), "#!/nonexistent/rg\n", { mode: 0o755 });
	const fixed = "pleas fix the auth-session.ts check";

	const run = runPi(workspace, "pleas fix the authsesion check", {
		PROMPTERIZE_TEST_FIX: JSON.stringify({
			text: fixed,
			changes: [{ from: "authsesion", to: "auth-session.ts" }],
		}),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(
		namesBeside(fixer[0].system, "authsesion")[0],
		"src/auth-session.ts",
		"git's tracked path is still offered",
	);
	assert.equal(fixer[0].system.includes("renewSessionToken"), false, "a harvest that failed offers no symbol");
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), fixed, "the fixed prompt still reached the main model");
});

test("a path from git and a declaration harvested from a file are offered in the same request", () => {
	const workspace = makeWorkspace({
		files: ["src/auth-session.ts"],
		sources: { "src/token-store.ts": "export function refreshAuthToken(): string {\n\treturn \"token\";\n}\n" },
	});

	const typed = "fix authsesion in refreshauthtoken";
	const fixed = "fix auth-session.ts in refreshAuthToken";

	const run = runPi(workspace, typed, {
		PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
			{ from: "authsesion", to: "auth-session.ts" },
			{ from: "refreshauthtoken", to: "refreshAuthToken" },
		]),
	});

	assert.equal(run.status, 0, run.stderr);
	const fixer = reached(workspace, "opencode-go");
	assert.equal(fixer.length, 1, "the typed prompt reached the Fixer's model");
	assert.equal(
		namesBeside(fixer[0].system, "authsesion")[0],
		"src/auth-session.ts",
		"the tracked path is offered for the word close to it",
	);
	assert.equal(
		namesBeside(fixer[0].system, "refreshauthtoken")[0],
		"refreshAuthToken",
		"the harvested declaration is offered for the word close to it",
	);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), fixed, "both real names reached the main model");
});

/**
 * The tests above drive pi as a `pi -p` subprocess. The status line and Esc need the interactive
 * TUI, which a print-mode subprocess has no terminal for. The tests below run a real pi session
 * in-process through pi's SDK, with a stand-in at pi's UI edge: it records the statuses the
 * interactive footer would show and hands keys to the extension the way the TUI's raw input
 * listener does. The provider fixture stays at the provider edge, exactly as above, so the checks
 * still read what each model received and what the Correction log holds.
 *
 * The stand-in passes "\x1b", the bytes pi's TUI hands an extension when the Boss presses Esc, so
 * these tests drive Esc itself; no manual interactive check is needed.
 */

/** An in-memory session manager from pi's SDK, passed through when a test opens a session. */
type SdkSessionManager = object;

/** A settings manager from pi's SDK, passed through when a test opens a session. */
type SdkSettingsManager = object;

/** The resource loader a test builds: it loads the extension and the test provider into a session. */
type SdkResourceLoader = {
	reload(): Promise<void>;
	getExtensions(): { errors: Array<unknown> };
};

/** The options one test hands pi's resource loader: where the repo, its settings and its extensions live. */
type TestResourceLoaderOptions = {
	cwd: string;
	agentDir: string;
	additionalExtensionPaths: Array<string>;
	noSkills: boolean;
	noPromptTemplates: boolean;
	noThemes: boolean;
	noContextFiles: boolean;
};

/** The options one test hands pi's agent session: where it runs, and the model and managers it runs with. */
type TestAgentSessionOptions = {
	cwd: string;
	agentDir: string;
	model: typeof MAIN_MODEL;
	resourceLoader: SdkResourceLoader;
	sessionManager: SdkSessionManager;
	settingsManager: SdkSettingsManager;
};

/** The slice of pi's SDK the in-process tests use. */
type PiSdk = {
	createAgentSession(options: TestAgentSessionOptions): Promise<{ session: SdkSession }>;
	DefaultResourceLoader: new (options: TestResourceLoaderOptions) => SdkResourceLoader;
	SessionManager: {
		inMemory(cwd: string): SdkSessionManager;
		create(cwd: string, sessionDir: string): SdkSessionManager;
	};
	SettingsManager: { create(cwd: string, agentDir: string): SdkSettingsManager };
};

/** The session operations the in-process tests use. */
type SdkSession = {
	bindExtensions(bindings: { uiContext: unknown; mode: string }): Promise<void>;
	prompt(text: string): Promise<void>;
	dispose(): void;
};

/** The installed pi package, found from the `pi` binary on PATH, so the tests use the same pi as the CLI. */
function piPackageRoot(): string {
	const bin = (process.env.PATH ?? "")
		.split(delimiter)
		.map((directory) => join(directory, "pi"))
		.find((path) => existsSync(path));

	if (bin === undefined) {throw new Error("pi is not on PATH");}

	for (let directory = dirname(realpathSync(bin)); ; directory = dirname(directory)) {
		const manifest = join(directory, "package.json");

		if (existsSync(manifest)) {
			const { name }: { name?: string } = JSON.parse(readFileSync(manifest, "utf8"));

			if (name === "@earendil-works/pi-coding-agent") {return directory;}
		}

		if (dirname(directory) === directory) {throw new Error(`the package that holds ${bin} is not on disk`);}
	}
}

/** pi's SDK, loaded once from the installed package. */
let piSdk: Promise<PiSdk> | undefined;

const loadPiSdk = (): Promise<PiSdk> =>
	(piSdk ??= import(pathToFileURL(join(piPackageRoot(), "dist", "index.js")).href).then((module: PiSdk) => module));

/** The main model the in-process session runs, as the test provider registers it. */
const MAIN_MODEL = {
	id: "main",
	name: "main",
	api: "prompterize-test",
	provider: "prompterize-test",
	baseUrl: "http://localhost:0",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 4096,
};

/** One status the TUI was asked to show. */
type StatusChange = { key: string; text: string | undefined };

/** pi's UI port as a test sees it: the statuses the footer would show, and the keys the editor receives. */
type TestTui = {
	statuses: Array<StatusChange>;
	ui: object;
	/** Hand a key to pi's terminal input listeners, as the TUI does. */
	press(data: string): void;
};

/** The TUI stand-in: it records status changes and lets a test press a key. */
function makeTestTui(): TestTui {
	const statuses: Array<StatusChange> = [];
	const inputHandlers = new Set<(data: string) => { consume?: boolean } | undefined>();

	const ui = {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: () => {},
		onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined) {
			inputHandlers.add(handler);

			return () => inputHandlers.delete(handler);
		},
		setStatus(key: string, text: string | undefined) {
			statuses.push({ key, text });
		},
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined,
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		setEditorComponent: () => {},
		getEditorComponent: () => undefined,
		theme: {},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "no theme in the test's UI" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};

	return {
		statuses,
		ui,
		press(data) {
			for (const handler of inputHandlers) {handler(data);}
		},
	};
}

/** Wait for something a session does in the background, failing the test rather than hanging forever. */
async function waitFor(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!condition()) {
		if (Date.now() > deadline) {throw new Error(`timed out waiting for ${what}`);}

		await new Promise<void>((resolve) => {
			setTimeout(resolve, 10);
		});
	}
}

/** What a test sets beyond the workspace: the extension's environment, and work to do while the Fixer runs. */
type InteractiveOptions = {
	env?: Record<string, string | undefined>;
	/** The session folder a persisted session runs under, whose parent is the sessions root the Weekly harvest reads; an in-memory session when left out. */
	sessionDir?: string;
	/** The environment for each prompt, in order, over `env`: the test provider reads its settings per request, so one session can play a different Fixer reply and main reply on each turn. */
	promptEnvs?: ReadonlyArray<Record<string, string | undefined>>;
	duringFixer?: (tui: TestTui) => Promise<void> | void;
};

/**
 * Run one or more typed prompts through a real pi session in-process, with the TUI stand-in at
 * the UI edge. The environment is swapped for the session's duration and restored afterwards, so
 * each test starts clean even though the process is shared. A second prompt is the Boss's reply
 * to the first run, which is what lets a test answer a Question round.
 */
async function runInteractiveSession(
	workspace: Workspace,
	prompts: string | ReadonlyArray<string>,
	options: InteractiveOptions = {},
): Promise<TestTui> {
	const typedPrompts = typeof prompts === "string" ? [prompts] : prompts;
	const savedEnvironment = { ...process.env };

	for (const [key, value] of Object.entries(piEnv(workspace, options.env ?? {}))) {
		if (value === undefined) {delete process.env[key];}
		else {process.env[key] = value;}
	}

	const tui = makeTestTui();
	let session: SdkSession | undefined;

	try {
		const sdk = await loadPiSdk();

		const loader = new sdk.DefaultResourceLoader({
			cwd: workspace.dir,
			agentDir: workspace.agentDir,
			additionalExtensionPaths: [extension, testProvider],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});

		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, [], "the extension and test provider loaded");
		session = (
			await sdk.createAgentSession({
				cwd: workspace.dir,
				agentDir: workspace.agentDir,
				model: MAIN_MODEL,
				resourceLoader: loader,
				sessionManager:
					options.sessionDir === undefined
						? sdk.SessionManager.inMemory(workspace.dir)
						: sdk.SessionManager.create(workspace.dir, options.sessionDir),
				settingsManager: sdk.SettingsManager.create(workspace.dir, workspace.agentDir),
			})
		).session;
		await session.bindExtensions({ uiContext: tui.ui, mode: "tui" });

		for (const [index, typed] of typedPrompts.entries()) {
			for (const [key, value] of Object.entries(options.promptEnvs?.[index] ?? {})) {
				if (value === undefined) {delete process.env[key];}
				else {process.env[key] = value;}
			}

			const prompt = session.prompt(typed);

			if (options.duringFixer !== undefined && index === 0) {
				await waitFor(() => reached(workspace, "opencode-go").length === 1, "the Fixer's model request");
				await options.duringFixer(tui);
			}

			await prompt;
		}
	} finally {
		session?.dispose();

		for (const key of Object.keys(process.env)) {
			if (!(key in savedEnvironment)) {delete process.env[key];}
		}

		Object.assign(process.env, savedEnvironment);
	}

	return tui;
}

test("pi shows the fixing prompt… status while the Fixer's model call runs and clears it when the call succeeds", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const tui = await runInteractiveSession(workspace, "pleas fix teh bug in teh authsesion", {
		env: {
			PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh bug in teh src/auth-session.ts", changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
			PROMPTERIZE_TEST_FIX_DELAY_MS: "150",
		},
		duringFixer: (running) => {
			assert.equal(reached(workspace, "opencode-go").length, 1, "the Fixer's model was asked while the status showed");
			assert.deepEqual(
				running.statuses,
				[{ key: "prompterize", text: "fixing prompt…" }],
				"the status showed before the model's reply and had not yet been cleared",
			);
		},
	});

	assert.deepEqual(
		tui.statuses,
		[
			{ key: "prompterize", text: "fixing prompt…" },
			{ key: "prompterize", text: undefined },
		],
		"the status was cleared once the call ended",
	);
});

test("pi clears the fixing prompt… status when the Fixer's model call fails", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const tui = await runInteractiveSession(workspace, "pleas fix teh bug in teh authsesion", {
		env: {
			PROMPTERIZE_TEST_FIX_FAILURE: "the Fixer's model is down",
			PROMPTERIZE_TEST_FIX_DELAY_MS: "100",
		},
		duringFixer: (running) => {
			assert.equal(running.statuses.at(-1)?.text, "fixing prompt…", "the status is shown while the failing call runs");
		},
	});

	assert.deepEqual(tui.statuses.map(({ text }) => text), ["fixing prompt…", undefined], "the status was cleared after the failure");
});

test("pi clears the fixing prompt… status when Esc cancels the Fixer's model call", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });

	const tui = await runInteractiveSession(workspace, "pleas fix teh bug in teh authsesion", {
		env: {
			PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "Please fix the bug in the parser", changes: [] }),
			PROMPTERIZE_TEST_FIX_DELAY_MS: "2000",
		},
		duringFixer: (running) => {
			assert.equal(running.statuses.at(-1)?.text, "fixing prompt…", "the status is shown while the call runs");
			running.press("\u001b");
		},
	});

	assert.deepEqual(tui.statuses.map(({ text }) => text), ["fixing prompt…", undefined], "the status was cleared after the cancellation");
});

test("Esc during the Fixer's model call sends the original prompt to the main model and the Correction log records cancelled with the time waited", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const typed = "pleas fix teh bug in teh authsesion";
	await runInteractiveSession(workspace, typed, {
		env: {
			PROMPTERIZE_TEST_FIX: JSON.stringify({ text: "pleas fix teh bug in teh src/auth-session.ts", changes: [] }),
			PROMPTERIZE_TEST_FIX_DELAY_MS: "2000",
		},
		duringFixer: async (running) => {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 200);
			});
			running.press("\u001b");
		},
	});
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.length, 1, "the prompt reached the main model once");
	assert.equal(main[0].messages.at(-1), typed, "the main model received the prompt exactly as typed");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1, "the cancelled run wrote one Fixer record");
	assert.equal(records[0].outcome, "cancelled");
	assert.equal(records[0].original, typed);
	assert.equal(records[0].fixed, typed, "the log holds the text the main model received");
	assert.deepEqual(records[0].changes, []);
	assert.equal(records[0].error, undefined);
	assert.ok(records[0].durationMs >= 200, `the log records the time waited: ${records[0].durationMs}ms`);
});

test("a Fixer call longer than three seconds is still waited for, and its mapping reaches the main model", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	const fixed = "pleas fix teh bug in teh src/auth-session.ts";
	await runInteractiveSession(workspace, "pleas fix teh bug in teh authsesion", {
		env: {
			PROMPTERIZE_TEST_FIX: JSON.stringify({ text: fixed, changes: [{ from: "authsesion", to: "src/auth-session.ts" }] }),
			PROMPTERIZE_TEST_FIX_DELAY_MS: "3200",
		},
	});
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), fixed, "the main model received the mapping from the slow call");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 1);
	assert.equal(records[0].outcome, "fixed");
	assert.ok(records[0].durationMs >= 3000, `the slow call was waited for: ${records[0].durationMs}ms`);
});

/**
 * The Question round tests: the main model's reply holds a round in the grilling skill's format,
 * the Boss answers with his next typed prompt, and the Correction log records the round. The
 * tests read the log through the same seam as every test above.
 */

/** A main-model reply holding one Question round, formatted as the grilling skill formats one. */
const questionRoundReply = [
	"**Round 1**",
	"",
	"❓ **Q1** - **Which parser?**",
	"",
	"The repo has two parsers, and I cannot tell which one you meant.",
	"",
	"Should I change the JSON parser?",
	"",
	"➡️ Yes, change the JSON parser.",
	"",
	"---",
	"",
	"❓ **Q2** - **Which call site?**",
	"",
	"I found two callers of the parser.",
	"",
	"Should I change both callers?",
	"",
	"➡️ Yes, change both callers.",
	"",
	"---",
	"",
	"**For your information**: I read `src/parser.ts`.",
].join("\n");

/** The round's two questions as the Correction log should hold them, each with its suggestion. */
const questionRoundQuestions = [
	[
		"❓ **Q1** - **Which parser?**",
		"",
		"The repo has two parsers, and I cannot tell which one you meant.",
		"",
		"Should I change the JSON parser?",
		"",
		"➡️ Yes, change the JSON parser.",
	].join("\n"),
	[
		"❓ **Q2** - **Which call site?**",
		"",
		"I found two callers of the parser.",
		"",
		"Should I change both callers?",
		"",
		"➡️ Yes, change both callers.",
	].join("\n"),
];

test("a Question round in the agent's reply followed by the Boss's next typed prompt appends one Question round record, linked to the Fixer record that caused it", async () => {
	const workspace = makeWorkspace();
	const typed = "fix the parser";
	const answers = "yes";
	await runInteractiveSession(workspace, [typed, answers], {
		env: { PROMPTERIZE_TEST_REPLY: questionRoundReply, PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	const rounds = questionRoundRecords(correctionLog(workspace));
	assert.equal(rounds.length, 1, "the Question round and its answers wrote one record");
	const round = rounds[0];
	assert.match(
		round.id,
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		"the record has an id of its own",
	);
	assert.deepEqual(round.questions, questionRoundQuestions, "the record holds the questions as the agent asked them");
	assert.equal(round.answers, answers, "the record holds the Boss's next typed prompt as the answers");
	assert.equal(round.prompt, typed, "the record holds the prompt that caused the round");
	const fixer = fixerRecords(correctionLog(workspace));
	assert.equal(round.fixerRecordId, fixer[0]?.id, "the record links to the Fixer record for the prompt that caused it");
	assert.equal(round.repoPath, workspace.repo.path);
	assert.equal(round.remote, workspace.repo.remote);
	assert.equal(round.commit, workspace.repo.commit);
});

test("with the Fixer off, a Question round record holds the causing prompt itself instead of a Fixer record id", async () => {
	const settings = { prompterize: { fixer: { enabled: false } } };
	const workspace = makeWorkspace({ settings });
	const typed = "fix the parser";
	await runInteractiveSession(workspace, [typed, "yes"], {
		env: { PROMPTERIZE_TEST_REPLY: questionRoundReply },
	});
	const rounds = questionRoundRecords(correctionLog(workspace));
	assert.equal(rounds.length, 1, "the Question round and its answers wrote one record");
	assert.equal(rounds[0].prompt, typed, "the record holds the prompt that caused the round");
	assert.equal(rounds[0].fixerRecordId, undefined, "with the Fixer off there is no Fixer record to link to");
});

test("an agent reply with no Question round adds no Question round record", async () => {
	const workspace = makeWorkspace();
	await runInteractiveSession(workspace, ["fix the parser", "thanks"], {
		env: { PROMPTERIZE_TEST_REPLY: "The parser is fixed.", PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	assert.equal(fixerRecords(correctionLog(workspace)).length, 2, "both typed prompts went through the Fixer and were logged");
	assert.equal(questionRoundRecords(correctionLog(workspace)).length, 0, "no reply held a Question round, so no Question round record was written");
});

/**
 * Session agent words: a word the main agent wrote earlier in the same session, that is not in
 * the Dictionary, counts as a Kept word when the Fixer runs on a later prompt in that session.
 * Each test runs two prompts in one in-process session: the first prompt's main-agent reply is
 * the earlier writing, and the second prompt's Fixer reply tries to change the word.
 */

test("a word the main agent wrote earlier in the same session counts as a Kept word, so the change to it is logged undone", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	await runInteractiveSession(workspace, ["check teh parser", "check zorbix and teh authsesion"], {
		promptEnvs: [
			{
				PROMPTERIZE_TEST_REPLY: "the zorbix is ready",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([{ from: "teh", to: "the" }]),
			},
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
					{ from: "zorbix", to: "orbit" },
					{ from: "authsesion", to: "src/auth-session.ts" },
				]),
			},
		],
	});
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), "check zorbix and teh src/auth-session.ts", "the main agent receives zorbix as typed and teh as typed, while authsesion is mapped");
	const records = fixerRecords(correctionLog(workspace));
	assert.equal(records.length, 2, "both typed prompts went through the Fixer and were logged");
	assert.deepEqual(
		records[1].changes,
		[
			{ from: "zorbix", to: "orbit", undone: "kept word" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		],
		"the zorbix change is logged undone and the mapping stands",
	);
	assert.equal(records[1].fixed, "check zorbix and teh src/auth-session.ts", "the record's fixed text is what the main agent received");
});

test("a word that appears only in the Boss's earlier prompts does not count as a Kept word", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	await runInteractiveSession(workspace, ["check bossixword teh parser", "check bossixword and teh authsesion"], {
		promptEnvs: [
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([{ from: "teh", to: "the" }]),
			},
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
					{ from: "bossixword", to: "orbit" },
					{ from: "authsesion", to: "src/auth-session.ts" },
				]),
			},
		],
	});
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), "check orbit and teh src/auth-session.ts", "the fix of the Boss's own word still reaches the main agent");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(
		records.at(-1)?.changes,
		[
			{ from: "bossixword", to: "orbit" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		],
		"neither change is logged undone",
	);
});

test("a Dictionary word the agent wrote, such as form, does not count as a Kept word", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	await runInteractiveSession(workspace, ["check teh parser", "check form teh authsesion"], {
		promptEnvs: [
			{
				PROMPTERIZE_TEST_REPLY: "the form is ready",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([{ from: "teh", to: "the" }]),
			},
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
					{ from: "form", to: "from" },
					{ from: "authsesion", to: "src/auth-session.ts" },
				]),
			},
		],
	});
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), "check from teh src/auth-session.ts", "the fix of form to from still reaches the main agent");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(
		records.at(-1)?.changes,
		[
			{ from: "form", to: "from" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		],
		"neither change is logged undone",
	);
});

test("a word in the arguments of a tool call the agent made earlier in the session counts as a Kept word", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	await runInteractiveSession(workspace, ["check teh parser", "check argwordtool and teh authsesion"], {
		promptEnvs: [
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([{ from: "teh", to: "the" }]),
				PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS: JSON.stringify({ note: "argwordtool" }),
				PROMPTERIZE_TEST_TOOL_RESULT: "tool result",
			},
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
					{ from: "argwordtool", to: "orbit" },
					{ from: "authsesion", to: "src/auth-session.ts" },
				]),
				PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS: undefined,
			},
		],
	});
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), "check argwordtool and teh src/auth-session.ts", "the main agent receives the tool argument word as typed and teh as typed, while authsesion is mapped");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(
		records.at(-1)?.changes,
		[
			{ from: "argwordtool", to: "orbit", undone: "kept word" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		],
		"the tool argument word's change is logged undone and the mapping stands",
	);
});

test("a word that appears only in a tool result does not count as a Kept word", async () => {
	const workspace = makeWorkspace({ files: ["src/auth-session.ts"] });
	await runInteractiveSession(workspace, ["check teh parser", "check resultwordtool and teh authsesion"], {
		promptEnvs: [
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([{ from: "teh", to: "the" }]),
				PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS: JSON.stringify({ note: "hello" }),
				PROMPTERIZE_TEST_TOOL_RESULT: "the resultwordtool is back",
			},
			{
				PROMPTERIZE_TEST_REPLY: "done",
				PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: JSON.stringify([
					{ from: "resultwordtool", to: "orbit" },
					{ from: "authsesion", to: "src/auth-session.ts" },
				]),
				PROMPTERIZE_TEST_MAIN_TOOL_ARGUMENTS: undefined,
			},
		],
	});
	const main = reached(workspace, "prompterize-test");
	assert.ok(
		main[1]?.messages.some((message) => message.includes("resultwordtool")),
		"the tool result carrying resultwordtool reached the main agent on the first turn, so the word was in the session branch only as a tool result",
	);
	assert.equal(main.at(-1)?.messages.at(-1), "check orbit and teh src/auth-session.ts", "the fix of a word only a tool result returned still reaches the main agent");
	const records = fixerRecords(correctionLog(workspace));
	assert.deepEqual(
		records.at(-1)?.changes,
		[
			{ from: "resultwordtool", to: "orbit" },
			{ from: "authsesion", to: "src/auth-session.ts" },
		],
		"neither change is logged undone",
	);
});

/**
 * The Weekly harvest: when a pi session starts and a week has passed for that pi's sessions
 * root, each non-Dictionary word the Fixer changed that an agent also wrote in a reply in a
 * session under the root joins the Kept words list. These tests seed a Correction log and a
 * temporary sessions root, then start a real pi session under a persisted session folder
 * inside the root and read the Kept words list the harvest leaves. The harvest runs in the
 * background, so a test waits for the word it expects rather than reading at session start.
 */

/** Where the harvest state lives beside the Correction log, under XDG_DATA_HOME. */
const harvestState = (workspace: Workspace): string => join(workspace.data, "pi-prompterize", "kept-words-harvest.json");

/** The Kept words list the harvest writes, or an empty string when no harvest has written it. */
function keptWordsText(workspace: Workspace): string {
	return existsSync(keptWordsList(workspace)) ? readFileSync(keptWordsList(workspace), "utf8") : "";
}

/** The last-harvest time each sessions root has recorded, as the harvest state holds it. */
type HarvestTimes = { [sessionsRoot: string]: string };

/** The last-harvest times the harvest state holds. */
function harvestTimes(workspace: Workspace) {
	const value: unknown = JSON.parse(readFileSync(harvestState(workspace), "utf8"));

	if (typeof value !== "object" || value === null || Array.isArray(value)) {throw new Error("the harvest state is not an object");}

	const times: HarvestTimes = {};

	for (const [root, time] of Object.entries(value)) {
		if (typeof time !== "string") {throw new Error("a harvest time is not a string");}

		times[root] = time;
	}

	return times;
}

/** An ISO time `days` before now, for seeding Correction log records and harvest state. */
const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

/** One hand-written session file under a sessions root, holding the messages one test names. A message with `toolCall` set is an assistant tool call carrying the text as its argument. */
function writeSessionFile(root: string, name: string, messages: Array<{ role: string; text: string; toolCall?: boolean }>): void {
	writeSessionFileAt(root, join("seeded-project", name), messages);
}

/** One hand-written session file at `relativePath` under a sessions root, for the folder shapes a real pi lays down: a conversational session's folder, a literal worktrees folder, and the encoded folder pi names for a working directory inside a worktree. */
function writeSessionFileAt(root: string, relativePath: string, messages: Array<{ role: string; text: string; toolCall?: boolean }>): void {
	const path = join(root, relativePath);
	mkdirSync(dirname(path), { recursive: true });
	const name = basename(relativePath);

	const lines = [
		JSON.stringify({ type: "session", version: 3, id: `seeded-${name}`, timestamp: daysAgo(1), cwd: workspaceDirFor(root) }),
		...messages.map((message, index) =>
			JSON.stringify({
				type: "message",
				id: `seeded-${name}-${index}`,
				parentId: index === 0 ? null : `seeded-${name}-${index - 1}`,
				timestamp: daysAgo(1),
				message:
					message.role === "assistant" && message.toolCall === true
						? { role: "assistant", content: [{ type: "toolCall", id: `call-${name}-${index}`, name: "bash", arguments: { command: message.text } }] }
						: message.role === "assistant"
							? { role: "assistant", content: [{ type: "text", text: message.text }] }
							: { role: "user", content: message.text },
			}),
		),
	];

	writeFileSync(path, `${lines.join("\n")}\n`);
}

/** The folder a seeded session file claims as its working directory; the harvest never reads it. */
function workspaceDirFor(root: string): string {
	return dirname(dirname(root));
}

/**
 * Seed the Correction log with Fixer records changing the words a test names. Each record is
 * written the way the extension writes them, at the ISO time the test gives.
 */
function writeCorrectionLog(
	workspace: Workspace,
	records: Array<{ time: string; changes: Array<object> }>,
): void {
	mkdirSync(dirname(correctionLog(workspace)), { recursive: true });

	const lines = records.map((record, index) =>
		JSON.stringify({
			id: `seeded-record-${index}`,
			time: record.time,
			sessionId: SESSION_ID,
			repoPath: workspace.repo.path,
			remote: workspace.repo.remote,
			commit: workspace.repo.commit,
			model: "opencode-go/deepseek-v4.1-flash",
			thinkingLevel: "low",
			durationMs: 1,
			outcome: "fixed",
			original: "seeded prompt",
			fixed: "seeded prompt",
			changes: record.changes,
		}),
	);

	writeFileSync(correctionLog(workspace), `${lines.join("\n")}\n`);
}

/** A sessions root under the workspace's home, with the session folder inside it a test starts pi under. */
type SessionsRoot = { root: string; sessionDir: string };

/** A sessions root and the session folder a test starts pi under inside it. */
function makeSessionsRoot(workspace: Workspace, name: string): SessionsRoot {
	const root = join(workspace.home, name);
	const sessionDir = join(root, "project");
	mkdirSync(sessionDir, { recursive: true });

	return { root, sessionDir };
}

/** Wait until the Kept words list holds `word`, failing rather than hanging when the harvest never adds it. */
async function waitForKeptWord(workspace: Workspace, word: string): Promise<void> {
	await waitFor(() => keptWordsText(workspace).split("\n").includes(word), `the harvest to add ${word} to the Kept words list`, 30_000);
}

/** Wait until the harvest state records a time for `root`: the state is written after the words, so a test reads it only once it lands. */
async function waitForHarvestTime(workspace: Workspace, root: string): Promise<void> {
	await waitFor(() => {
		try {
			return existsSync(harvestState(workspace)) && root in harvestTimes(workspace);
		} catch {
			return false;
		}
	}, `the harvest to record a time for ${root}`, 30_000);
}

/**
 * The local calendar date of `date`, as the harvest writes it in its `# added` line. Formatted
 * through `Intl.DateTimeFormat` rather than with the padding arithmetic the harvest itself
 * uses, so the expected value comes from an independent source and cannot merely agree with
 * a bug in that arithmetic.
 */
function localDateText(date: Date): string {
	const parts = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
	const byKind = new Map(parts.map((part) => [part.type, part.value]));

	return `${byKind.get("year")}-${byKind.get("month")}-${byKind.get("day")}`;
}

/**
 * A pi stand-in for calling the harvest directly, where only `exec` is used: ripgrep's side of
 * pi, at the edge the harvest already crosses. A test awaits the harvest itself, so it knows
 * the background pass has finished rather than guessing from a pause.
 */
function fakePi(exec: ExtensionAPI["exec"]): Pick<ExtensionAPI, "exec"> {
	return { exec };
}

test("starting a session harvests the word an assistant message wrote and leaves the word only a user message wrote", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "zorbix", to: "orbit" },
				{ from: "onlyuserword", to: "something" },
			],
		},
	]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the zorbix is ready" }]);
	writeSessionFile(root, "user.jsonl", [{ role: "user", text: "please check onlyuserword" }]);

	const harvestDateBefore = localDateText(new Date());

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "zorbix");
	await waitForHarvestTime(workspace, root);

	const text = keptWordsText(workspace);
	const harvestDateAfter = localDateText(new Date());
	assert.ok(
		text.includes(`# added ${harvestDateBefore} by the weekly harvest\nzorbix\n`) ||
			text.includes(`# added ${harvestDateAfter} by the weekly harvest\nzorbix\n`),
		"zorbix joins under a dated harvest line naming the local date",
	);
	assert.equal(text.includes("onlyuserword"), false, "a word only the Boss wrote never joins");
	const times = harvestTimes(workspace);
	assert.deepEqual(Object.keys(times), [root], "the harvest state records this sessions root");
	assert.ok(Math.abs(Date.parse(times[root]) - Date.now()) < 60_000, "the recorded harvest time is when the harvest ran");
});

test("starting another session within the week adds nothing, and the recorded harvest time stands", async () => {
	const workspace = makeWorkspace();
	const { root } = makeSessionsRoot(workspace, "sessions");
	const seededState = `${JSON.stringify({ [root]: daysAgo(0) }, null, 2)}\n`;
	mkdirSync(dirname(harvestState(workspace)), { recursive: true });
	writeFileSync(harvestState(workspace), seededState);
	writeCorrectionLog(workspace, [{ time: daysAgo(0), changes: [{ from: "secondweekword", to: "orbit" }] }]);
	writeSessionFile(root, "later.jsonl", [{ role: "assistant", text: "the secondweekword is ready" }]);
	let searches = 0;

	const pi = fakePi(async () => {
		searches += 1;

		return { stdout: "", stderr: "", code: 1, killed: false };
	});

	// Called directly and awaited, so the test knows the pass has finished: within the week it
	// must not even search the sessions root, let alone add the new word.
	await runWeeklyHarvest(pi, root, keptWordsList(workspace));

	assert.equal(searches, 0, "within the week the harvest does not search the sessions root");
	assert.equal(keptWordsText(workspace).includes("secondweekword"), false, "within the week nothing is added");
	assert.equal(readFileSync(harvestState(workspace), "utf8"), seededState, "the recorded harvest time is unchanged");
});

test("each sessions root harvests on its own week, so a root with no recorded harvest reads the whole log", async () => {
	const workspace = makeWorkspace();
	const first = makeSessionsRoot(workspace, "sessions-a");
	const second = makeSessionsRoot(workspace, "sessions-b");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "rootaword", to: "orbit" },
				{ from: "rootbword", to: "orbit" },
			],
		},
	]);
	writeSessionFile(first.root, "assistant.jsonl", [{ role: "assistant", text: "the rootaword is ready" }]);
	writeSessionFile(second.root, "assistant.jsonl", [{ role: "assistant", text: "the rootbword is ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir: first.sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "rootaword");
	await waitForHarvestTime(workspace, first.root);

	assert.equal(keptWordsText(workspace).includes("rootbword"), false, "the first root's harvest adds only the word its agents wrote");
	assert.deepEqual(Object.keys(harvestTimes(workspace)), [first.root], "only the first root has a recorded harvest");

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir: second.sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "rootbword");
	await waitForHarvestTime(workspace, second.root);

	const times = harvestTimes(workspace);
	assert.deepEqual(Object.keys(times).sort(), [first.root, second.root].sort(), "each root records its own harvest time");
	assert.equal(keptWordsText(workspace).split("\n").filter((line) => line === "rootaword").length, 1, "rootaword is not added twice");
});

test("a later harvest reads only the Correction log records since that root's last harvest", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	mkdirSync(dirname(harvestState(workspace)), { recursive: true });
	const seededTime = daysAgo(8);
	writeFileSync(harvestState(workspace), `${JSON.stringify({ [root]: seededTime }, null, 2)}\n`);
	writeCorrectionLog(workspace, [
		{ time: daysAgo(9), changes: [{ from: "beforewordx", to: "orbit" }] },
		{ time: daysAgo(1), changes: [{ from: "afterwordx", to: "orbit" }] },
	]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the beforewordx and afterwordx are ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "afterwordx");
	await waitFor(
		() => {
			try {
				return harvestTimes(workspace)[root] !== seededTime;
			} catch {
				return false;
			}
		},
		"the harvest to record its time",
	);

	assert.equal(keptWordsText(workspace).includes("beforewordx"), false, "a word changed before the last harvest is not read again");
	assert.match(
		harvestTimes(workspace)[root] ?? "",
		/^\d{4}-\d{2}-\d{2}T/,
		"the root's harvest time is recorded anew",
	);
	assert.notEqual(harvestTimes(workspace)[root], seededTime, "the recorded time moved from the seeded week ago");
});

test("Dictionary words, Kept words and Undone changes are never harvest candidates", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeKeptWords(workspace, "herdr\n");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "form", to: "from" },
				{ from: "herdr", to: "header" },
				{ from: "undonewordx", to: "orbit", undone: "kept word" },
				{ from: "zorbix", to: "orbit" },
			],
		},
	]);
	writeSessionFile(root, "assistant.jsonl", [
		{ role: "assistant", text: "the form and herdr and undonewordx and zorbix are ready" },
	]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "zorbix");

	const keptLines = keptWordsText(workspace)
		.split("\n")
		.filter((line) => line.length > 0 && !line.startsWith("#"));

	assert.deepEqual(keptLines, ["herdr", "zorbix"], "only the genuine candidate joins the words already kept");
});

test("a harvest that fails leaves the last-harvest time unchanged and ends quietly", async () => {
	const workspace = makeWorkspace();
	const { root } = makeSessionsRoot(workspace, "sessions");
	const seededState = `${JSON.stringify({ [root]: daysAgo(8) }, null, 2)}\n`;
	mkdirSync(dirname(harvestState(workspace)), { recursive: true });
	writeFileSync(harvestState(workspace), seededState);
	// The Kept words list as a directory cannot be read or appended to, so the harvest fails.
	mkdirSync(keptWordsList(workspace), { recursive: true });
	writeCorrectionLog(workspace, [{ time: daysAgo(1), changes: [{ from: "zorbix", to: "orbit" }] }]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the zorbix is ready" }]);
	const pi = fakePi(async () => ({ stdout: "./seeded-project/assistant.jsonl\n", stderr: "", code: 0, killed: false }));

	// Awaiting the harvest itself is the settled point: it resolves rather than rejecting, so a
	// caller that launches it unawaited on session_start is never disturbed by the failure.
	await runWeeklyHarvest(pi, root, keptWordsList(workspace));

	assert.equal(readFileSync(harvestState(workspace), "utf8"), seededState, "the recorded harvest time is unchanged after the failure");
});

test("a capitalisation-only fix never joins the Kept words list, even when an agent wrote the word as typed", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	// github to GitHub and zorbixx to Zorbixx differ only in case: the Boss keeps those fixes,
	// so keeping the typed word would undo every later fix of the same word.
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "github", to: "GitHub" },
				{ from: "zorbixx", to: "Zorbixx" },
			],
		},
	]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the github and zorbixx and GitHub are ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	// The harvest records its time only after it has searched, so this settles the pass.
	await waitForHarvestTime(workspace, root);

	assert.equal(keptWordsText(workspace).includes("github"), false, "a capitalisation-only fix does not keep github");
	assert.equal(keptWordsText(workspace).includes("zorbixx"), false, "a capitalisation-only fix does not keep zorbixx");
});

test("a differently-cased word in an assistant message does not accept the word as typed", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [{ time: daysAgo(30), changes: [{ from: "zorbix", to: "orbit" }] }]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the ZORBIX is ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForHarvestTime(workspace, root);

	assert.equal(keptWordsText(workspace).includes("zorbix"), false, "ZORBIX written by an agent does not keep the typed zorbix");
});

test("a harvest over many candidates adds every word an agent wrote", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	const words = Array.from({ length: 200 }, (_unused, index) => `candidateword${index}`);
	writeCorrectionLog(workspace, [
		{ time: daysAgo(30), changes: words.map((word) => ({ from: word, to: "orbit" })) },
	]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: words.join(" and ") }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForHarvestTime(workspace, root);

	const keptLines = keptWordsText(workspace)
		.split("\n")
		.filter((line) => line.length > 0 && !line.startsWith("#"));

	assert.deepEqual(keptLines, words, "every candidate an agent wrote joins, in Correction log order");
});

test("a harvest that reaches its time limit part-way keeps the words it already accepted and records no time", async () => {
	const workspace = makeWorkspace();
	const { root } = makeSessionsRoot(workspace, "sessions");
	const seededState = `${JSON.stringify({ [root]: daysAgo(8) }, null, 2)}\n`;
	mkdirSync(dirname(harvestState(workspace)), { recursive: true });
	writeFileSync(harvestState(workspace), seededState);
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(1),
			changes: [
				{ from: "firstwordx", to: "orbit" },
				{ from: "secondwordx", to: "orbit" },
			],
		},
	]);
	writeSessionFile(root, "first.jsonl", [{ role: "assistant", text: "the firstwordx is ready" }]);

	// The second session file buries its only assistant writing of secondwordx after a long run
	// of lines naming it in user messages, so the pass reaches its limit while reading it.
	const folder = join(root, "seeded-project");

	const fillerLine = JSON.stringify({
		type: "message",
		id: "filler",
		parentId: null,
		timestamp: daysAgo(1),
		message: { role: "user", content: "please check secondwordx, assistant, in the long filler text that follows here" },
	});

	const filler = Array.from({ length: 400_000 }, () => fillerLine).join("\n");

	const buried = JSON.stringify({
		type: "message",
		id: "buried",
		parentId: null,
		timestamp: daysAgo(1),
		message: { role: "assistant", content: [{ type: "text", text: "the secondwordx is ready" }] },
	});

	writeFileSync(join(folder, "second.jsonl"), `${filler}\n${buried}\n`);

	// Ripgrep at pi's edge, answering at once with both files: the limit, not the search, ends
	// the pass. The budget is a hundred and fifty milliseconds where ten seconds is the
	// harvest's own limit, passed in so the test need not wait the ten out. The Dictionary,
	// loaded once per pi process, is warmed first so its load is not charged to the budget.
	await loadKnownWords([], keptWordsList(workspace));

	const pi = fakePi(async () => ({
		stdout: "./seeded-project/first.jsonl\n./seeded-project/second.jsonl\n",
		stderr: "",
		code: 0,
		killed: false,
	}));

	await runWeeklyHarvest(pi, root, keptWordsList(workspace), 150);

	assert.equal(keptWordsText(workspace).includes("firstwordx"), true, "the word accepted before the limit joins the Kept words list");
	assert.equal(keptWordsText(workspace).includes("secondwordx"), false, "the word past the limit does not join");
	assert.equal(readFileSync(harvestState(workspace), "utf8"), seededState, "the recorded harvest time is unchanged when the limit is reached");
});

test("an assistant message quoting the Boss's typo does not harvest it, and the same name written bare does", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "quotedwordx", to: "orbit" },
				{ from: "barewordx", to: "orbit" },
			],
		},
	]);
	writeSessionFile(root, "quoting.jsonl", [{ role: "assistant", text: 'the boss typed "quotedwordx" yesterday' }]);
	writeSessionFile(root, "bare.jsonl", [{ role: "assistant", text: "the barewordx is ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "barewordx");
	await waitForHarvestTime(workspace, root);

	assert.equal(keptWordsText(workspace).includes("quotedwordx"), false, "a typo an agent only quoted never joins");
	assert.equal(keptWordsText(workspace).split("\n").includes("barewordx"), true, "the word an agent wrote bare joins");
});

test("a word an assistant wrote only bare in a session file under a worktrees path never joins, and the same kind of name in a conversational session does", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "literalworktreeword", to: "orbit" },
				{ from: "flattenedworktreeword", to: "orbit" },
				{ from: "conversationalword", to: "orbit" },
			],
		},
	]);
	// A build Run session lives under a worktrees path: it quotes its Bead and Spec and holds
	// test fixtures, so an assistant writing a candidate bare there is repeating Run text, not
	// conversing. Pi names a worktree working directory's session folder by flattening its
	// path, so that folder holds -worktrees- where a literal worktrees folder holds a segment.
	writeSessionFileAt(root, join("worktrees", "archon", "task", "run.jsonl"), [{ role: "assistant", text: "the literalworktreeword is ready" }]);
	writeSessionFileAt(root, join("--seeded-project-worktrees-archon-task--", "run.jsonl"), [{ role: "assistant", text: "the flattenedworktreeword is ready" }]);
	writeSessionFile(root, "bare.jsonl", [{ role: "assistant", text: "the conversationalword is ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "conversationalword");
	await waitForHarvestTime(workspace, root);

	assert.equal(keptWordsText(workspace).includes("literalworktreeword"), false, "a name written bare only under a literal worktrees path never joins");
	assert.equal(keptWordsText(workspace).includes("flattenedworktreeword"), false, "a name written bare only in a build Run session folder never joins");
	assert.equal(keptWordsText(workspace).split("\n").includes("conversationalword"), true, "the same kind of name written bare in a conversational session joins");
});

test("a word an assistant wrote only inside curly quotes, inline code or a code fence never joins", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "curlywordx", to: "orbit" },
				{ from: "inlinewordx", to: "orbit" },
				{ from: "fencewordx", to: "orbit" },
				{ from: "settlewordx", to: "orbit" },
			],
		},
	]);
	const text = "the \u201ccurlywordx\u201d and `inlinewordx` are ready\n```\nfencewordx\n```\nthe settlewordx is ready";
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "settlewordx");
	await waitForHarvestTime(workspace, root);

	for (const word of ["curlywordx", "inlinewordx", "fencewordx"]) {
		assert.equal(keptWordsText(workspace).includes(word), false, `${word} written only in a quoted span never joins`);
	}
});

test("a word an assistant wrote only in a tool call argument never joins", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "toolargwordx", to: "orbit" },
				{ from: "textwordx", to: "orbit" },
			],
		},
	]);
	writeSessionFile(root, "args.jsonl", [{ role: "assistant", text: "grep toolargwordx sessions", toolCall: true }]);
	writeSessionFile(root, "text.jsonl", [{ role: "assistant", text: "the textwordx is ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "textwordx");
	await waitForHarvestTime(workspace, root);

	assert.equal(keptWordsText(workspace).includes("toolargwordx"), false, "a word only in a tool call argument never joins");
});

test("a candidate holding an apostrophe never joins, so grammar fixes stay fixable", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "it's", to: "its" },
				{ from: "cook's", to: "Cock's" },
				{ from: "plainwordx", to: "orbit" },
			],
		},
	]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the it's and cook's and plainwordx are ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "plainwordx");
	await waitForHarvestTime(workspace, root);

	const keptLines = keptWordsText(workspace).split("\n");
	assert.equal(keptLines.includes("it's"), false, "it's stays fixable");
	assert.equal(keptLines.includes("cook's"), false, "cook's stays hand-added only");
});

test("a candidate shorter than four letters never joins", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [
		{
			time: daysAgo(30),
			changes: [
				{ from: "teh", to: "the" },
				{ from: "zqx", to: "orbit" },
				{ from: "longwordx", to: "orbit" },
			],
		},
	]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the teh and zqx and longwordx are ready" }]);

	await runInteractiveSession(workspace, "fix teh parser", {
		sessionDir,
		env: { PROMPTERIZE_TEST_FIX_SUBSTITUTIONS: noSubstitutions },
	});
	await waitForKeptWord(workspace, "longwordx");
	await waitForHarvestTime(workspace, root);

	const keptLines = keptWordsText(workspace).split("\n");
	assert.equal(keptLines.includes("teh"), false, "teh never joins");
	assert.equal(keptLines.includes("zqx"), false, "a three-letter candidate never joins");
});

test("the harvest never delays a prompt, even when searching the sessions root is slow", async () => {
	const workspace = makeWorkspace();
	const { root, sessionDir } = makeSessionsRoot(workspace, "sessions");
	writeCorrectionLog(workspace, [{ time: daysAgo(30), changes: [{ from: "zorbix", to: "orbit" }] }]);
	writeSessionFile(root, "assistant.jsonl", [{ role: "assistant", text: "the zorbix is ready" }]);
	// Ripgrep at the PATH's edge, standing in for a slow search: it answers nothing, slowly.
	writeFileSync(join(workspace.bin, "rg"), "#!/bin/sh\nsleep 2\nexit 1\n");
	chmodSync(join(workspace.bin, "rg"), 0o755);

	const started = Date.now();
	await runInteractiveSession(workspace, "*fix the parser", { sessionDir });
	const waited = Date.now() - started;

	assert.ok(waited < 1500, `the session and its prompt finished while the search was still running: ${waited}ms`);
	const main = reached(workspace, "prompterize-test");
	assert.equal(main.at(-1)?.messages.at(-1), "fix the parser", "the prompt reached the main model without waiting for the harvest");
});
