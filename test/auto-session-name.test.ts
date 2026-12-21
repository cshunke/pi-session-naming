import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import extension, {
	buildProjectContext,
	buildRenameExcerpt,
	composeGeneratedName,
	firstUserText,
	MODEL_ENV,
	pickNamingModel,
	sanitizeName,
	smallModelRank,
} from "../extensions/auto-session-name.ts";

type ModelSpec = {
	provider: string;
	id: string;
	name?: string;
	cost?: { input: number; output: number };
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: { off?: string | null; minimal?: string | null; low?: string | null };
};

type Reply = { text: string } | { error: string };

type HarnessOptions = {
	cwd?: string;
	mode?: string;
	active?: ModelSpec | null;
	available?: ModelSpec[];
	entries?: any[];
	branch?: any[];
	name?: string | null;
	reply?: Reply;
	replies?: Reply[];
	delayMs?: number;
	hasAuth?: boolean;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function model(provider: string, id: string, cost?: { input: number; output: number }): ModelSpec {
	return { provider, id, name: id, ...(cost ? { cost } : {}) };
}

function userMsg(text: string) {
	return {
		type: "message",
		id: `user-${Math.random().toString(36).slice(2)}`,
		message: { role: "user", content: [{ type: "text", text }] },
	};
}

function assistantMsg(text: string) {
	return {
		type: "message",
		id: `assistant-${Math.random().toString(36).slice(2)}`,
		message: { role: "assistant", content: [{ type: "text", text }] },
	};
}

function named(project: string, title: string): Reply {
	return { text: JSON.stringify({ project, title }) };
}

function createHarness(options: HarnessOptions = {}) {
	const available = options.available ?? [];
	const state = {
		name: options.name ?? null,
		entries: [...(options.entries ?? [])],
		branch: [...(options.branch ?? options.entries ?? [])],
		requests: [] as any[],
		notifications: [] as string[],
		handlers: {} as Record<string, Array<(event: any, ctx: any) => any>>,
		commands: {} as Record<string, { description?: string; handler: (args: string, ctx: any) => any }>,
		usage: [] as any[],
		calls: 0,
	};

	const ctx: any = {
		cwd: options.cwd ?? "",
		mode: options.mode ?? "interactive",
		hasUI: true,
		ui: {
			notify: (text: string, level: string) => state.notifications.push(`${level}:${text}`),
		},
		sessionManager: {
			getEntries: () => state.entries,
			getBranch: () => state.branch,
		},
		model: options.active ?? null,
		modelRegistry: {
			getAvailable: () => available,
			find: (provider: string, id: string) => available.find((item) => item.provider === provider && item.id === id) ?? null,
			hasConfiguredAuth: () => options.hasAuth ?? true,
			streamSimple: (requestModel: ModelSpec, context: any, requestOptions: any) => {
				state.calls += 1;
				const reply = options.replies?.[state.calls - 1] ?? options.reply ?? { text: "Fallback" };
				state.requests.push({ model: requestModel, context, options: requestOptions });
				return {
					result: async () => {
						if (options.delayMs) await sleep(options.delayMs);
						if ("error" in reply) {
							return {
								role: "assistant",
								content: [],
								stopReason: "error",
								errorMessage: reply.error,
								provider: requestModel.provider,
								model: requestModel.id,
								usage: {},
							};
						}
						return {
							role: "assistant",
							content: [{ type: "text", text: reply.text }],
							stopReason: "stop",
							provider: requestModel.provider,
							model: requestModel.id,
							usage: {},
						};
					},
				};
			},
		},
	};

	const pi: any = {
		on: (event: string, handler: (event: any, ctx: any) => any) => {
			(state.handlers[event] ??= []).push(handler);
		},
		getSessionName: () => state.name,
		setSessionName: (name: string) => {
			state.name = name;
		},
		appendEntry: (customType: string, data: unknown) => {
			state.entries.push({ type: "custom", id: `custom-${state.entries.length}`, customType, data });
		},
		appendUsage: (entry: unknown) => {
			state.usage.push(entry);
		},
		registerCommand: (name: string, definition: any) => {
			state.commands[name] = definition;
		},
	};

	const emit = async (event: string, payload: any) => {
		for (const handler of state.handlers[event] ?? []) await handler(payload, ctx);
	};
	const start = async () => {
		await emit("session_start", { reason: "new" });
	};
	const prompt = async (text: string) => {
		await emit("before_agent_start", { messageType: "user", prompt: text });
		await sleep(30);
	};
	const invoke = async (name: string, args = "") => {
		await state.commands[name].handler(args, ctx);
	};

	return { pi, ctx, state, emit, start, prompt, invoke };
}

test("firstUserText skips non-user and empty messages", () => {
	const entries: any[] = [
		{ type: "custom", id: "c1", customType: "other", data: {} },
		assistantMsg("hello"),
		{ type: "message", id: "u0", message: { role: "user", content: [] } },
		userMsg("first real prompt"),
		userMsg("second prompt"),
	];
	expect(firstUserText(entries)).toBe("first real prompt");
	expect(firstUserText([])).toBeNull();
});

test("buildRenameExcerpt keeps only recent text and caps at 1000 chars", () => {
	const entries = [userMsg("first prompt"), assistantMsg("x".repeat(1500) + " tail-end")];
	const excerpt = buildRenameExcerpt(entries);
	expect(excerpt).not.toBeNull();
	expect(excerpt!.length).toBe(1000);
	expect(excerpt!.endsWith("tail-end")).toBe(true);
	expect(excerpt).not.toContain("User: first prompt");
	expect(buildRenameExcerpt([{ type: "custom", id: "c1", customType: "other", data: {} }] as any)).toBeNull();
});

test("buildProjectContext finds the repo root and README/AGENTS headings", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-session-naming-"));
	try {
		mkdirSync(join(root, ".git"));
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "README.md"), "# Demo App\n\nBody\n");
		writeFileSync(join(root, "AGENTS.md"), "# Agent Rules\n");
		const context = buildProjectContext(join(root, "sub"), "  fix the login button  ");
		expect(context).toContain("first_prompt: fix the login button");
		expect(context).toContain(`directory: ${basename(root)}`);
		expect(context).toContain("readme_title: Demo App");
		expect(context).toContain("agents_title: Agent Rules");
		expect(context).toContain("<session_context>");
		expect(buildProjectContext(join(root, "sub"), null, 1)).toContain("attachments: 1 image");
		expect(buildProjectContext(join(root, "sub"), null, 2)).toContain("attachments: 2 images");
		expect(buildProjectContext("", null)).toBe("");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("sanitizeName removes control and invisible chars, collapses spaces, caps at 200", () => {
	expect(sanitizeName("  a\u0007b\u200bc\n d  ")).toBe("a b c d");
	expect([...sanitizeName("x".repeat(250))].length).toBe(200);
});

test("composeGeneratedName joins project and title with a code-added hyphen", () => {
	expect(composeGeneratedName('{"project":"acme","title":"Login button bug"}')).toBe("acme-Login button bug");
	expect(composeGeneratedName('```json\n{"project":"acme","title":"Login button bug"}\n```')).toBe("acme-Login button bug");
	expect(composeGeneratedName('{"project":"acme","title":"acme - Login button bug"}')).toBe("acme-Login button bug");
	expect(composeGeneratedName('{"project":"none","title":"修复登录问题"}')).toBe("修复登录问题");
	expect(composeGeneratedName('{"project":"","title":"修复登录问题"}')).toBe("修复登录问题");
	expect(composeGeneratedName('{"project":"acme","title":""}')).toBe("acme");
	expect(composeGeneratedName("plain title")).toBe("plain title");
	expect(composeGeneratedName("")).toBeNull();
	expect(composeGeneratedName("I'm sorry, I can't help with that")).toBeNull();
});

test("smallModelRank and pickNamingModel prefer concrete small siblings", () => {
	expect(smallModelRank({ id: "x-haiku", name: "Haiku" })).toBe(0);
	expect(smallModelRank({ id: "x-flash-lite", name: "" })).toBe(1);
	expect(smallModelRank({ id: "x-flash", name: "" })).toBe(2);
	expect(smallModelRank({ id: "x-nano", name: "" })).toBe(3);
	expect(smallModelRank({ id: "x-mini", name: "" })).toBe(4);
	expect(smallModelRank({ id: "x-luna", name: "" })).toBe(5);
	expect(smallModelRank({ id: "x-small", name: "" })).toBe(6);
	expect(smallModelRank({ id: "x-large", name: "" })).toBe(-1);

	const router = { provider: "example", id: "auto/flash-lite", name: "Auto Flash Lite", cost: { input: 0.1, output: 0.4 } };
	const concrete = { provider: "example", id: "example/flash-lite-v2", name: "Flash Lite v2" };
	const large = { provider: "example", id: "example/max", name: "Max" };
	expect(pickNamingModel([router, concrete, large], router)?.id).toBe("example/flash-lite-v2");
	expect(pickNamingModel([router, large], router)?.id).toBe("auto/flash-lite");
	expect(pickNamingModel([concrete], null)?.id).toBe("example/flash-lite-v2");
	expect(pickNamingModel([large, concrete], large)?.id).toBe("example/flash-lite-v2");
	expect(pickNamingModel([], null)).toBeNull();
});

test("auto naming picks a small sibling model and sets a project-prefixed title", async () => {
	const large = model("example", "example-large", { input: 1, output: 3 });
	const small = model("example", "example-small", { input: 0.1, output: 0.2 });
	const h = createHarness({ active: large, available: [large, small], reply: named("acme", "Login button bug") });
	extension(h.pi);
	await h.start();
	await h.prompt("fix login");
	expect(h.state.calls).toBe(1);
	expect(h.state.requests[0].model.id).toBe("example-small");
	expect(h.state.requests[0].options.maxTokens).toBe(4096);
	expect(h.state.requests[0].options.maxRetries).toBe(0);
	expect(h.state.requests[0].options.cacheRetention).toBe("none");
	expect(h.state.requests[0].options.disableContinuation).toBe(true);
	expect(h.state.name).toBe("acme-Login button bug");
	expect(h.state.usage[0].kind).toBe("session_title");
});

test("auto naming prefers a concrete sibling over an auto/ router and omits unsupported reasoning", async () => {
	const router: ModelSpec = {
		provider: "example",
		id: "auto/flash-model",
		name: "Flash Model",
		cost: { input: 0.1, output: 0.4 },
		api: "openai-completions",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low" },
	};
	const concrete: ModelSpec = {
		provider: "example",
		id: "example/flash-model-v2",
		name: "flash-model-v2",
		api: "openai-completions",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low" },
	};
	const h = createHarness({ active: router, available: [router, concrete], reply: named("acme", "Deployment check") });
	extension(h.pi);
	await h.start();
	await h.prompt("check deployment");
	expect(h.state.requests[0].model.id).toBe("example/flash-model-v2");
	expect(h.state.requests[0].options.reasoning).toBeUndefined();
	expect(h.state.requests[0].options.samplingParams).toBeUndefined();
	expect(h.state.name).toBe("acme-Deployment check");
});

test("auto naming keeps an auto-router active model when no concrete sibling exists", async () => {
	const router: ModelSpec = {
		provider: "example",
		id: "auto/flash-model",
		name: "Flash Model",
		cost: { input: 0.1, output: 0.4 },
		api: "openai-completions",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low" },
	};
	const large = model("example", "example-max");
	const h = createHarness({ active: router, available: [router, large], reply: named("", "Quick fix") });
	extension(h.pi);
	await h.start();
	await h.prompt("fix it");
	expect(h.state.requests[0].model.id).toBe("auto/flash-model");
	expect(h.state.requests[0].options.reasoning).toBeUndefined();
	expect(h.state.name).toBe("Quick fix");
});

test("/rename <name> sets the name without calling a model", async () => {
	const large = model("example", "example-large");
	const h = createHarness({ active: large, available: [large] });
	extension(h.pi);
	await h.start();
	await h.invoke("rename", "  Release   prep  ");
	expect(h.state.name).toBe("Release prep");
	expect(h.state.calls).toBe(0);
	expect(h.state.notifications).toContain("info:Session renamed to: Release prep");
});

test("/rename without context warns instead of calling a model", async () => {
	const large = model("example", "example-large");
	const h = createHarness({ active: large, available: [large] });
	extension(h.pi);
	await h.start();
	await h.invoke("rename", "");
	expect(h.state.calls).toBe(0);
	expect(h.state.notifications.some((item) => item.startsWith("warning:") && item.includes("no conversation context"))).toBe(true);
});

test("/rename without arguments sends the recent excerpt and first prompt context", async () => {
	const entries = [userMsg("first prompt about acme"), assistantMsg("x".repeat(1500) + " tail-end")];
	const large = model("example", "example-large");
	const h = createHarness({
		entries,
		active: large,
		available: [large],
		reply: named("acme", "Login troubleshooting"),
	});
	extension(h.pi);
	await h.start();
	await h.invoke("rename", "");
	await sleep(30);
	expect(h.state.calls).toBe(1);
	expect(h.state.name).toBe("acme-Login troubleshooting");
	const text = h.state.requests[0].context.messages[0].content[0].text as string;
	expect(text.length).toBe(1000);
	expect(text.endsWith("tail-end")).toBe(true);
	expect(h.state.requests[0].context.systemPrompt).toContain("first_prompt: first prompt about acme");
	expect(h.state.notifications).toContain("info:Generating a session name…");
	expect(h.state.notifications).toContain("info:Session renamed to: acme-Login troubleshooting");
});

test("/rename without arguments returns before the model responds", async () => {
	const entries = [userMsg("topic one")];
	const large = model("example", "example-large");
	const h = createHarness({
		entries,
		active: large,
		available: [large],
		reply: named("acme", "Generated title"),
		delayMs: 40,
	});
	extension(h.pi);
	await h.start();
	const started = Date.now();
	await h.invoke("rename", "");
	expect(Date.now() - started).toBeLessThan(30);
	expect(h.state.name).toBeNull();
	await sleep(60);
	expect(h.state.name).toBe("acme-Generated title");
});

test("/rename while auto naming is in flight keeps the manual name and hides the AI title", async () => {
	const large = model("example", "example-large");
	const h = createHarness({
		active: large,
		available: [large],
		reply: named("acme", "Auto topic"),
		delayMs: 25,
	});
	extension(h.pi);
	await h.start();
	await h.emit("before_agent_start", { messageType: "user", prompt: "do work" });
	await h.invoke("rename", "Manual title");
	await sleep(60);
	expect(h.state.name).toBe("Manual title");
	const marker = [...h.state.entries].reverse().find((entry) => entry.type === "custom" && entry.customType === "auto-session-name");
	expect(marker?.data).toEqual({ title: "acme-Auto topic", nameEntryId: null });
});

test("PI_SESSION_NAME_MODEL pins the naming model", async () => {
	const large = model("example", "example-large");
	const pinned = model("example", "pinned-model");
	const previous = process.env[MODEL_ENV];
	process.env[MODEL_ENV] = "example/pinned-model";
	try {
		const h = createHarness({
			active: large,
			available: [large, pinned],
			reply: named("acme", "Pinned title"),
		});
		extension(h.pi);
		await h.start();
		await h.prompt("hello");
		expect(h.state.requests[0].model.id).toBe("pinned-model");
		expect(h.state.name).toBe("acme-Pinned title");
	} finally {
		if (previous === undefined) delete process.env[MODEL_ENV];
		else process.env[MODEL_ENV] = previous;
	}
});

test("an existing session name is never overwritten by automatic naming", async () => {
	const large = model("example", "example-large");
	const h = createHarness({
		name: "Existing title",
		active: large,
		available: [large],
		reply: named("acme", "Auto"),
	});
	extension(h.pi);
	await h.start();
	await h.prompt("hello");
	expect(h.state.name).toBe("Existing title");
	expect(h.state.calls).toBe(0);
});

test("resume keeps a user-renamed session and does not regenerate an AI title", async () => {
	const large = model("example", "example-large");
	const entries = [
		{ type: "custom", id: "c1", customType: "auto-session-name", data: { title: "acme-AI title", nameEntryId: "info-1" } },
		{ type: "session_info", id: "info-1", name: "acme-AI title" },
		{ type: "session_info", id: "info-2", name: "My manual title" },
	];
	const h = createHarness({
		entries,
		branch: [userMsg("hello")],
		name: "My manual title",
		active: large,
		available: [large],
		reply: named("acme", "New AI"),
	});
	extension(h.pi);
	await h.start();
	await h.prompt("hello again");
	expect(h.state.name).toBe("My manual title");
	expect(h.state.calls).toBe(0);
});

test("auto naming does nothing without an available model", async () => {
	const h = createHarness({ active: null, available: [] });
	extension(h.pi);
	await h.start();
	await h.prompt("hello");
	expect(h.state.calls).toBe(0);
	expect(h.state.name).toBeNull();
});

test("subagent child processes do not register anything", () => {
	const previous = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		const h = createHarness();
		extension(h.pi);
		expect(Object.keys(h.state.handlers)).toEqual([]);
		expect(Object.keys(h.state.commands)).toEqual([]);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	}
});

