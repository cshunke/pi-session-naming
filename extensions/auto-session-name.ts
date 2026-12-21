/**
 * Auto session name.
 *
 * Two title layers:
 * - AI title: generated in the background from the user's first prompt with a
 *   small/fast model picked at runtime from the user's configured models.
 * - User title: set by /name, --name, picker renames, /rename <name>, or a
 *   generated /rename. A user title always shadows the AI title and is never
 *   overwritten by automatic naming.
 *
 * The visible session name shows the user title when present, otherwise the
 * AI title. Manual naming while a title is generating never gets overwritten:
 * the generated title finishes into the hidden AI layer. Clearing the visible
 * name falls back to the stored AI title.
 *
 * /rename without an argument generates a user title from the conversation
 * (text-only, last 1000 characters) in the conversation's own language.
 *
 * Runtime model pick: prefer a small model of the active model's provider
 * (haiku, flash-lite, flash, nano, mini, luna, small); otherwise the active
 * model. PI_SESSION_NAME_MODEL=provider/model (or an exact model id) pins a
 * model.
 *
 * Auto titles are silent; failures leave the session unnamed and retry on
 * later prompts up to three attempts. Print/json modes and subagent child
 * sessions are skipped.
 */

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export const MARKER = "auto-session-name";
export const MODEL_ENV = "PI_SESSION_NAME_MODEL";

const MAX_NAME_CHARS = 200;
const MAX_TITLE_CHARS = 60;
const MAX_PROMPT_CHARS = 2000;
const MAX_RENAME_CONTEXT_CHARS = 1000;
const MAX_AUTO_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_TITLE_TOKENS = 4096;
const MAX_HEADING_READ_BYTES = 4096;
const MAX_HEADING_CHARS = 120;
const MAX_FIRST_PROMPT_CHARS = 320;
const MAX_PATH_CHARS = 240;

const JSON_REPLY_RULE = 'Reply with JSON only, no code fences: {"project": "", "title": ""}';

interface SystemPromptParts {
	intro: string;
	titleRule: string;
	projectRule: string;
	lengthRule: string;
}

/** Build the shared system-prompt scaffold so both naming modes use identical rules. */
function buildSystemPrompt(parts: SystemPromptParts): string {
	return [
		`${parts.intro} ${JSON_REPLY_RULE}`,
		"Rules:",
		"- This is only a naming task: do not answer or reply to the conversation, even when the message contains a question, a file path, or attached images.",
		`- "title": ${parts.titleRule}`,
		`- "project": ${parts.projectRule}`,
		'- Do not repeat the project name inside "title". The final name is "<project>-<title>" when "project" is set, otherwise "<title>".',
		`- ${parts.lengthRule}`,
	].join("\n");
}

const AUTO_SYSTEM_PROMPT = buildSystemPrompt({
	intro: "You name coding sessions from the user's first message and the session context.",
	titleRule: `the goal as a short, specific noun phrase in the same language as the user's message, whatever language it is. Never translate it. Name the concrete subject, bug, or action (for example "登录按钮问题", "Login button bug", or "XSS 修复"); never a vague label like "漏洞修复", "问题修复", "bug fix", or "代码修改". Be specific when several items matter (for example "XSS 与文件服务漏洞修复").`,
	projectRule: `the customer, project, or product name when clearly identified in the user message or session context (prefer the user's own name); never an internal repository, file, module, or component name; ignore generic directories like Downloads, Desktop, home, tmp; "" if unclear.`,
	lengthRule: `Keep "title" short but specific: 2-8 words, or up to about 20 characters for languages without spaces. No quotes, trailing punctuation, or emoji.`,
});