test("requestTitle sends only type-valid reasoning levels", async () => {
	const plain = model("example", "example-large");
	const h1 = createHarness({ active: plain, available: [plain], reply: named("acme", "Title one") });
	extension(h1.pi);
	await h1.start();
	await h1.prompt("hello");
	expect(h1.state.requests[0].options.reasoning).toBeUndefined();

	const offHidden: ModelSpec = {
		...model("example", "example-large-two"),
		api: "openai-completions",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: "minimal" },
	};
	const h2 = createHarness({ active: offHidden, available: [offHidden], reply: named("acme", "Title two") });
	extension(h2.pi);
	await h2.start();
	await h2.prompt("hello");
	expect(h2.state.requests[0].options.reasoning).toBe("minimal");
});

test("auto naming is skipped in print and json modes", async () => {
	for (const mode of ["print", "json"]) {
		const large = model("example", "example-large");
		const h = createHarness({ mode, active: large, available: [large], reply: named("acme", "Should not appear") });
		extension(h.pi);
		await h.start();
		await h.prompt("hello");
		expect(h.state.calls).toBe(0);
		expect(h.state.name).toBeNull();
	}
});

test("auto naming retries on later prompts up to three attempts", async () => {
	const large = model("example", "example-large");
	const h = createHarness({
		active: large,
		available: [large],
		replies: [{ error: "temporary failure" }, { error: "temporary failure" }, { error: "temporary failure" }, named("acme", "Never used")],
	});
	extension(h.pi);
	await h.start();
	for (let i = 0; i < 4; i += 1) await h.prompt(`prompt ${i}`);
	expect(h.state.calls).toBe(3);
	expect(h.state.name).toBeNull();
});