const RENAME_SYSTEM_PROMPT = buildSystemPrompt({
	intro: "Generate a short session name from the conversation and the session context.",
	titleRule: `the main topic as a short, specific phrase in the same language as the conversation, whatever language it is. Never translate it. Name the concrete subject, bug, or action (for example "修复登录问题", "Fix login bug", or "XSS 防护修复"); never a vague label like "漏洞修复", "问题修复", "bug fix", or "代码修改". Be specific when several items matter (for example "XSS 与文件服务漏洞修复").`,
	projectRule: `the customer, project, or product name when the conversation or session context clearly identifies it (check first_prompt and project hints too); never an internal repository, file, module, or component name; ignore generic directories like Downloads, Desktop, home, tmp; "" if unclear.`,
	lengthRule: `Keep "title" short but specific: 2-6 words, or up to about 18 characters for languages without spaces. No quotes, trailing punctuation, or emoji.`,
});

export interface TitleModelLike {
	provider: string;
	id: string;
	name?: string;
	cost?: { input: number; output: number };
}

type TitleSource = "auto" | "rename";
type TitleResult = { title: string; message: AssistantMessage };

interface MarkerData {
	title?: unknown;
	nameEntryId?: unknown;
}

class TitleError extends Error {
	readonly retryable: boolean;

	constructor(message: string, retryable: boolean) {
		super(message);
		this.name = "TitleError";
		this.retryable = retryable;
	}
}

const INVISIBLE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const REFUSAL = /^(?:i'?m sorry\b|i can(?:'t| ?not)\b|sorry\b|as an ai\b|抱歉|对不起|我无法|我不能|无法为)/i;
const SMALL_MODEL_PATTERNS: readonly RegExp[] = [
	/\bhaiku\b/i,
	/\bflash[-_. ]?lite\b/i,
	/\bflash\b/i,
	/\bnano\b/i,
	/\bmini\b/i,
	/\bluna\b/i,
	/\bsmall\b/i,
];

function textOf(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const text = block as { type?: unknown; text?: unknown };
		if (text.type === "text" && typeof text.text === "string") parts.push(text.text);
	}
	return parts.join("\n").trim();
}

function imageCountOf(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let count = 0;
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") count += 1;
	}
	return count;
}

/** Number of image attachments in user messages across the branch. */
function countUserImages(entries: readonly SessionEntry[]): number {
	let count = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "user") {
			count += imageCountOf(entry.message.content);
		}
	}
	return count;
}

/** First text of a real user message in the branch (custom/system messages are skipped). */
export function firstUserText(entries: readonly SessionEntry[]): string | null {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = textOf(entry.message.content);
		if (text) return text;
	}
	return null;
}

/** Text-only conversation excerpt, bounded to the last MAX_RENAME_CONTEXT_CHARS characters. */
export function buildRenameExcerpt(entries: readonly SessionEntry[]): string | null {
	const lines: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = textOf(entry.message.content);
		if (text) lines.push(`${role === "user" ? "User" : "Assistant"}: ${text}`);
	}
	if (lines.length === 0) return null;
	const joined = lines.join("\n\n");
	if (joined.length <= MAX_RENAME_CONTEXT_CHARS) return joined;
	let start = joined.length - MAX_RENAME_CONTEXT_CHARS;
	const code = joined.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	return joined.slice(start);
}

function clipHead(text: string, max: number): string {
	const compact = text.replace(/\r\n/g, "\n").trim();
	if (compact.length <= max) return compact;
	let cut = compact.slice(0, max - 1);
	if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
	return `${cut}…`;
}

function readFileStart(file: string, maxBytes: number): string | null {
	let fd: number | null = null;
	try {
		if (!existsSync(file)) return null;
		fd = openSync(file, "r");
		const buffer = Buffer.alloc(maxBytes);
		const bytes = readSync(fd, buffer, 0, maxBytes, 0);
		return buffer.subarray(0, bytes).toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function firstHeading(file: string): string | null {
	const raw = readFileStart(file, MAX_HEADING_READ_BYTES);
	if (!raw) return null;
	const text = raw.replace(/^\uFEFF/, "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
	for (const line of text.split(/\r?\n/)) {
		const match = /^#\s+(.+?)\s*#*\s*$/.exec(line.trim());
		if (match) return clipHead(match[1], MAX_HEADING_CHARS);
	}
	return null;
}

function findProjectRoot(cwd: string): string {
	let current = resolve(cwd);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return resolve(cwd);
		current = parent;
	}
}

/** Lightweight project context for the naming prompt: directory, path, first prompt, attachments, README/AGENTS headings. */
export function buildProjectContext(cwd: string, firstPrompt?: string | null, imageCount = 0): string {
	if (!cwd && !firstPrompt && imageCount <= 0) return "";
	const lines = ["<session_context>"];
	if (firstPrompt) {
		const oneLine = firstPrompt.replace(/\s+/g, " ").trim();
		if (oneLine) lines.push(`first_prompt: ${clipHead(oneLine, MAX_FIRST_PROMPT_CHARS)}`);
	}
	if (imageCount > 0) {
		lines.push(`attachments: ${imageCount} image${imageCount === 1 ? "" : "s"}`);
	}
	if (!cwd) {
		lines.push("</session_context>");
		return lines.join("\n");
	}
	const absolute = resolve(cwd);
	const root = findProjectRoot(absolute);
	const name = basename(root);
	if (name) lines.push(`directory: ${name}`);
	lines.push(`path: ${clipHead(absolute, MAX_PATH_CHARS)}`);
	const readme =
		firstHeading(join(root, "README.md")) ?? (root !== absolute ? firstHeading(join(absolute, "README.md")) : null);
	const agents =
		firstHeading(join(root, "AGENTS.md")) ?? (root !== absolute ? firstHeading(join(absolute, "AGENTS.md")) : null);
	if (readme) lines.push(`readme_title: ${readme}`);
	if (agents) lines.push(`agents_title: ${agents}`);
	lines.push("</session_context>");
	return lines.join("\n");
}

/** Control and invisible characters become spaces (joiners are kept); names are capped at 200 characters. */
export function sanitizeName(raw: string): string {
	const cleaned = raw.replace(INVISIBLE_CHARS, " ").replace(/\s+/g, " ").trim();
	return [...cleaned].slice(0, MAX_NAME_CHARS).join("").trim();
}

export function cleanTitle(raw: string): string | null {
	const lines = raw
		.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	let title = lines[0] ?? "";
	// A lead-in like "Title:" or "Here is a title:" puts the real title on the next line.
	if (/[:：]$/.test(title) && lines[1]) title = lines[1];
	title = title.replace(/^#{1,6}\s*/, "").replace(/^[-*•]\s+/, "");
	title = title.replace(/^(?:(?:session|conversation)\s+)?(?:title|name)\s*[:：]\s*/i, "");
	title = title.replace(/^(?:会话)?(?:标题|名称)\s*[:：]\s*/, "");
	title = title.replace(/^[*"'`“‘「『《]+/, "").replace(/[*"'`”’」』》]+$/, "");
	title = title.replace(/[。．.!！?？,，、;；:：]+$/u, "");
	title = sanitizeName(title);
	if (!title || [...title].length > MAX_TITLE_CHARS || REFUSAL.test(title)) return null;
	return title;
}

function cleanProject(raw: string): string {
	let project = cleanTitle(raw) ?? "";
	if (/^(?:none|null|n\/a|na|empty|无|没有)$/i.test(project)) return "";
	project = project.replace(/^[-_—–\s]+|[-_—–\s]+$/g, "").trim();
	return project;
}

function extractJsonObject(text: string): string | null {
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const source = fenced ? fenced[1] : text;
	const start = source.indexOf("{");
	const end = source.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	return source.slice(start, end + 1);
}

/** Compose a session name from the model's JSON (project + title) or plain-text fallback. */
export function composeGeneratedName(raw: string): string | null {
	const text = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "").trim();
	const jsonText = extractJsonObject(text);
	let project = "";
	let title: string | null = null;
	let parsedJson = false;
	if (jsonText) {
		try {
			const data = JSON.parse(jsonText) as { project?: unknown; title?: unknown };
			if (data && typeof data === "object") {
				parsedJson = true;
				project = typeof data.project === "string" ? cleanProject(data.project) : "";
				title = typeof data.title === "string" ? cleanTitle(data.title) : null;
			}
		} catch {
			// fall back to plain text
		}
	}
	if (!parsedJson) title = cleanTitle(text);
	if (!title) return project || null;
	if (project) {
		if (title === project) return project;
		if (title.startsWith(project)) {
			const rest = title.slice(project.length).replace(/^[\s\-_—–、:：]+/, "").trim();
			if (rest) title = rest;
		}
		return `${project}-${title}`;
	}
	return title;
}

export function smallModelRank(model: Pick<TitleModelLike, "id" | "name">): number {
	const label = `${model.id} ${model.name ?? ""}`;
	const rank = SMALL_MODEL_PATTERNS.findIndex((pattern) => pattern.test(label));
	if (rank < 0) return -1;
	// Auto-router aliases ("auto/...") are not concrete models; prefer a real
	// sibling of the same family when one exists.
	if (/^(?:auto|router)(?:[/_.-]|$)/i.test(model.id)) return rank + SMALL_MODEL_PATTERNS.length;
	return rank;
}

function modelCost(model: TitleModelLike): number {
	if (!model.cost) return Number.POSITIVE_INFINITY;
	return model.cost.input + model.cost.output;
}

function pickSmallModel<T extends TitleModelLike>(models: readonly T[]): T | null {
	let best: T | null = null;
	let bestRank = Number.POSITIVE_INFINITY;
	let bestCost = Number.POSITIVE_INFINITY;
	for (const model of models) {
		const rank = smallModelRank(model);
		if (rank < 0) continue;
		const cost = modelCost(model);
		if (rank < bestRank || (rank === bestRank && cost < bestCost)) {
			best = model;
			bestRank = rank;
			bestCost = cost;
		}
	}
	return best;
}

/**
 * Choose the model used for titles from the user's configured models:
 * a small model of the active model's provider when it is smaller than the
 * active model, otherwise the active model. Without an active model, the
 * smallest available model wins, then any available model.
 */
export function pickNamingModel<T extends TitleModelLike>(models: readonly T[], active: T | null): T | null {
	if (active) {
		const sibling = pickSmallModel(models.filter((model) => model.provider === active.provider));
		if (sibling) {
			const activeRank = smallModelRank(active);
			if (activeRank < 0 || smallModelRank(sibling) < activeRank) return sibling;
		}
		return active;
	}
	return pickSmallModel(models) ?? models[0] ?? null;
}

function hasAuth(ctx: ExtensionContext, model: Model<any>): boolean {
	try {
		return ctx.modelRegistry.hasConfiguredAuth(model);
	} catch {
		return false;
	}
}

function findOverrideModel(ctx: ExtensionContext, value: string): Model<any> | null {
	const slash = value.indexOf("/");
	if (slash > 0) {
		try {
			const found = ctx.modelRegistry.find(value.slice(0, slash), value.slice(slash + 1));
			if (found && hasAuth(ctx, found)) return found;
		} catch {
			// fall through to the available model ids
		}
	}
	try {
		const found = ctx.modelRegistry
			.getAvailable()
			.find((model) => model.id === value || `${model.provider}/${model.id}` === value);
		if (found && hasAuth(ctx, found)) return found;
	} catch {
		// ignore
	}
	return null;
}

function resolveTitleModel(ctx: ExtensionContext): Model<any> | null {
	const available: Model<any>[] = [];
	try {
		for (const model of ctx.modelRegistry.getAvailable()) {
			if (hasAuth(ctx, model)) available.push(model);
		}
	} catch {
		// ignore
	}

	const override = process.env[MODEL_ENV]?.trim();
	if (override) {
		const pinned = findOverrideModel(ctx, override);
		if (pinned) return pinned;
	}

	const active = ctx.model ?? null;
	if (active && hasAuth(ctx, active)) return pickNamingModel(available, active);
	return pickNamingModel(available, null) ?? active;
}

/**
 * Pick a provider-neutral, type-valid reasoning level for title generation.
 * Off is expressed by omitting `reasoning`. When the model hides off but
 * supports minimal, request minimal explicitly; otherwise omit it so a short
 * title does not get clamped up to a more expensive thinking level.
 */
function titleReasoningOption(model: Model<any>): "minimal" | null {
	const map = model.thinkingLevelMap;
	if (map?.off !== null) return null;
	if (map?.minimal === null) return null;
	return "minimal";
}


function buildTitleSystemPrompt(ctx: ExtensionContext, source: TitleSource, eventImageCount = 0): string {
	const basePrompt = source === "auto" ? AUTO_SYSTEM_PROMPT : RENAME_SYSTEM_PROMPT;
	const branch = ctx.sessionManager.getBranch();
	const firstPrompt = source === "rename" ? firstUserText(branch) : null;
	const imageCount = Math.max(countUserImages(branch), eventImageCount);
	const context = buildProjectContext(ctx.cwd || "", firstPrompt, imageCount);
	return context ? `${basePrompt}\n\n${context}` : basePrompt;
}

async function requestTitle(
	ctx: ExtensionContext,
	model: Model<any>,
	systemPrompt: string,
	text: string,
	signal: AbortSignal,
): Promise<AssistantMessage> {
	const reasoningOption = titleReasoningOption(model);
	try {
		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text }],
						timestamp: Date.now(),
					},
				],
			},
			{
				// Thinking shares max_tokens with the title, so leave room for both.
				maxTokens: MAX_TITLE_TOKENS,
				...(reasoningOption ? { reasoning: reasoningOption } : {}),
				cacheRetention: "none",
				// Keep this request out of the main conversation's provider-side
				// continuation state.
				disableContinuation: true,
				sessionId: randomUUID(),
				signal,
				timeoutMs: REQUEST_TIMEOUT_MS,
				// Auto naming retries on later prompts; manual /rename can be repeated.
				maxRetries: 0,
			},
		);
		const message = await stream.result();
		if (signal.aborted) throw new Error("request timed out");
		if (message.stopReason === "error") throw new Error(message.errorMessage || "model request failed");
		return message;
	} catch (error) {
		if (signal.aborted) throw new Error("request timed out");
		throw error;
	}
}