test("auto naming stops immediately without credentials", async () => {
	const large = model("example", "example-large");
	const h = createHarness({ active: large, available: [large], hasAuth: false, reply: named("acme", "Never used") });
	extension(h.pi);
	await h.start();
	await h.prompt("first");
	await h.prompt("second");
	expect(h.state.calls).toBe(0);
	expect(h.state.name).toBeNull();
});

test("/rename reports generation failures without changing the name", async () => {
	const entries = [userMsg("hello")];
	const large = model("example", "example-large");
	const h = createHarness({ entries, active: large, available: [large], reply: { error: "temporary failure" } });
	extension(h.pi);
	await h.start();
	await h.invoke("rename", "");
	await sleep(20);
	expect(h.state.name).toBeNull();
	expect(h.state.notifications).toContain("warning:Could not generate a name: temporary failure");
});

test("session_info_changed ignores our own name, then restores the AI title when cleared", async () => {
	const large = model("example", "example-large");
	const h = createHarness({ active: large, available: [large], reply: named("acme", "Auto title") });
	extension(h.pi);
	await h.start();
	await h.prompt("hello");
	expect(h.state.name).toBe("acme-Auto title");
	const markerCount = h.state.entries.length;

	await h.emit("session_info_changed", { name: "acme-Auto title" });
	expect(h.state.name).toBe("acme-Auto title");
	expect(h.state.entries.length).toBe(markerCount);

	h.state.name = null;
	await h.emit("session_info_changed", { name: "" });
	expect(h.state.name).toBe("acme-Auto title");
	expect(h.state.entries.length).toBe(markerCount + 1);
	expect(h.state.entries[h.state.entries.length - 1].customType).toBe("auto-session-name");
});