async function generateTitle(
	ctx: ExtensionContext,
	source: TitleSource,
	input: string,
	signal: AbortSignal,
	eventImageCount = 0,
): Promise<TitleResult> {
	const model = resolveTitleModel(ctx);
	if (!model) throw new TitleError("no model available", false);
	if (!hasAuth(ctx, model)) throw new TitleError(`no credentials for ${model.provider}/${model.id}`, false);

	const systemPrompt = buildTitleSystemPrompt(ctx, source, eventImageCount);
	const text = source === "auto" ? clipHead(input, MAX_PROMPT_CHARS) : input;
	const message = await requestTitle(ctx, model, systemPrompt, text, signal);
	const title = composeGeneratedName(textOf(message.content));
	if (!title) {
		throw new Error(message.stopReason === "length" ? "title was cut off by the token limit" : "model returned no title");
	}
	return { title, message };
}

interface StoredTitleState {
	aiTitle: string | null;
	nameEntryId: string | null;
	latestInfoId: string | null;
	hasMarker: boolean;
}

/** Read the latest AI title marker and latest session_info id from the session log. */
function readStoredTitleState(entries: readonly SessionEntry[]): StoredTitleState {
	let aiTitle: string | null = null;
	let nameEntryId: string | null = null;
	let latestInfoId: string | null = null;
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === MARKER) {
			const data = entry.data as MarkerData | null;
			if (data && typeof data.title === "string" && cleanTitle(data.title)) {
				aiTitle = data.title;
				nameEntryId = typeof data.nameEntryId === "string" ? data.nameEntryId : null;
			}
		} else if (entry.type === "session_info") {
			latestInfoId = entry.id;
		}
	}
	return { aiTitle, nameEntryId, latestInfoId, hasMarker: aiTitle !== null };
}

export default function autoSessionNaming(pi: ExtensionAPI) {
	// Subagent runners host child sessions in a process that loads ambient
	// extensions; those children are not user sessions.
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	let sessionEpoch = 0;
	let commandEpoch = 0;
	let autoNamingStopped = false;
	let autoRunning = false;
	let attempts = 0;
	let autoController: AbortController | null = null;
	let commandController: AbortController | null = null;
	let expectedSelfName: string | null = null;
	let aiTitle: string | null = null;
	let userTitle: string | null = null;

	const abortAuto = () => {
		autoController?.abort();
		autoController = null;
		autoRunning = false;
	};

	const abortCommand = () => {
		commandController?.abort();
		commandController = null;
	};

	const latestSessionInfoId = (ctx: ExtensionContext): string | null => {
		const entries = ctx.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i -= 1) {
			const entry = entries[i];
			if (entry.type === "session_info") return entry.id;
		}
		return null;
	};

	/** Make an AI title the visible session name and record that it owns that name. */
	const applyAiTitle = (ctx: ExtensionContext, title: string) => {
		expectedSelfName = title;
		pi.setSessionName(title);
		aiTitle = title;
		userTitle = null;
		autoNamingStopped = true;
		pi.appendEntry(MARKER, { title, nameEntryId: latestSessionInfoId(ctx) });
	};

	/** Record a newly generated AI title without touching a user-set visible name. */
	const recordHiddenAiTitle = (title: string) => {
		aiTitle = title;
		pi.appendEntry(MARKER, { title, nameEntryId: null });
	};

	const recordUsage = (result: TitleResult, source: TitleSource) => {
		try {
			pi.appendUsage({
				kind: "session_title",
				provider: result.message.provider,
				model: result.message.model,
				usage: result.message.usage,
				note: source === "auto" ? "auto session title" : "rename name",
			});
		} catch {
			// usage accounting is best-effort
		}
	};

	const runAutoTitle = async (
		ctx: ExtensionContext,
		input: string,
		eventImageCount: number,
		myEpoch: number,
		abort: AbortController,
		timer: ReturnType<typeof setTimeout>,
	) => {
		try {
			const result = await generateTitle(ctx, "auto", input, abort.signal, eventImageCount);
			if (myEpoch !== sessionEpoch) return;
			recordUsage(result, "auto");
			attempts = 0;
			// A user name appearing while this was generating wins: keep the
			// AI title in its own layer and never overwrite the visible name.
			if (userTitle !== null || pi.getSessionName()) {
				recordHiddenAiTitle(result.title);
			} else {
				applyAiTitle(ctx, result.title);
			}
		} catch (error) {
			if (myEpoch !== sessionEpoch) return;
			attempts += 1;
			const fatal = error instanceof TitleError && !error.retryable;
			if (fatal || attempts >= MAX_AUTO_ATTEMPTS) autoNamingStopped = true;
		} finally {
			clearTimeout(timer);
			if (autoController === abort) autoController = null;
			if (myEpoch === sessionEpoch) autoRunning = false;
		}
	};

	const startAutoTitle = (ctx: ExtensionContext, prompt: string, eventImageCount: number) => {
		if (autoNamingStopped || autoRunning) return;
		if (ctx.mode === "print" || ctx.mode === "json") return;
		if (pi.getSessionName()) {
			autoNamingStopped = true;
			return;
		}
		const input = firstUserText(ctx.sessionManager.getBranch()) ?? prompt;
		if (!input.trim()) return;

		autoRunning = true;
		const myEpoch = sessionEpoch;
		const abort = new AbortController();
		autoController = abort;
		const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
		void runAutoTitle(ctx, input, eventImageCount, myEpoch, abort, timer);
	};

	const restoreSessionState = (ctx: ExtensionContext) => {
		const stored = readStoredTitleState(ctx.sessionManager.getEntries());
		aiTitle = stored.aiTitle;
		const current = pi.getSessionName();
		if (!current) {
			autoNamingStopped = false;
			return;
		}
		const ownedByAi = Boolean(
			stored.hasMarker &&
				((stored.nameEntryId && stored.latestInfoId === stored.nameEntryId) ||
					(!stored.nameEntryId && stored.aiTitle === current)),
		);
		if (!ownedByAi) userTitle = current;
		autoNamingStopped = true;
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionEpoch += 1;
		commandEpoch += 1;
		abortAuto();
		abortCommand();
		expectedSelfName = null;
		attempts = 0;
		userTitle = null;
		restoreSessionState(ctx);
	});

	pi.on("session_shutdown", async () => {
		sessionEpoch += 1;
		commandEpoch += 1;
		abortAuto();
		abortCommand();
	});

	pi.on("session_info_changed", async (event, ctx) => {
		if (expectedSelfName !== null && event.name === expectedSelfName) {
			expectedSelfName = null;
			return;
		}
		// Changed outside this extension. A pending /rename generation is
		// cancelled; an auto title that is still generating finishes into the
		// hidden AI layer and never overwrites the user's name.
		commandEpoch += 1;
		abortCommand();
		if (event.name) {
			userTitle = event.name;
			autoNamingStopped = true;
			return;
		}
		// Visible name cleared: fall back to the stored AI title, if any.
		userTitle = null;
		if (aiTitle) {
			applyAiTitle(ctx, aiTitle);
		} else {
			autoNamingStopped = false;
			attempts = 0;
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user") return;
		startAutoTitle(ctx, event.prompt ?? "", event.images?.length ?? 0);
	});

	const renameManually = (ctx: ExtensionContext, name: string) => {
		commandEpoch += 1;
		abortCommand();
		expectedSelfName = name;
		userTitle = name;
		autoNamingStopped = true;
		pi.setSessionName(name);
		if (ctx.hasUI) ctx.ui.notify(`Session renamed to: ${name}`, "info");
	};

	const failureMessage = (error: unknown): string => {
		if (error instanceof Error && error.name === "AbortError") return "request timed out";
		return error instanceof Error ? error.message : String(error);
	};

	const runRename = async (
		ctx: ExtensionContext,
		excerpt: string,
		myCommandEpoch: number,
		mySessionEpoch: number,
		abort: AbortController,
		timer: ReturnType<typeof setTimeout>,
	) => {
		try {
			const result = await generateTitle(ctx, "rename", excerpt, abort.signal);
			if (myCommandEpoch !== commandEpoch || mySessionEpoch !== sessionEpoch) return;
			recordUsage(result, "rename");
			expectedSelfName = result.title;
			userTitle = result.title;
			autoNamingStopped = true;
			pi.setSessionName(result.title);
			if (ctx.hasUI) ctx.ui.notify(`Session renamed to: ${result.title}`, "info");
		} catch (error) {
			if (myCommandEpoch !== commandEpoch || mySessionEpoch !== sessionEpoch) return;
			if (ctx.hasUI) ctx.ui.notify(`Could not generate a name: ${failureMessage(error)}`, "warning");
		} finally {
			clearTimeout(timer);
			if (commandController === abort) commandController = null;
		}
	};

	const startRename = (ctx: ExtensionContext, excerpt: string) => {
		commandEpoch += 1;
		abortCommand();
		const myCommandEpoch = commandEpoch;
		const mySessionEpoch = sessionEpoch;
		const abort = new AbortController();
		commandController = abort;
		const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
		if (ctx.hasUI) ctx.ui.notify("Generating a session name…", "info");
		// Do not block the prompt while the model names the session.
		void runRename(ctx, excerpt, myCommandEpoch, mySessionEpoch, abort, timer);
	};

	pi.registerCommand("rename", {
		description: "Rename this session; without a name, generate one from the conversation",
		handler: async (args, ctx) => {
			const manual = sanitizeName(args ?? "");
			if (manual) {
				renameManually(ctx, manual);
				return;
			}
			const branch = ctx.sessionManager.getBranch();
			const excerpt = buildRenameExcerpt(branch) ?? (countUserImages(branch) > 0 ? "User: [image attached]" : null);
			if (!excerpt) {
				if (ctx.hasUI) {
					ctx.ui.notify("Could not generate a name: no conversation context yet. Usage: /rename <name>", "warning");
				}
				return;
			}
			startRename(ctx, excerpt);
		},
	});
}