test("an external session rename cancels a pending generated /rename", async () => {
	const entries = [userMsg("hello")];
	const large = model("example", "example-large");
	const h = createHarness({
		entries,
		active: large,
		available: [large],
		reply: named("acme", "Generated title"),
		delayMs: 30,
	});
	extension(h.pi);
	await h.start();
	await h.invoke("rename", "");
	h.state.name = "External manual";
	await h.emit("session_info_changed", { name: "External manual" });
	await sleep(50);
	expect(h.state.name).toBe("External manual");
	expect(h.state.calls).toBe(1);
	expect(h.state.notifications).not.toContain("info:Session renamed to: acme-Generated title");
});

test("session shutdown aborts an in-flight auto title", async () => {
	const large = model("example", "example-large");
	const h = createHarness({ active: large, available: [large], reply: named("acme", "Late title"), delayMs: 25 });
	extension(h.pi);
	await h.start();
	await h.emit("before_agent_start", { messageType: "user", prompt: "hello" });
	await h.emit("session_shutdown", {});
	await sleep(45);
	expect(h.state.name).toBeNull();
	expect(h.state.entries.length).toBe(0);
});

test("resume recognizes an AI-owned name and does not regenerate", async () => {
	const large = model("example", "example-large");
	const entries = [
		{ type: "custom", id: "c1", customType: "auto-session-name", data: { title: "acme-AI title", nameEntryId: "info-1" } },
		{ type: "session_info", id: "info-1", name: "acme-AI title" },
	];
	const h = createHarness({
		entries,
		branch: [userMsg("hello")],
		name: "acme-AI title",
		active: large,
		available: [large],
		reply: named("acme", "New AI"),
	});
	extension(h.pi);
	await h.start();
	await h.prompt("hello again");
	expect(h.state.name).toBe("acme-AI title");
	expect(h.state.calls).toBe(0);
});

test("generated names reject long assistant-style replies", () => {
	const longReply = "这是一段模型误输出的完整助手回复它包含多个分句并且长度远远超过正常标题不应该被当成会话名称保存下来".repeat(2);
	expect(composeGeneratedName(longReply)).toBeNull();
	expect(composeGeneratedName(JSON.stringify({ project: "", title: longReply }))).toBeNull();
	expect(composeGeneratedName(JSON.stringify({ project: "acme", title: "短标题" }))).toBe("acme-短标题");
});

test("auto naming retries after an overlong assistant-style reply instead of saving it", async () => {
	const large = model("example", "example-large");
	const longReply = "这是一段模型误输出的完整助手回复它包含多个分句并且长度远远超过正常标题不应该被当成会话名称保存下来".repeat(2);
	const h = createHarness({
		active: large,
		available: [large],
		replies: [{ text: longReply }, named("acme", "街景照片定位")],
	});
	extension(h.pi);
	await h.start();
	await h.prompt("first prompt");
	expect(h.state.name).toBeNull();
	expect(h.state.entries.length).toBe(0);
	await h.prompt("second prompt");
	expect(h.state.name).toBe("acme-街景照片定位");
	expect(h.state.calls).toBe(2);
});

test("image prompts pass an attachment hint without sending image bytes", async () => {
	const large = model("example", "example-large");
	const h = createHarness({ active: large, available: [large], reply: named("", "报错截图排查") });
	extension(h.pi);
	await h.start();
	await h.emit("before_agent_start", {
		messageType: "user",
		prompt: "这个报错怎么修",
		images: [{ type: "image", mimeType: "image/png", data: "ignored" }],
	});
	await sleep(30);
	expect(h.state.calls).toBe(1);
	expect(h.state.requests[0].context.systemPrompt).toContain("attachments: 1 image");
	expect(h.state.requests[0].context.systemPrompt).toContain("do not answer or reply");
	expect(h.state.name).toBe("报错截图排查");
});

test("an image-only first prompt waits for text instead of burning an attempt", async () => {
	const large = model("example", "example-large");
	const imageEntry = {
		type: "message",
		id: "u1",
		message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "ignored" }] },
	};
	const h = createHarness({
		branch: [imageEntry],
		active: large,
		available: [large],
		reply: named("", "图片报错排查"),
	});
	extension(h.pi);
	await h.start();
	await h.emit("before_agent_start", {
		messageType: "user",
		prompt: "",
		images: [{ type: "image", mimeType: "image/png", data: "ignored" }],
	});
	await sleep(20);
	expect(h.state.calls).toBe(0);
	expect(h.state.name).toBeNull();

	await h.emit("before_agent_start", { messageType: "user", prompt: "看看这个报错" });
	await sleep(30);
	expect(h.state.calls).toBe(1);
	expect(h.state.requests[0].context.systemPrompt).toContain("attachments: 1 image");
	expect(h.state.name).toBe("图片报错排查");
});

test("/rename can generate a name from an image-only conversation", async () => {
	const branch = [
		{ type: "message", id: "u1", message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "ignored" }] } },
	];
	const large = model("example", "example-large");
	const h = createHarness({
		branch,
		active: large,
		available: [large],
		reply: named("", "图片内容核对"),
	});
	extension(h.pi);
	await h.start();
	await h.invoke("rename", "");
	await sleep(30);
	expect(h.state.calls).toBe(1);
	const text = h.state.requests[0].context.messages[0].content[0].text as string;
	expect(text).toBe("User: [image attached]");
	expect(h.state.requests[0].context.systemPrompt).toContain("attachments: 1 image");
	expect(h.state.name).toBe("图片内容核对");
});
