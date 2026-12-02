import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	buildContextEntries,
	buildSessionContext,
	calculateContextTokens,
	estimateTokens,
	sessionEntryToContextMessages,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { applyContextDocument, digestMessages, renderContextDocument, repairToolGroups, repairToolGroupsWithProvenance } from "./context-document.ts";
import {
	CONTINUITY_MESSAGE_TYPE,
	CONTINUITY_SIZE_WARNING_TOKENS,
	DEFAULT_RECALL_TOKENS,
	LIVE_CONTEXT_ANNOTATION,
	MAX_PIN_SOURCE_TOKENS,
	MAX_RECALL_TOKENS,
	MIN_RECALL_TOKENS,
	activeContinuityAnnotations,
	ContinuitySizeTracker,
	createAnnotation,
	findEntryById,
	findSourceEntry,
	projectContinuity,
	formatRecall,
	messageFromSessionEntry,
	reconstructLiveContextAnnotations,
	resolveAnnotation,
	sourceContentHash,
	validateAnnotationSource,
	type ContinuitySessionEntryLike,
	type LiveContextAnnotation,
	type LiveContextRetention,
} from "./continuity.ts";
import { CleanupWarnings, CLEANUP_RESOLVED, TOOL_TIDY_GUIDANCE, reminder } from "./cleanup.ts";
import { MirrorStore } from "./mirror-store.ts";
import { installedForSteeringSync } from "./icl/skills-registry.ts";
import { attachSubagentsAdapter } from "./icl/subagents-adapter.ts";
import {
	BudgetTracker,
	EstimateCalibrator,
	budgetNoticeText,
	budgetSummaryLine,
	budgetTiers,
	resolveBudget,
	resolveBudgetPolicy,
	type BudgetPolicyConfig,
	type BudgetReading,
} from "./budget.ts";
import { classifyMirrorToolCall } from "./mirror-guard.ts";
import { capObservations, resolveObservationCap, type ObservationCapPolicy } from "./observation.ts";
import {
	applyOverflowGuard,
	overflowGuardLimit,
	overflowNoticeText,
	resolveOverflowGuard,
	type OverflowGuardPolicy,
} from "./overflow.ts";
import { PressureTracker, selectContextVisibleMessages } from "./policy.ts";
import {
	compositionWarningText,
	editShapeText,
	contextMode,
	outcomeText,
	pressureNoticeText,
	statusDetails,
	systemGuidance,
	type ObservedUsage,
} from "./presentation.ts";
import {
	applyProjection,
	type BranchEntryLike,
	createProjectionCheckpoint,
	PROJECTION_NO_ENTRY_IDENTITY_REASON,
	PROJECTION_PREFIX_MISMATCH_REASON,
	reanchorProjection,
	recoverProjectionFromRetryErrors,
	type ProjectionCheckpoint,
	type ProjectionRecovery,
	type ProjectionReanchoring,
	type ProjectionSourceEntry,
	toSourceEntryRefs,
} from "./projection.ts";
import {
	LIVE_CONTEXT_STATE,
	initialLiveContextState,
	reconstructLiveContextHistory,
	reconstructLiveContextState,
	resetProjectionState,
	toOutcomeEntry,
} from "./state.ts";
import { buildTidyPrompt, DEFAULT_COMPACT_PROMPT, loadTidyPrompt } from "./tidy.ts";
import {
	applyOverrides,
	changedSettings,
	CLM_SETTING_COMMAND_KEYS,
	CLM_SETTINGS,
	CLM_SETTINGS_ENTRY,
	type ClmSettings,
	type ClmSettingsOverrides,
	defaultClmSettings,
	formatTokens,
	isClmSettingsEntry,
	sanitizeOverrides,
	settingDescriptor,
} from "./settings.ts";
import { BUNDLED_STEERING, loadSteeringDocument, steeringPromptSection, type SteeringDocument } from "./steering.ts";
import type { LiveContextMessage, TurnBaseline } from "./types.ts";
import {
	buildLiveContextViewModel,
	CLM_VIEW_TABS,
	LIVE_CONTEXT_VIEW_TABS,
	showLiveContextViewer,
	type CurrentContextView,
	type ViewerSettingsController,
} from "./viewer.ts";

const STATUS_KEY = "live-context";
const CLM_STATE_ENTRIES = new Set([LIVE_CONTEXT_STATE, LIVE_CONTEXT_ANNOTATION, CLM_SETTINGS_ENTRY, CLEANUP_RESOLVED]);
const NOTICE_TYPE = "live-context-notice";
/** Reserve for budget/overflow/continuity notices appended after the guard estimate. */
const REQUEST_NOTICE_RESERVE_TOKENS = 512;

/** Keep the notice reserve proportionate so a small budget is not entirely consumed by it. */
function noticeReserveFor(limit: number): number {
	return Math.min(REQUEST_NOTICE_RESERVE_TOKENS, Math.max(0, Math.floor(limit * 0.1)));
}
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));

const AnnotationParameters = Type.Object({
	action: StringEnum(["create", "resolve", "list"] as const),
	source: Type.Optional(Type.String({ description: "Current CTX_TURN block ID or active-branch Pi entry ID" })),
	id: Type.Optional(Type.String({ description: "Annotation ID for resolve" })),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	reason: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
	futureAction: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
	retention: Type.Optional(StringEnum(["pin", "continuity", "archive"] as const)),
	purpose: Type.Optional(Type.Literal("cleanup-resume")),
	resolution: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
});

const RecallParameters = Type.Object({
	id: Type.String({ description: "Durable live-context annotation ID" }),
	maxTokens: Type.Optional(Type.Integer({ minimum: MIN_RECALL_TOKENS, maximum: MAX_RECALL_TOKENS })),
});

function asLiveMessages(messages: AgentMessage[]): LiveContextMessage[] {
	return messages as unknown as LiveContextMessage[];
}

function asAgentMessages(messages: LiveContextMessage[]): AgentMessage[] {
	return messages as unknown as AgentMessage[];
}

const tokenEstimateCache = new WeakMap<LiveContextMessage, number>();

function estimateLiveContextTokens(messages: LiveContextMessage[]): number {
	return messages.reduce((total, message) => {
		let tokens = tokenEstimateCache.get(message);
		if (tokens === undefined) {
			tokens = estimateTokens(message as unknown as AgentMessage);
			tokenEstimateCache.set(message, tokens);
		}
		return total + tokens;
	}, 0);
}

function estimateTextTokens(text: string): number {
	return estimateTokens({ role: "user", content: text, timestamp: 0 } as AgentMessage);
}

/**
 * Provider-reported size of the most recent completed request: the usage of the newest
 * successful assistant message. Unlike `ctx.getContextUsage()`, this never blends in
 * harness estimates for trailing messages, so it can be labelled "observed" honestly.
 */
function lastProviderReportedTokens(rawMessages: LiveContextMessage[]): { tokens: number; index: number } | undefined {
	for (let index = rawMessages.length - 1; index >= 0; index--) {
		const message = rawMessages[index] as unknown as AgentMessage;
		if (message.role !== "assistant") continue;
		if (message.stopReason === "aborted" || message.stopReason === "error") continue;
		const usage = message.usage;
		if (!usage) continue;
		const tokens = calculateContextTokens(usage);
		if (tokens > 0) return { tokens, index };
	}
	return undefined;
}

/** `/var/folders/…/T/pi-live-context-01a0ebe3-…/LIVE_CONTEXT.md` → `…/pi-live-context-01a0ebe3…/LIVE_CONTEXT.md`. */
function shortPath(path: string): string {
	const parts = path.split(/[\\/]/);
	const file = parts.at(-1) ?? path;
	const dir = parts.at(-2);
	if (!dir) return path;
	return `…/${dir.length > 24 ? `${dir.slice(0, 24)}…` : dir}/${file}`;
}

function requiredToolText(value: string | undefined, name: string): string {
	const text = value?.replace(/\s+/g, " ").trim();
	if (!text) throw new Error(`${name} is required.`);
	return text;
}

/** Pi reserves system messages and tool declarations for its separate system-aware hook. */
function contextHookMessages(ledger: LiveContextMessage[]): LiveContextMessage[] {
	return ledger.filter((message) => message.role !== "system");
}

function sameMessageSequence(left: LiveContextMessage[], right: LiveContextMessage[]): boolean {
	return left.length === right.length && left.every((message, index) => message === right[index]);
}

export interface LiveContextExtensionOptions {
	editingMode?: "conservative" | "clm";
	/** CLM-mode budget/reminder policy. Ignored in conservative mode, which keeps the percentage tiers. */
	budget?: Partial<BudgetPolicyConfig>;
	/** CLM-mode cap on each tool result in the effective context. Warns by default; a numeric cap opts into truncation. */
	observationCap?: Partial<ObservationCapPolicy>;
	reasoningWarning?: number;
	/** CLM-mode steering document appended to the system prompt; strategy lives here, not in the harness. */
	steeringPath?: string | null;
	/** CLM-mode overflow guard: withhold the oldest tool results when the estimated request exceeds the limit. */
	overflow?: Partial<OverflowGuardPolicy>;
	/**
	 * CLM-mode policy for Pi's automatic compaction. `auto` cancels threshold
	 * compactions whenever a budget is enforced by the overflow guard — Pi measures the raw
	 * transcript, which CLM never shrinks, and its summary would discard the model's edits.
	 * `off` (default) cancels every automatic compaction (manual /compact still works). `on` leaves Pi
	 * alone.
	 */
	nativeCompaction?: "auto" | "off" | "on";
	/** Initial estimator calibration factor (≥1); learned from provider counts afterwards. */
	estimateFactor?: number;
	/**
	 * Paper-harness parity: allow exactly one tool call per assistant turn (further calls in
	 * the same turn are blocked with an explanatory error result).
	 */
	oneToolPerTurn?: boolean;
	/** Paper-harness parity: append `[context: ~N of B tokens]` to every tool result. */
	sizeTrailer?: boolean;
	/** `/clm-tidy` prompt template (markdown with {{placeholders}}); default is the built-in prompt. */
	tidyPromptPath?: string;
}

export default function liveContextExtension(pi: ExtensionAPI, options: LiveContextExtensionOptions = {}): void {
	const editingMode = options.editingMode ?? "conservative";
	const commandName = editingMode === "clm" ? "clm" : "live-context";
	let state = initialLiveContextState();
	let verificationContext: ExtensionContext | undefined;
	let quarantined: string | undefined;
	let store: MirrorStore | undefined;
	let turnBaseline: TurnBaseline | undefined;
	let lifecycleEpoch = 0;
	let policyEpoch = 0;
function textDigest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function policyDigest(): string {
	return createHash("sha256").update(JSON.stringify({
		settings,
		budgetPolicy,
		observationCap,
		overflowGuard,
		nativeCompaction,
	})).digest("hex");
}

	/** Both context editing commands share one idle wait. */
	let pendingCommand: string | undefined;
	let pendingNotice: string | undefined;
	let stickyNotice: string | undefined;
	let stickyNoticeRepeats = 0;
	const STICKY_NOTICE_REPEATS = 1;
	// §roadmap #1: per-subagent context coexistence — registers this plugin into
	// pi-subagents' required-child-extensions registry in session_start, so
	// spawned children load the same CLM entry and keep their own private
	// per-session mirrors (parent and child contexts coexist as files).
	let subagentsAdapter: ReturnType<typeof attachSubagentsAdapter> | undefined;
	let mirrorMutationSeen = false;
	let invalidationStreak = 0;
	let compositionWarned = false;
	let observedUsage: ObservedUsage | undefined;
	let awaitObservationForRevision: number | undefined;
	let currentContextView: CurrentContextView | undefined;
	let annotations: LiveContextAnnotation[] = [];
	let checkpointHistory: ProjectionCheckpoint[] = [];
	const pressure = new PressureTracker();
	const continuitySize = new ContinuitySizeTracker();
	let budgetPolicy = resolveBudgetPolicy(options.budget);
	let observationCap = resolveObservationCap(options.observationCap);
	let overflowGuard = resolveOverflowGuard(options.overflow);
	let pendingOverflowNotice: string | undefined;
	const cleanup = new CleanupWarnings();
	const warnedToolCalls = new Set<string>();
	let freshReasoning: { digest: string; characters: number; epoch: number } | undefined;
	const calibrator = new EstimateCalibrator({ initial: options.estimateFactor });
	let oneToolPerTurn = editingMode === "clm" && options.oneToolPerTurn === true;
	let sizeTrailer = editingMode === "clm" && (options.sizeTrailer ?? true);
	let toolCallsThisTurn = 0;
	let nativeCompaction = options.nativeCompaction ?? "off";
	let steering: SteeringDocument | undefined;
	let steeringError: string | undefined;
	// CLM settings: defaults come from the options (environment at load); the panel and
	// `/clm config` store per-session overrides as a branch-local session entry.
	const baseSettings = defaultClmSettings(options);
	let settingsOverrides: ClmSettingsOverrides = {};
	let settings: ClmSettings = baseSettings;
	/** Path the current `steering` / `steeringError` belong to; null until first applied. */
	let loadedSteeringPath: string | undefined | null = null;
	const budgetTracker = new BudgetTracker();
	let lastBudgetReading: BudgetReading | undefined;
	/** Saved settings that could not be used at restore, reported in status until settings are saved again. */
	let settingsWarning: string | undefined;
	/**
	 * `/clm reset` or a native compaction replaced the projection since the last request: the
	 * old reading and the session's last provider count describe a context that no longer exists.
	 */
	let projectionReplaced = false;
	/** Accepted mirror edit awaiting activation at the next verified context boundary. */
	interface PendingDraft {
		resolvedWarnings: string[];
		generation: number;
		baseRevision: number;
		checkpoint: ProjectionCheckpoint;
		createdAt: string;
		shape?: string;
		queued: boolean;
		sessionId: string;
		lifecycleEpoch: number;
		leafId: string | null;
		policyEpoch: number;
		settingsDigest: string;
		/** Store generation observed when the accepted edit was captured (CAS token). */
		storeGeneration: number;
		/** Digest of the model-edited file at acceptance, before the draft re-render. */
		acceptedMirrorDigest: string;
		/** Digest of the CLM-rendered snapshot published at the context boundary. */
		renderedDigest?: string;
	}
	let pendingDraft: PendingDraft | undefined;
	interface RuntimeActive {
		revision: number;
		checkpoint: ProjectionCheckpoint;
		activatedAt: string;
		sessionId: string;
		lifecycleEpoch: number;
		leafId: string | null;
		policyEpoch: number;
		settingsDigest: string;
	}
	/** Runtime lease for the current projection. The last committed checkpoint is also durable. */
	let runtimeActive: RuntimeActive | undefined;
	function activeRevision(): number {
		return runtimeActive?.revision ?? state.revision;
	}
	function activeCheckpoint(): ProjectionCheckpoint | undefined {
		return runtimeActive?.checkpoint ?? state.checkpoint;
	}
	if (editingMode === "clm") activateSettings(stageSettings(baseSettings, { strictSteering: false }));

	/** A resolved configuration, ready to activate. */
	interface StagedSettings {
		settings: ClmSettings;
		budgetPolicy: typeof budgetPolicy;
		observationCap: ObservationCapPolicy;
		steering: SteeringDocument | undefined;
		steeringError: string | undefined;
	}

	/**
	 * Resolve `next` without touching the live configuration, so a change can be validated
	 * and persisted before it takes effect. With `strictSteering` (interactive edits), a
	 * steering document or tidy prompt that fails to load rejects the whole change;
	 * otherwise a steering failure is recorded and reported, and the rest applies (startup,
	 * resume).
	 */
	function stageSettings(next: ClmSettings, { strictSteering }: { strictSteering: boolean }): StagedSettings {
		let nextSteering = steering;
		let nextSteeringError = steeringError;
		if (next.steering !== loadedSteeringPath) {
			nextSteering = undefined;
			nextSteeringError = undefined;
			if (next.steering) {
				try {
					nextSteering = loadSteeringDocument(next.steering);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (strictSteering) throw new Error(`steering document not loaded: ${message}`);
					nextSteeringError = message;
				}
			}
		}
		// A template that cannot be read is rejected when it is set, not when /clm-tidy runs.
		if (strictSteering && next.tidyPrompt && next.tidyPrompt !== settings.tidyPrompt) loadTidyPrompt(next.tidyPrompt);
		const sameReminders = next.reminders.join(",") === baseSettings.reminders.join(",");
		const nextBudgetPolicy = resolveBudgetPolicy({
			...options.budget,
			contextBudget: next.budget,
			reserve: next.reserve,
			remindAtFractions: next.reminders,
			remindAtReserve: sameReminders ? options.budget?.remindAtReserve ?? true : next.reminders.length > 0,
		});
		return {
			settings: next,
			budgetPolicy: nextBudgetPolicy,
			observationCap: resolveObservationCap({
				mode: typeof next.cap === "object" ? "warn" : next.cap === undefined ? "off" : "truncate",
				maxCharacters: typeof next.cap === "object" ? next.cap.warn : next.cap,
				headFraction: next.capHead,
			}),
			steering: nextSteering,
			steeringError: nextSteeringError,
		};
	}

	/** Make staged settings the live configuration. */
	function activateSettings(staged: StagedSettings): void {
		const next = staged.settings;
		const budgetChanged =
			next.budget !== settings.budget || next.reserve !== settings.reserve || next.reminders.join(",") !== settings.reminders.join(",");
		budgetPolicy = staged.budgetPolicy;
		observationCap = staged.observationCap;
		overflowGuard = resolveOverflowGuard({ mode: next.guard });
		nativeCompaction = next.compaction;
		oneToolPerTurn = next.oneTool;
		sizeTrailer = next.trailer;
		steering = staged.steering;
		steeringError = staged.steeringError;
		loadedSteeringPath = next.steering;
		settings = next;
		policyEpoch += 1;
		if (budgetChanged) {
			budgetTracker.reset();
			lastBudgetReading = undefined;
		}
	}

	/** Save the overrides as a session entry; throws a user-facing message when that fails. */
	function persistSettings(overrides: ClmSettingsOverrides): void {
		try {
			pi.appendEntry(CLM_SETTINGS_ENTRY, { version: 1, overrides });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Settings unchanged: saving them to the session failed (${message}).`);
		}
	}

	function restoreSettings(branch: readonly { type?: string; customType?: string; data?: unknown }[]): void {
		if (editingMode !== "clm") return;
		const entry = [...branch].reverse().find((candidate) => candidate.type === "custom" && candidate.customType === CLM_SETTINGS_ENTRY);
		const { overrides, ignored } = entry && isClmSettingsEntry(entry.data)
			? sanitizeOverrides(entry.data.overrides)
			: { overrides: {}, ignored: [] as string[] };
		settingsWarning = ignored.length > 0 ? `ignored invalid saved settings: ${ignored.join(", ")}` : undefined;
		try {
			activateSettings(stageSettings(applyOverrides(baseSettings, overrides), { strictSteering: false }));
			settingsOverrides = overrides;
		} catch (error) {
			// Saved settings must never break session start: fall back to the defaults.
			activateSettings(stageSettings(baseSettings, { strictSteering: false }));
			settingsOverrides = {};
			settingsWarning = `ignored saved settings: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	/** Apply `/clm config <key> <value>` (or a panel change); throws with a user-facing message. */
	function changeSetting(key: string, text: string, ctx: ExtensionContext): string {
		const descriptor = settingDescriptor(key);
		if (!descriptor) throw new Error(`Unknown setting "${key}". Settings: ${CLM_SETTING_COMMAND_KEYS.join(", ")}.`);
		const parsed = descriptor.parse(text, BUNDLED_STEERING);
		const nextOverrides: ClmSettingsOverrides = { ...settingsOverrides, ...parsed };
		// Store only what differs from the default, so "changed" means changed.
		for (const [name, value] of Object.entries(parsed) as [keyof ClmSettings, unknown][]) {
			const baseValue = baseSettings[name];
			const normalized = value === null ? undefined : value;
			if (JSON.stringify(normalized) === JSON.stringify(baseValue)) delete nextOverrides[name];
		}
		// Validate, persist, then activate: a change that is not saved never takes effect.
		const staged = stageSettings(applyOverrides(baseSettings, nextOverrides), { strictSteering: true });
		persistSettings(nextOverrides);
		activateSettings(staged);
		pendingDraft = undefined;
		turnBaseline = undefined;
		settingsOverrides = nextOverrides;
		settingsWarning = undefined; // the saved entry is now well-formed
		updateStatus(ctx);
		return `${descriptor.label}: ${descriptor.format(settings, { modelWindow: ctx.model?.contextWindow })}`;
	}

	function resetSettings(ctx: ExtensionContext): void {
		const staged = stageSettings(applyOverrides(baseSettings, {}), { strictSteering: false });
		persistSettings({});
		activateSettings(staged);
		pendingDraft = undefined;
		turnBaseline = undefined;
		settingsOverrides = {};
		settingsWarning = undefined;
		updateStatus(ctx);
	}

	/**
	 * Calibrated estimate of a request: system prompt, messages and notices. The budget
	 * reading and the status fallback use this one measure, so they never disagree about
	 * what a request contains.
	 */
	function estimateRequestTokens(ctx: ExtensionContext, messages: LiveContextMessage[], notices: readonly string[] = []): number {
		const systemPromptTokens = estimateTextTokens(ctx.getSystemPrompt?.() ?? "");
		const noticeTokens = notices.reduce((total, notice) => total + estimateTextTokens(notice), 0);
		return calibrator.apply(systemPromptTokens + estimateLiveContextTokens(messages) + noticeTokens);
	}

	/** Calibrated sizes for status text: the next request, and raw vs sent messages. */
	function sizeFigures(ctx: ExtensionContext): {
		next?: number;
		observed?: number;
		budget?: number;
		budgetSource?: "config" | "model-window";
		raw?: number;
		sent?: number;
	} {
		const resolved = resolveBudget(budgetPolicy, ctx.model?.contextWindow);
		const reading = lastBudgetReading && resolved && lastBudgetReading.budget === resolved.budget ? lastBudgetReading : undefined;
		const factor = calibrator.factor;
		const measured = currentContextView !== undefined;
		// After /clm reset or a native compaction, estimate the rebuilt context instead.
		const replaced = projectionReplaced && !measured;
		// Before the first request of this runtime (e.g. after resume), sizes come from the
		// session: the provider's count of the last request, and a rebuilt snapshot.
		const snapshot = measured ? currentContextView! : contextSnapshot(ctx);
		const sessionObserved = reading || replaced ? undefined : lastProviderReportedTokens(snapshot.rawMessages ?? []);
		const sessionObservedStale = sessionObserved !== undefined && activeCheckpoint() !== undefined &&
			sessionObserved.index < activeCheckpoint()!.sourceMessageCount;
		return {
			// Without a reading for the current budget (e.g. just after a settings change), estimate
			// the next request from the context snapshot the same way the reading does.
			next: reading?.estimated ?? (measured || replaced ? estimateRequestTokens(ctx, snapshot.effectiveMessages) : undefined),
			observed: reading ? (reading.observedStale ? undefined : reading.observed) : sessionObservedStale ? undefined : sessionObserved?.tokens,
			budget: resolved?.budget,
			budgetSource: resolved?.source,
			raw: snapshot ? Math.round(snapshot.rawTokens * factor) : undefined,
			sent: snapshot ? Math.round(snapshot.effectiveTokens * factor) : undefined,
		};
	}

	/** Footer: `clm 346k / 1.0m · r2` (calibrated estimate of the next request against the budget). */
	function clmFooterText(ctx: ExtensionContext): string {
		if (!state.enabled) return `clm off · r${activeRevision()}`;
		const { next, observed, budget } = sizeFigures(ctx);
		const shown = next ?? observed;
		const size = shown === undefined ? "" : ` ${formatTokens(shown)}${budget ? ` / ${formatTokens(budget)}` : ""}`;
		return `clm${size} · r${activeRevision()}`;
	}

	function settingsSummary(ctx: ExtensionContext): string {
		const changed = changedSettings(baseSettings, settings);
		if (changed.length === 0) return "settings: defaults";
		return `settings: ${changed.map((key) => {
			const item = CLM_SETTINGS.find((candidate) => candidate.key === key)!;
			return `${item.label.toLowerCase()} ${item.format(settings, { modelWindow: ctx.model?.contextWindow })}`;
		}).join(" · ")}`;
	}

	function warnings(): string[] {
		const lines: string[] = [];
		if (settingsWarning) lines.push(`⚠ ${settingsWarning}`);
		if (steeringError) lines.push(`⚠ steering document not loaded: ${steeringError}`);
		if (state.lastOutcome?.kind === "rejected") lines.push(`⚠ last edit rejected: ${state.lastOutcome.message}`);
		return lines;
	}

	/** `/clm status`: three lines — size against budget, edits, settings — plus any warnings. */
	function shortStatus(ctx: ExtensionContext): string {
		const { next, observed, budget, raw, sent } = sizeFigures(ctx);
		const of = (tokens: number) => `${budget ? ` of ${formatTokens(budget)} budget (${Math.round((tokens / budget) * 100)}%)` : ""}`;
		const size = next !== undefined
			? `next request ~${formatTokens(next)}${of(next)}`
			: observed !== undefined
				? `last request ${formatTokens(observed)}${of(observed)}, provider count`
				: `${budget ? `budget ${formatTokens(budget)} · ` : ""}no request measured yet`;
		const head = !state.enabled
			? `CLM off · r${activeRevision()} · the model sees the raw transcript (/clm on)`
			: `CLM on · r${activeRevision()} · ${size}`;
		const saved = raw && sent !== undefined && raw > sent ? ` (−${Math.round(((raw - sent) / raw) * 100)}%)` : "";
		const outcome = state.lastOutcome
			? ` · last ${state.lastOutcome.kind === "applied" ? "edit" : state.lastOutcome.kind} ${new Date(state.lastOutcome.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
			: " · no edits yet";
		const messages = raw !== undefined && sent !== undefined ? `messages ~${formatTokens(sent)} sent of ~${formatTokens(raw)} raw${saved}` : "no messages yet";
		return [head, `${messages}${outcome}`, `${settingsSummary(ctx)} · /clm for the panel`, ...warnings()].join("\n");
	}

	/** Grouped details: the text form of the panel's settings page. */
	function settingsDetails(ctx: ExtensionContext): string[] {
		const { next, observed, budget } = sizeFigures(ctx);
		const window = ctx.model?.contextWindow;
		const limit = (() => {
			const resolved = resolveBudget(budgetPolicy, window);
			return resolved ? overflowGuardLimit(resolved.budget, resolved.reserve, window) : undefined;
		})();
		const active = activeContinuityAnnotations(annotations).length;
		const archived = annotations.filter((annotation) => annotation.retention === "archive" && annotation.resolvedAt === undefined).length;
		return [
			`Size      ${[
				next !== undefined ? `next request ~${formatTokens(next)}${budget ? ` of ${formatTokens(budget)}` : ""}` : budget ? `budget ${formatTokens(budget)}` : undefined,
				observed !== undefined ? `last request ${formatTokens(observed)} (provider count)` : undefined,
				next === undefined ? "next request not measured yet" : undefined,
			].filter(Boolean).join(" · ")}`,
			calibrator.sampleCount === 0
				? `          estimate not calibrated yet (characters ÷ 4 until the provider reports a size)`
				: `          estimate ×${calibrator.factor.toFixed(2)}, calibrated from ${calibrator.sampleCount} provider count${calibrator.sampleCount === 1 ? "" : "s"}`,
			`Guard     ${overflowGuard.mode === "off" ? "off" : `withholds the oldest tool results above ${limit === undefined ? "?" : formatTokens(limit)}`}${nativeCompaction === "on" ? "" : nativeCompaction === "off" ? " · Pi's automatic compaction off" : overflowGuard.mode === "off" ? "" : " · Pi's automatic compaction paused"}`,
			// The steering hash identifies an experiment arm exactly (matches `sha256sum`).
			...(steering ? [(() => {
				// Daily-driver wiring: when the steering doc is the registry-managed
				// active file, show the installed skill identity and version.
				const installed = installedForSteeringSync(steering.path);
				const base = `Prompt    steering ${steering.name} (sha256sum ${steering.hash}…) · ${steering.path}`;
				return installed
					? `${base} · installed: ${installed.name || "(unnamed)"} v${installed.seq}${installed.sourceRun ? ` · from ${installed.sourceRun}` : ""}`
					: base;
			})()] : []),
			`Files     mirror ${store ? shortPath(store.filePath) : "unavailable"} (full path: /clm path)`,
			`          annotations ${annotations.length === 0 ? "none" : `${active} continuity/pin · ${archived} archive · ${annotations.length} total`}`,
			...warnings(),
		];
	}

	function settingsText(ctx: ExtensionContext): string {
		const rows = [
			`CLM editing: ${state.enabled ? "on" : "off"}`,
			...CLM_SETTINGS.map((item) => `${item.label.padEnd(18)} ${item.format(settings, { modelWindow: ctx.model?.contextWindow })}${changedSettings(baseSettings, settings).includes(item.key) ? "  (changed)" : ""}`),
		];
		return [...settingsDetails(ctx), "", ...rows, "", `Change with /clm config <${CLM_SETTING_COMMAND_KEYS.join("|")}> <value>, or /clm config reset.`].join("\n");
	}

	function settingsController(ctx: ExtensionCommandContext): ViewerSettingsController {
		return {
			items: () => [
				{
					id: "editing",
					label: "CLM editing",
					value: state.enabled ? "on" : "off",
					choices: ["on", "off"],
					description: "Off: the model sees the raw transcript and the mirror is not offered. Same as /clm on | off.",
				},
				...CLM_SETTINGS.map((item) => {
					const value = item.format(settings, { modelWindow: ctx.model?.contextWindow });
					const choices = item.choices && !item.choices.includes(value) ? [value, ...item.choices] : item.choices;
					return {
						id: item.key,
						label: changedSettings(baseSettings, settings).includes(item.key) ? `${item.label} •` : item.label,
						value,
						description: `${item.description} Default: ${item.format(baseSettings, { modelWindow: ctx.model?.contextWindow })}.`,
						...(choices ? { choices } : {}),
						...(item.placeholder ? { placeholder: item.placeholder } : {}),
					};
				}),
				{
					id: "reset",
					label: "Reset to defaults",
					value: Object.keys(settingsOverrides).length === 0 ? "nothing changed" : `${Object.keys(settingsOverrides).length} changed`,
					choices: Object.keys(settingsOverrides).length === 0 ? undefined : [`${Object.keys(settingsOverrides).length} changed`, "reset now"],
					description: "Drop this session's changes; the environment defaults apply again.",
				},
			],
			apply: (id, value) => {
				try {
					if (id === "editing") {
						setEnabled(value === "on", ctx);
					} else if (id === "reset") {
						if (value === "reset now") resetSettings(ctx);
					} else {
						// Cycled labels like "10k chars" parse like typed values.
						changeSetting(id, value.replace(/ chars.*$/, ""), ctx);
					}
					return undefined;
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			},
			summary: () => settingsDetails(ctx),
		};
	}

	function setEnabled(enabled: boolean, ctx: ExtensionContext): void {
		verificationContext = ctx;
		if (enabled === state.enabled) return;
		if (enabled) {
			if (!persistOutcomeDurable({
				...state,
				enabled: true,
				revision: state.revision + 1,
				checkpoint: undefined,
				event: { kind: "enabled", at: new Date().toISOString() },
			}, ctx)) return;
		} else {
			if (!persistOutcomeDurable({
				...state,
				enabled: false,
				revision: state.revision + 1,
				checkpoint: undefined,
				event: { kind: "disabled", at: new Date().toISOString() },
			}, ctx)) return;
			lifecycleEpoch++;
			turnBaseline = undefined;
			pendingDraft = undefined;
			runtimeActive = undefined;
			currentContextView = undefined;
		}
		updateStatus(ctx);
	}

	function updateStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(
			STATUS_KEY,
			editingMode === "clm" ? clmFooterText(ctx) : outcomeText(state, observedUsage, currentContextView),
		);
	}

	/** Record the provider-reported size of the first request served by a new revision. */
	function captureObservedUsage(ctx: ExtensionContext): void {
		if (awaitObservationForRevision === undefined) return;
		if (awaitObservationForRevision !== activeRevision()) {
			awaitObservationForRevision = undefined;
			return;
		}
		const usage = ctx.getContextUsage?.();
		if (!usage || usage.tokens === null || usage.percent === null) return;
		observedUsage = { revision: activeRevision(), tokens: usage.tokens, percent: usage.percent };
		awaitObservationForRevision = undefined;
		updateStatus(ctx);
	}

	function rememberCheckpoint(checkpoint: ProjectionCheckpoint | undefined): void {
		if (!checkpoint) return;
		checkpointHistory = [
			...checkpointHistory.filter((candidate) => candidate.revision !== checkpoint.revision),
			checkpoint,
		].sort((left, right) => left.revision - right.revision);
	}

function canonicalEntry(value: unknown): string {
	return JSON.stringify(value);
}

/** Read only the appended JSONL record, even for long sessions with many checkpoints. */
function lastSessionRecord(path: string): unknown {
	const fd = openSync(path, "r");
	try {
		let end = fstatSync(fd).size;
		const chunks: Buffer[] = [];
		while (end > 0) {
			const start = Math.max(0, end - 65536);
			const chunk = Buffer.allocUnsafe(end - start);
			if (readSync(fd, chunk, 0, chunk.length, start) !== chunk.length) throw new Error("Session file changed while verifying append.");
			let used = chunk.length;
			if (chunks.length === 0) while (used && (chunk[used - 1] === 10 || chunk[used - 1] === 13)) used--;
			const newline = chunk.subarray(0, used).lastIndexOf(10);
			if (used) chunks.push(chunk.subarray(newline + 1, used));
			if (newline >= 0) break;
			end = start;
		}
		return JSON.parse(Buffer.concat(chunks.reverse()).toString("utf8"));
	} finally {
		closeSync(fd);
	}
}

function verifyCustomEntry(ctx: ExtensionContext, expected: unknown, customType = LIVE_CONTEXT_STATE): void {
	const branch = ctx.sessionManager.getBranch() as Array<{ id?: string; customType?: string; data?: unknown }>;
	const last = branch.at(-1);
	if (!last || last.customType !== customType || canonicalEntry(last.data) !== canonicalEntry(expected)) {
		throw new Error("Session append did not produce the expected live-context entry in memory.");
	}
	const manager = ctx.sessionManager as { isPersisted?: () => boolean; getSessionFile?: () => string };
	// Real Pi 0.85 exposes isPersisted/getSessionFile; when it reports a durable session,
	// the append must be acknowledged on disk. Hosts without those methods are not
	// assumed durable and are verified in memory only.
	if (manager.isPersisted?.() === true) {
		if (!manager.getSessionFile?.()) {
			throw new Error("Session append has no verified durable file acknowledgment.");
		}
		try {
			const parsed = lastSessionRecord(manager.getSessionFile()) as { id?: string; customType?: string; data?: unknown } | undefined;
			if (!parsed || parsed.id !== last.id || parsed.customType !== customType || canonicalEntry(parsed.data) !== canonicalEntry(expected)) {
				throw new Error("Session file did not acknowledge the appended live-context entry.");
			}
		} catch (error) {
			throw new Error(`Persistence verification failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

	function persist(nextState: typeof state): void {
		pi.appendEntry(LIVE_CONTEXT_STATE, nextState);
		if (verificationContext) verifyCustomEntry(verificationContext, nextState);
		state = nextState;
		rememberCheckpoint(state.checkpoint);
	}

	/** Persistence must succeed before activating even a slim state transition. */
	function persistOutcome(nextState: typeof state): void {
		const entry = toOutcomeEntry(nextState);
		pi.appendEntry(LIVE_CONTEXT_STATE, entry);
		if (verificationContext) verifyCustomEntry(verificationContext, entry);
		state = nextState;
	}

	/** A durable transition failure must quarantine the runtime, not leave a phantom checkpoint usable. */
	function quarantineDurableFailure(error: unknown, ctx?: ExtensionContext): void {
		const message = `Durable CLM state transition failed: ${error instanceof Error ? error.message : String(error)}.`;
		quarantined = message;
		runtimeActive = undefined;
		pendingDraft = undefined;
		turnBaseline = undefined;
		currentContextView = undefined;
		queueOutcomeNotice(message);
		ctx?.ui?.notify(`pi-clm: ${message}`, "error");
	}

	function persistDurable(nextState: typeof state, ctx?: ExtensionContext): boolean {
		try {
			persist(nextState);
			return true;
		} catch (error) {
			quarantineDurableFailure(error, ctx);
			return false;
		}
	}

	function persistOutcomeDurable(nextState: typeof state, ctx?: ExtensionContext): boolean {
		try {
			persistOutcome(nextState);
			return true;
		} catch (error) {
			quarantineDurableFailure(error, ctx);
			return false;
		}
	}

	/** Rejecting a draft leaves the last committed checkpoint intact. */
	function recordRejection(message: string, beforeTokens: number, afterTokens: number, at: string): void {
		const lastOutcome = {
			kind: "rejected" as const,
			message,
			beforeEstimate: beforeTokens,
			afterEstimate: afterTokens,
			estimateUnit: "tokens" as const,
			at,
		};
		if (editingMode === "clm") {
			state = { ...state, event: undefined, lastOutcome };
		} else {
			persistOutcomeDurable({ ...state, event: undefined, lastOutcome });
		}
		queueOutcomeNotice(`Edit rejected: ${message}`);
	}

	/** Capped/withheld representations are CLM-owned; the mirror must not let the model re-edit them. */
	function lockedRepresentationIndexes(messages: LiveContextMessage[]): Set<number> {
		const locked = new Set<number>();
		for (let index = 0; index < messages.length; index++) {
			const details = messages[index]!.details as Record<string, unknown> | undefined;
			if (details?.piClmObservationCap === true || details?.piClmOverflowWithheld === true) locked.add(index);
		}
		return locked;
	}

	/** Only between draft phases can visible calls, results, and cleanup reminders advance the branch. */
	function isBranchContinuation(ctx: ExtensionContext, anchor: string | null, tip: string | null, phase: "between-tools" | "publishing"): boolean {
		if (tip === anchor) return true;
		if (tip === null || anchor === null) return false;
		const branch = ctx.sessionManager.getBranch();
		const anchorIndex = branch.findIndex((entry) => entry.id === anchor);
		if (anchorIndex < 0 || branch.at(-1)?.id !== tip) return false;
		for (let i = anchorIndex + 1; i < branch.length; i++) {
			const entry = branch[i];
			if (entry.parentId !== branch[i - 1].id) return false;
			// Foreign bookkeeping has no provider message. CLM state changes invalidate the lease.
			if (entry.type === "custom" && !CLM_STATE_ENTRIES.has(entry.customType)) continue;
			if (phase === "publishing") return false;
			if (entry.type === "custom_message") continue;
			if (entry.type !== "message") return false;
		}
		return true;
	}

	/** Re-render a concurrently delivered suffix only after proving that the input prefix is intact. */
	function deliveredLedger(ctx: ExtensionContext, raw: LiveContextMessage[], leaf: string | null): LiveContextMessage[] | undefined {
		const tip = ctx.sessionManager.getLeafId() ?? null;
		if (leaf === tip || !isBranchContinuation(ctx, leaf, tip, "between-tools")) return undefined;
		const ledger = ledgerMessages(ctx);
		if (!ledger || ledger.length <= raw.length || digestMessages(ledger.slice(0, raw.length)) !== digestMessages(raw)) return undefined;
		return ledger;
	}

	/** True only when the draft, store, session, lifecycle, policy and active revision still match. */
	function draftLeaseValid(ctx: ExtensionContext, draft: PendingDraft, activeStore: MirrorStore, phaseLeaf: string | null, phase: "publishing" | "between-tools" = "publishing"): boolean {
		return pendingDraft === draft &&
			store === activeStore &&
			state.enabled &&
			lifecycleEpoch === draft.lifecycleEpoch &&
			ctx.sessionManager.getSessionId() === draft.sessionId &&
			isBranchContinuation(ctx, phaseLeaf, ctx.sessionManager.getLeafId() ?? null, phase) &&
			policyEpoch === draft.policyEpoch &&
			policyDigest() === draft.settingsDigest &&
			draft.baseRevision === activeRevision();
	}

	/** Apply the same visibility, tool-group repair, cap and withholding rules to both sides of a commit. */
	function prepareRequest(
		ctx: ExtensionContext,
		effectiveMessages: LiveContextMessage[],
		suffixMessages: LiveContextMessage[],
		hasCheckpoint: boolean,
		outcomeNotice?: string,
		resolvedWarnings: readonly string[] = [],
	) {
		const selectedEffective = cleanup.visible(selectContextVisibleMessages(effectiveMessages), resolvedWarnings);
		const suffixSet = new Set(suffixMessages);
		const suffixVisible = selectedEffective.filter(message => suffixSet.has(message));
		const prefixEnd = Math.max(0, selectedEffective.length - suffixVisible.length);
		const repairedEffective = repairToolGroupsWithProvenance(
			selectedEffective,
			selectedEffective.map((_, index) => index),
		);
		effectiveMessages = repairedEffective.messages;
		const protectBefore = hasCheckpoint
			? repairedEffective.provenance.filter((sourceIndex) => sourceIndex < prefixEnd).length
			: 0;
		if (editingMode === "clm") {
			effectiveMessages = capObservations(effectiveMessages, observationCap);
			cleanup.inheritRepresentations(repairedEffective.messages, effectiveMessages);
		}
		let overflowNotice: string | undefined;
		let limit: number | undefined;
		if (editingMode === "clm" && overflowGuard.mode === "withhold") {
			const resolved = resolveBudget(budgetPolicy, ctx.model?.contextWindow);
			if (resolved) {
				limit = overflowGuardLimit(resolved.budget, resolved.reserve, ctx.model?.contextWindow);
				const fixedTokens = calibrator.apply(
					estimateTextTokens(ctx.getSystemPrompt?.() ?? "") + (outcomeNotice ? estimateTextTokens(outcomeNotice) : 0),
				) + noticeReserveFor(limit);
				const guarded = applyOverflowGuard(effectiveMessages, {
					limit,
					fixedTokens,
					estimate: (messages) => calibrator.apply(estimateLiveContextTokens(messages)),
					saveDirectory: store ? join(store.directory, "withheld") : undefined,
					// Only the raw suffix after the accepted projection is withholdable; the
					// model's own accepted context is respected. The boundary is tracked through
					// group-repair provenance, not by subtracting an unrepaired suffix length.
					protectBefore,
				});
				if (guarded.withheld.length > 0) {
					cleanup.inheritRepresentations(effectiveMessages, guarded.messages);
					effectiveMessages = guarded.messages;
					overflowNotice = overflowNoticeText(guarded, limit);
				}
			}
		}
		return { messages: effectiveMessages, overflowNotice, limit };
	}

	/**
	 * Activate a queued draft once, only at a verified context boundary. The draft is
	 * published to the mirror before runtime activation. Publication is predicated on
	 * the draft's own store generation and lease, and the lease is rechecked before the
	 * visible rename, so rejected/old-branch bytes never become visible.
	 */
	async function commitPendingDraft(ctx: ExtensionContext, rawMessages: LiveContextMessage[]): Promise<"none" | "committed" | "aborted" | "retry"> {
		if (!pendingDraft || !pendingDraft.queued || quarantined !== undefined) return "none";
		const draft = pendingDraft;
		if (!store) {
			pendingDraft = undefined;
			queueOutcomeNotice("Queued draft was discarded because the mirror store is unavailable.");
			return "aborted";
		}
		const activeStore = store;
		const phaseLeaf = ctx.sessionManager.getLeafId() ?? null;
		if (!isBranchContinuation(ctx, draft.leafId, phaseLeaf, "between-tools") || !draftLeaseValid(ctx, draft, activeStore, phaseLeaf)) {
			pendingDraft = undefined;
			queueOutcomeNotice("Queued draft was discarded because its lease changed.");
			return "aborted";
		}
		const projected = applyProjection(rawMessages, draft.checkpoint);
		if (!projected.valid) {
			pendingDraft = undefined;
			queueOutcomeNotice(`Queued draft was discarded: ${projected.reason}`);
			return "aborted";
		}
		// Learn from the provider's count of the previous request before estimating this one.
		if (editingMode === "clm") calibrator.observe(lastProviderReportedTokens(rawMessages));
		const prepared = prepareRequest(ctx, projected.messages, projected.suffix, true, undefined, draft.resolvedWarnings);
		const mirrorMessages = prepared.messages;
		const resume = annotations.find(note => note.purpose === "cleanup-resume" && !note.resolvedAt);
		const commitNotice = `[LIVE CONTEXT] Committed revision ${draft.generation} at the next context boundary.${draft.shape ? ` ${draft.shape}` : ""}${resume ? ` Resume: ${resume.futureAction}` : ""}`;
		const confirmation: LiveContextMessage = { role: "custom", customType: NOTICE_TYPE, content: commitNotice, display: false, timestamp: Date.now() };

		const { limit } = prepared;
		if (limit !== undefined) {
			const estimate = (messages: LiveContextMessage[], overflowNotice?: string) =>
				estimateRequestTokens(ctx, messages, overflowNotice ? [overflowNotice] : []) + noticeReserveFor(limit);
			const candidate = estimate([...withContinuity(ctx, mirrorMessages), confirmation], prepared.overflowNotice);
			if (candidate > limit) {
				// Reproject the active revision on this same ledger, including work that arrived
				// after the edit. A previous request's count can refer to a different suffix.
				const checkpoint = activeCheckpoint();
				const active = applyProjection(rawMessages, checkpoint);
				const baseline = active.valid ? prepareRequest(ctx, active.messages, active.suffix, Boolean(checkpoint)) : undefined;
				const before = baseline && estimate(withContinuity(ctx, baseline.messages), baseline.overflowNotice);
				if (before === undefined || candidate >= before) {
					pendingDraft = undefined;
					queueOutcomeNotice(`Queued draft exceeds the guard limit of ${limit} tokens (draft ${candidate}, active ${before ?? "unverified"}). Over-limit edits must reduce the estimated request size.`);
					return "aborted";
				}
			}
		}
		const editable = mirrorMessages.filter(message => !reminder(message));
		const snapshot = renderContextDocument(editable, {
			blockIdFor: cleanup.blockId,
			revision: draft.generation,
			protectedIndexes: new Set<number>(),
			lockedIndexes: lockedRepresentationIndexes(editable),
			documentSeed: `${ctx.sessionManager.getSessionId()}:${draft.checkpoint.sourceDigest}`,
		});
		try {
			await activeStore.write(snapshot.text, draft.storeGeneration, () => draftLeaseValid(ctx, draft, activeStore, phaseLeaf) && rawLedgerMatches(ctx, rawMessages));
		} catch (error) {
			if (activeStore.currentGeneration() === draft.storeGeneration &&
				draftLeaseValid(ctx, draft, activeStore, phaseLeaf, "between-tools") && deliveredLedger(ctx, rawMessages, phaseLeaf)) return "retry";
			pendingDraft = undefined;
			queueOutcomeNotice(`Queued draft publication failed: ${error instanceof Error ? error.message : String(error)}`);
			return "aborted";
		}
		// The await is a lease boundary: tree navigation, off/reset, store replacement, or a
		// newer draft can happen while publication is in flight. Recheck before activation.
		if (!draftLeaseValid(ctx, draft, activeStore, phaseLeaf) || !rawLedgerMatches(ctx, rawMessages)) {
			if (activeStore.currentGeneration() === draft.storeGeneration + 1 &&
				draftLeaseValid(ctx, draft, activeStore, phaseLeaf, "between-tools") && deliveredLedger(ctx, rawMessages, phaseLeaf)) {
				draft.storeGeneration = activeStore.currentGeneration();
				return "retry";
			}
			pendingDraft = undefined;
			queueOutcomeNotice("Queued draft was discarded because its lease changed during publication.");
			return "aborted";
		}
		const confirmations = [...(activeCheckpoint()?.clm?.confirmations ?? []), {
			afterEntryId: phaseLeaf,
			fallbackGap: mirrorMessages.length,
			message: confirmation,
		}];
		const checkpoint: ProjectionCheckpoint = { ...draft.checkpoint, clm: {
			compactionId: ctx.sessionManager.getBranch().slice().reverse().find(entry => entry.type === "compaction")?.id ?? null,
			confirmations, resolvedWarnings: draft.resolvedWarnings,
			warnings: cleanup.checkpointWarnings(draft.checkpoint.projectedMessages),
		} };
		if (!persistDurable({ version: 1, enabled: true, revision: draft.generation, checkpoint,
			lastOutcome: { kind: "applied", message: commitNotice, at: draft.createdAt,
				beforeEstimate: checkpoint.beforeEstimate, afterEstimate: checkpoint.afterEstimate, estimateUnit: "tokens" },
		}, ctx)) return "aborted";
		for (const ref of draft.resolvedWarnings) cleanup.resolved.add(ref);
		pendingDraft = undefined;
		runtimeActive = {
			revision: draft.generation,
			checkpoint,
			activatedAt: draft.createdAt,
			sessionId: draft.sessionId,
			lifecycleEpoch: draft.lifecycleEpoch,
			leafId: ctx.sessionManager.getLeafId() ?? null,
			policyEpoch: draft.policyEpoch,
			settingsDigest: draft.settingsDigest,
		};
		awaitObservationForRevision = draft.generation;
		lastBudgetReading = undefined;
		pendingNotice = stickyNotice = undefined;
		stickyNoticeRepeats = 0;
		return "committed";
	}

	/** One queue-validation path for both the tool and `/clm commit`. */
	async function queuePendingDraft(ctx: ExtensionContext): Promise<{ ok: boolean; message: string; details: Record<string, unknown> }> {
		if (!state.enabled) return { ok: false, message: "CLM is off; there is no live context to commit.", details: { queued: false } };
		const draft = pendingDraft;
		if (!draft) return { ok: false, message: "No accepted draft is pending; edit the mirror first.", details: { queued: false } };
		const activeStore = store;
		if (!activeStore) return { ok: false, message: "The mirror store is unavailable; commit is refused.", details: { queued: false } };
		const phaseLeaf = ctx.sessionManager.getLeafId() ?? null;
		if (!isBranchContinuation(ctx, draft.leafId, phaseLeaf, "between-tools") || !draftLeaseValid(ctx, draft, activeStore, phaseLeaf)) {
			pendingDraft = undefined;
			return { ok: false, message: "The draft's lease or base revision changed. Draft discarded. The next request restores the active mirror; reapply the edit there.", details: { queued: false } };
		}
		const expectedDigest = draft.renderedDigest ?? draft.acceptedMirrorDigest;
		let current: string | undefined;
		try {
			current = await activeStore.read();
		} catch (error) {
			return {
				ok: false,
				message: `The mirror could not be read: ${error instanceof Error ? error.message : String(error)}`,
				details: { queued: false },
			};
		}
		// The read awaits, so revalidate the exact draft, store, branch, lifecycle and policy
		// before mutating queue state.
		if (!draftLeaseValid(ctx, draft, activeStore, phaseLeaf, "between-tools") || pendingDraft !== draft) {
			return { ok: false, message: "The draft or its lease changed while checking the mirror; commit is refused.", details: { queued: false } };
		}
		if (current === undefined || textDigest(current) !== expectedDigest) {
			return {
				ok: false,
				message: "The mirror changed after its draft was accepted; commit is refused until the edit is accepted on a later turn.",
				details: { queued: false },
			};
		}
		if (draft.queued) {
			return { ok: true, message: `Draft revision ${draft.generation} is already queued.`, details: { queued: true, generation: draft.generation, baseRevision: draft.baseRevision } };
		}
		draft.queued = true;
		return { ok: true, message: `Draft revision ${draft.generation} is queued for the next verified context boundary.`, details: { queued: true, generation: draft.generation, baseRevision: draft.baseRevision } };
	}

	/** Fail closed to the verified ledger after a stale tree/ledger or aborted lease. */
	async function failClosedContext(ctx: ExtensionContext, message: string): Promise<{ messages: AgentMessage[] }> {
		pendingDraft = undefined;
		runtimeActive = undefined;
		turnBaseline = undefined;
		lastBudgetReading = undefined;
		currentContextView = undefined;
		const reset = resetProjectionState(state, message);
		persistDurable(reset, ctx);
		queueOutcomeNotice(message);
		ctx.ui.notify(`pi-clm: ${message}`, "error");
		const ledger = ledgerMessages(ctx);
		const visible = ledger ? cleanup.withoutResolved(selectContextVisibleMessages(ledger)) : [];
		const mirrorMessages = visible.filter(message => !reminder(message));
		if (store) {
			try {
				const snapshot = renderContextDocument(mirrorMessages, {
					revision: activeRevision(),
					protectedIndexes: new Set<number>(),
					lockedIndexes: lockedRepresentationIndexes(mirrorMessages),
					documentSeed: `${ctx.sessionManager.getSessionId()}:raw`,
				});
				await store.write(snapshot.text);
			} catch (error) {
				queueOutcomeNotice(`Mirror refresh failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const safe = [...visible, {
			role: "custom",
			customType: NOTICE_TYPE,
			content: message,
			display: false,
			timestamp: Date.now(),
		}];
		return { messages: asAgentMessages(safe) };
	}

	async function replaceStore(ctx: ExtensionContext): Promise<void> {
		await store?.cleanup().catch(() => undefined);
		store = undefined;
		try {
			// §11 limitation 5 workaround: PI_CLM_MIRROR_DIR points the mirror at a
			// directory the agent's tool backends can see (e.g. a mounted volume).
			const mirrorDir = process.env["PI_CLM_MIRROR_DIR"]?.trim() || undefined;
			store = await MirrorStore.create(ctx.sessionManager.getSessionId(), mirrorDir);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			pendingNotice = `[LIVE CONTEXT] Could not initialize the private mirror: ${message}`;
			ctx.ui.notify(pendingNotice, "error");
		}
	}

	function restore(ctx: ExtensionContext): void {
		lifecycleEpoch++;
		stickyNotice = undefined;
		stickyNoticeRepeats = 0;
		const branch = ctx.sessionManager.getBranch() as ContinuitySessionEntryLike[];
		state = reconstructLiveContextState(branch);
		const activeBranch = ctx.sessionManager.getBranch() as Array<{ id?: string; type?: string }>;
		let latestCompactionIndex = -1;
		for (let index = 0; index < activeBranch.length; index++) {
			if (activeBranch[index]?.type === "compaction") latestCompactionIndex = index;
		}
		if (latestCompactionIndex >= 0 && state.checkpoint) {
			const branchIndexById = new Map(activeBranch.map((entry, index) => [entry.id, index]));
			const covered = state.checkpoint.sourceEntries;
			// A native compaction can retain messages physically older than its own entry.
			// New commits name that baseline explicitly. Legacy checkpoints use ancestry.
			const predatesCompaction = state.checkpoint.clm
				? state.checkpoint.clm.compactionId !== activeBranch[latestCompactionIndex].id
				: !covered || covered.some(entry => (branchIndexById.get(entry.id) ?? -1) < latestCompactionIndex);
			if (predatesCompaction) state = resetProjectionState(state, "Projection predates the newest native compaction.");
		}
		checkpointHistory = reconstructLiveContextHistory(branch)
			.flatMap((snapshot) => snapshot.checkpoint ? [snapshot.checkpoint] : [])
			.filter((checkpoint, index, checkpoints) =>
				checkpoints.findIndex((candidate) => candidate.revision === checkpoint.revision) === index,
			)
			.sort((left, right) => left.revision - right.revision);
		annotations = reconstructLiveContextAnnotations(branch);
		warnedToolCalls.clear();
		freshReasoning = undefined;
		cleanup.restore(branch);
		for (const checkpoint of checkpointHistory) {
			for (const ref of checkpoint.clm?.resolvedWarnings ?? []) cleanup.resolved.add(ref);
		}
		if (state.checkpoint) cleanup.restoreCheckpoint(state.checkpoint);
		restoreSettings(branch);
		turnBaseline = undefined;
		pendingDraft = undefined;
		runtimeActive = undefined;
		currentContextView = undefined;
		observedUsage = undefined;
		awaitObservationForRevision = undefined;
		invalidationStreak = 0;
		compositionWarned = false;
		continuitySize.reset();
		budgetTracker.reset();
		lastBudgetReading = undefined;
		projectionReplaced = false;
		calibrator.reset();
		updateStatus(ctx);
	}

	function queueOutcomeNotice(message: string): void {
		pendingNotice = `[LIVE CONTEXT] ${message}`;
		// §11 limitation 3 fix: the outcome stays visible beyond one request so the
		// model can react to an edit's result; bounded, cleared on outcome change.
		stickyNotice = pendingNotice;
		stickyNoticeRepeats = STICKY_NOTICE_REPEATS;
	}

	/**
	 * The live branch as Pi sees it: stable entry ids plus the messages each entry currently
	 * contributes (a `context_edit` with a null replacement contributes none). Pi's tree
	 * navigation keeps these ids, which is what makes a compaction replayable across `/tree`.
	 */
	function branchEntries(ctx: ExtensionContext): BranchEntryLike[] | undefined {
		const manager = ctx.sessionManager as unknown as {
			buildContextEntries?: () => unknown[];
			buildSessionProjection?: () => {
				entries?: Array<{ sourceEntry?: { id?: unknown; type?: string }; messages?: unknown }>;
			};
		};
		try {
			// The host projection applies native context edits and compaction before the hook.
			if (typeof manager.buildSessionProjection === "function") {
				const entries = manager.buildSessionProjection().entries;
				if (!Array.isArray(entries)) return undefined;
				const refs: BranchEntryLike[] = [];
				for (const entry of entries) {
					const id = entry.sourceEntry?.id;
					if (typeof id !== "string" || !id || !Array.isArray(entry.messages)) return undefined;
					refs.push({ id, type: entry.sourceEntry?.type, messages: contextHookMessages(entry.messages as LiveContextMessage[]) });
				}
				return refs;
			}
			// Pi 0.85 exposes the compaction-aware entries without a projection method.
			const entries = manager.buildContextEntries?.();
			if (!Array.isArray(entries)) return undefined;
			const refs: BranchEntryLike[] = [];
			for (const entry of entries) {
				const id = (entry as { id?: unknown })?.id;
				if (typeof id !== "string" || !id) return undefined;
				const messages = sessionEntryToContextMessages(entry as never) as LiveContextMessage[];
				refs.push({ id, type: (entry as { type?: string }).type, messages: contextHookMessages(messages) });
			}
			return refs;
		} catch {
			return undefined;
		}
	}

	/**
	 * Verify the event-message ledger against the host session ledger. If a downstream
	 * handler rewrote the messages, provenance is unknown; fail closed with a sanitized
	 * projection instead of sending unverified raw event messages.
	 */
	function ledgerMessages(ctx: ExtensionContext): LiveContextMessage[] | undefined {
		const entries = branchEntries(ctx);
		if (!entries || entries.length === 0) return undefined;
		return entries.flatMap((entry) => entry.messages);
	}

	function rawLedgerMatches(ctx: ExtensionContext, rawMessages: LiveContextMessage[]): boolean {
		const ledger = ledgerMessages(ctx);
		if (ledger === undefined) return false;
		return digestMessages(ledger) === digestMessages(rawMessages);
	}

	/** Entry refs for the raw prefix a new checkpoint anchors to. */
	function coveredSourceEntries(ctx: ExtensionContext, rawMessages: LiveContextMessage[]): ProjectionSourceEntry[] | undefined {
		const branch = branchEntries(ctx);
		if (!branch) return undefined;
		const covered: ProjectionSourceEntry[] = [];
		let count = 0;
		for (const ref of toSourceEntryRefs(branch)) {
			if (count + ref.messageCount > rawMessages.length) break;
			covered.push(ref);
			count += ref.messageCount;
		}
		return covered.length > 0 ? covered : undefined;
	}

	function findHistoricalRecovery(rawMessages: LiveContextMessage[]): {
		target: ProjectionCheckpoint;
		recovery: Extract<ProjectionRecovery, { valid: true }>;
	} | undefined {
		if (
			activeCheckpoint() ||
			state.lastOutcome?.kind !== "reset" ||
			state.lastOutcome.message !== PROJECTION_PREFIX_MISMATCH_REASON
		) return undefined;

		for (const target of [...checkpointHistory].sort((left, right) => right.revision - left.revision)) {
			const recovery = recoverProjectionFromRetryErrors(rawMessages, target, checkpointHistory);
			if (recovery.valid && recovery.removedErrorCount > 0) return { target, recovery };
		}
		return undefined;
	}

	function rebaseRecoveredProjection(
		ctx: ExtensionContext,
		rawMessages: LiveContextMessage[],
		target: ProjectionCheckpoint,
		recovery: Extract<ProjectionRecovery, { valid: true }>,
	): void {
		const revision = activeRevision() + 1;
		const at = new Date().toISOString();
		const beforeTokens = estimateLiveContextTokens(selectContextVisibleMessages(rawMessages));
		const afterTokens = estimateLiveContextTokens(selectContextVisibleMessages(recovery.messages));
		const anchor = recovery.anchorRevision === undefined
			? "the session start"
			: `revision ${recovery.anchorRevision}`;
		const message =
			`Recovered projection revision ${target.revision} after resume by reconciling` +
			` ${recovery.removedErrorCount} persisted retry error response(s) after ${anchor};` +
			` rebased as revision ${revision}.`;
		const checkpoint = createProjectionCheckpoint({
			revision,
			sourceMessages: rawMessages,
			sourceEntries: coveredSourceEntries(ctx, rawMessages),
			projectedMessages: recovery.messages,
			beforeEstimate: beforeTokens,
			afterEstimate: afterTokens,
			estimateUnit: "tokens",
			createdAt: at,
		});
		if (editingMode === "clm") {
			// The original durable commit remains the recovery anchor on the next reload.
			if (target.clm) checkpoint.clm = { ...target.clm, warnings: cleanup.checkpointWarnings(checkpoint.projectedMessages) };
			runtimeActive = {
				revision,
				checkpoint,
				activatedAt: at,
				sessionId: ctx.sessionManager.getSessionId(),
				lifecycleEpoch,
				leafId: ctx.sessionManager.getLeafId() ?? null,
				policyEpoch,
				settingsDigest: policyDigest(),
			};
		} else {
			persist({
				version: 1,
				enabled: state.enabled,
				revision,
				checkpoint,
				lastOutcome: {
					kind: "applied",
					message,
					beforeEstimate: beforeTokens,
					afterEstimate: afterTokens,
					estimateUnit: "tokens",
					at,
				},
			});
		}
		awaitObservationForRevision = revision;
		queueOutcomeNotice(message);
	}

	function pressureNotice(ctx: ExtensionContext): string | undefined {
		const percent = ctx.getContextUsage?.()?.percent;
		const tier = pressure.observe(percent);
		if (tier === undefined || percent === null || percent === undefined) return undefined;
		return pressureNoticeText(percent, tier, store?.filePath);
	}

	/**
	 * CLM-mode reminder: absolute tokens against a configurable budget. The estimate covers
	 * the request about to be sent (system prompt + effective messages); the observed value is
	 * Pi's provider-reported size of the previous request. Both are reported, neither is
	 * relabelled as the other.
	 */
	function budgetNotice(
		ctx: ExtensionContext,
		rawMessages: LiveContextMessage[],
		modelEffectiveMessages: LiveContextMessage[],
		knownNotices: readonly string[],
	): string | undefined {
		const resolved = resolveBudget(budgetPolicy, ctx.model?.contextWindow);
		if (!resolved) {
			lastBudgetReading = undefined;
			return undefined;
		}
		const observed = lastProviderReportedTokens(rawMessages);
		// An observation is stale when the request it measured was answered inside the raw
		// prefix the active revision replaced: that context no longer exists. Deriving this
		// from positions (not from in-memory flags) keeps it correct after resume and /tree.
		const observedStale =
			observed !== undefined && activeCheckpoint() !== undefined && observed.index < activeCheckpoint()!.sourceMessageCount;
		const reading: BudgetReading = {
			...resolved,
			estimated: estimateRequestTokens(ctx, modelEffectiveMessages, knownNotices),
			estimateExcludes: "tool schemas and provider framing",
			calibration: calibrator.factor,
			observed: observed?.tokens,
			observedStale,
		};
		lastBudgetReading = reading;
		projectionReplaced = false;
		const tier = budgetTracker.observe(reading, budgetTiers(budgetPolicy, reading.budget, reading.reserve));
		if (!tier) return undefined;
		return budgetNoticeText(reading, tier, store?.filePath);
	}

	function continuitySizeNotice(messages: LiveContextMessage[]): string | undefined {
		const tokens = estimateLiveContextTokens(messages.filter(message => message.customType === CONTINUITY_MESSAGE_TYPE));
		if (!continuitySize.observe(tokens)) return undefined;
		return (
			`[LIVE CONTEXT] Active pin/continuity annotations add about ${tokens} estimated tokens` +
			` to every model call (warning threshold ${CONTINUITY_SIZE_WARNING_TOKENS}) and sit outside` +
			" projection shrink accounting. Resolve completed annotations and prefer archive for recall-only sources."
		);
	}

	function replaceAnnotation(annotation: LiveContextAnnotation): void {
		pi.appendEntry(LIVE_CONTEXT_ANNOTATION, annotation);
		const index = annotations.findIndex((candidate) => candidate.id === annotation.id);
		if (index < 0) annotations = [...annotations, annotation];
		else annotations = annotations.map((candidate, candidateIndex) =>
			candidateIndex === index ? annotation : candidate,
		);
	}

	function withContinuity(ctx: ExtensionContext, messages: LiveContextMessage[]): LiveContextMessage[] {
		const confirmations = activeCheckpoint()?.clm?.confirmations;
		return annotations.length || confirmations?.length
			? projectContinuity(ctx.sessionManager.getBranch(), messages, confirmations)
			: messages;
	}

	pi.on("resources_discover", () => ({
		// One editing strategy per arm: the conservative skill mandates shrink and surgical
		// revisions; the CLM skill teaches the in-place tidy pass. Loading both would mix them.
		skillPaths: [join(EXTENSION_DIR, "skills", editingMode === "clm" ? "clm-live-context" : "live-context")],
	}));

	pi.registerTool({
		name: "live_context_annotate",
		label: "Live Context Annotate",
		description:
			"Create, resolve, or list branch-local continuity annotations. Create uses a current mirror block ID or active Pi entry ID. pin keeps a bounded exact textual source visible; continuity keeps a durable reason/next-action pointer; archive is recall-only.",
		promptSnippet: "Create, resolve, or list durable annotations for exact context sources",
		promptGuidelines: [
			"Use live_context_annotate before compacting an exact source that future work must preserve; choose pin only when its exact text must remain visible, continuity for a visible obligation and recall pointer, or archive for recall-only provenance.",
			"An annotation call never justifies broad compression: trim the blocks that made the source redundant and leave the rest of the mirror untouched.",
		],
		parameters: AnnotationParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const branch = ctx.sessionManager.getBranch() as ContinuitySessionEntryLike[];
			annotations = reconstructLiveContextAnnotations(branch);
			if (params.action === "list") {
				const display = annotations.slice(-50);
				const lines = display.map((annotation) => {
					const status = annotation.resolvedAt ? `resolved ${annotation.resolvedAt}` : "active";
					return `[${annotation.id}] ${annotation.retention} · ${status} · ${annotation.title}\n  source ${annotation.source.entryId} · next: ${annotation.futureAction}`;
				});
				if (annotations.length > display.length) lines.unshift(`${annotations.length - display.length} older annotations omitted.`);
				return {
					content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No live-context annotations on this branch." }],
					details: { annotations: display, total: annotations.length },
				};
			}

			if (params.action === "resolve") {
				const id = requiredToolText(params.id, "id");
				const existing = annotations.find((annotation) => annotation.id === id);
				if (!existing) throw new Error(`Annotation ${id} is not available on the active branch.`);
				if (existing.resolvedAt) throw new Error(`Annotation ${id} is already resolved.`);
				const resolved = resolveAnnotation(existing, params.resolution?.replace(/\s+/g, " ").trim());
				replaceAnnotation(resolved);
				return {
					content: [{ type: "text", text: `Resolved ${resolved.id}: ${resolved.title}` }],
					details: { annotation: resolved },
				};
			}

			const sourceInput = requiredToolText(params.source, "source");
			const title = requiredToolText(params.title, "title");
			const reason = requiredToolText(params.reason, "reason");
			const futureAction = requiredToolText(params.futureAction, "futureAction");
			const retention = params.retention as LiveContextRetention | undefined;
			if (!retention) throw new Error("retention is required.");
			if (params.purpose === "cleanup-resume") {
				if (retention !== "continuity") throw new Error("A cleanup-resume note uses continuity retention.");
				const existing = annotations.find(note => note.purpose === params.purpose && !note.resolvedAt);
				if (existing) return {
					content: [{ type: "text", text: `Reuse cleanup resume note ${existing.id}: ${existing.futureAction}` }],
					details: { annotation: existing },
				};
			}

			let sourceEntry = findEntryById(branch, sourceInput);
			let sourceMessage = messageFromSessionEntry(sourceEntry);
			if (!sourceMessage) {
				const block = turnBaseline?.snapshot.blocks.find((candidate) => candidate.id === sourceInput);
				if (!block) {
					throw new Error(
						`Source ${sourceInput} is neither an active-branch Pi entry nor a block in the current live-context mirror.`,
					);
				}
				sourceMessage = block.source;
				sourceEntry = findSourceEntry(branch, sourceMessage);
			}
			if (!sourceEntry || typeof sourceEntry.id !== "string" || !sourceMessage) {
				throw new Error("The selected mirror block does not map to a durable Pi session entry.");
			}
			if (retention === "pin") {
				const sourceTokens = estimateLiveContextTokens([sourceMessage]);
				if (sourceTokens > MAX_PIN_SOURCE_TOKENS) {
					throw new Error(
						`The source is about ${sourceTokens} tokens; pin is limited to ${MAX_PIN_SOURCE_TOKENS}. Use continuity or archive instead.`,
					);
				}
			}
			const annotation = createAnnotation({
				existingIds: annotations.map((candidate) => candidate.id),
				source: {
					sessionId: ctx.sessionManager.getSessionId(),
					entryId: sourceEntry.id,
					revision: activeRevision(),
					contentHash: sourceContentHash(sourceMessage),
					role: sourceMessage.role,
				},
				title,
				reason,
				futureAction,
				retention, purpose: params.purpose,
			});
			replaceAnnotation(annotation);
			return {
				content: [{
					type: "text",
					text: `Created ${annotation.retention} annotation ${annotation.id} for ${annotation.source.role} entry ${annotation.source.entryId}.`,
				}],
				details: { annotation },
			};
		},
	});

	pi.registerTool({
		name: "live_context_recall",
		label: "Live Context Recall",
		description: `Recall the exact textual source for a branch-local annotation by ID. Output is bounded to ${MIN_RECALL_TOKENS}-${MAX_RECALL_TOKENS} estimated tokens (default ${DEFAULT_RECALL_TOKENS}) and validated against the durable Pi entry's content hash.`,
		promptSnippet: "Recall a bounded exact source from a durable live-context annotation",
		promptGuidelines: [
			"Use live_context_recall only when an active continuity pointer or archived source is needed; request the smallest useful maxTokens bound.",
		],
		parameters: RecallParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const branchAnnotations = reconstructLiveContextAnnotations(
				ctx.sessionManager.getBranch() as ContinuitySessionEntryLike[],
			);
			const annotation = branchAnnotations.find((candidate) => candidate.id === params.id);
			if (!annotation) throw new Error(`Annotation ${params.id} is not available on the active branch.`);
			const entries = ctx.sessionManager.getEntries() as ContinuitySessionEntryLike[];
			const entry = findEntryById(entries, annotation.source.entryId);
			const source = validateAnnotationSource(annotation, entry);
			const recalled = formatRecall({
				annotation,
				source,
				maxTokens: params.maxTokens ?? DEFAULT_RECALL_TOKENS,
				estimateTokens: estimateTextTokens,
			});
			return {
				content: [{ type: "text", text: recalled.text }],
				details: {
					annotationId: annotation.id,
					source: annotation.source,
					truncated: recalled.truncated,
					totalTokens: recalled.totalTokens,
					returnedTokens: recalled.returnedTokens,
				},
			};
		},
	});

	if (editingMode === "clm") {
	const CommitParameters = Type.Object({});
	pi.registerTool({
		name: "live_context_commit",
		label: "Live Context Commit",
		description: "Queue the current accepted draft for activation at the next verified context boundary. It does not commit synchronously.",
		promptSnippet: "Queue the accepted context draft for the next request",
		promptGuidelines: [
			"Use live_context_commit after editing the mirror; the commit is queued, not activated immediately.",
		],
		parameters: CommitParameters,
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			const queued = await queuePendingDraft(_ctx);
			return {
				content: [{ type: "text", text: queued.message }],
				details: queued.details,
			};
		},
	});

	}

	pi.registerCommand(commandName, {
		description:
			editingMode === "clm"
				? "Open the CLM panel (overview · input · edits · settings); or status, config [<setting> <value> | reset], on, off, reset, path"
				: "Inspect or control live context: status, on, off, reset, path",
		getArgumentCompletions(prefix: string) {
			const words = editingMode === "clm"
				? [
					...CLM_VIEW_TABS,
					"status",
					"config",
					...CLM_SETTING_COMMAND_KEYS.map((key) => `config ${key}`),
					"config reset",
					"on",
					"off",
					"reset",
					"path",
				]
				: ["status", "on", "off", "reset", "path"];
			return words
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => handleCommand(args, ctx),
	});

	if (editingMode === "clm") {
		for (const mode of ["tidy", "compact"] as const) {
			pi.registerCommand(`${commandName}-${mode}`, {
				description: mode === "tidy"
					? "Ask the model to trim spent blocks in place. Add instructions about what to keep."
					: "Ask the model to aggressively compact its live context. Add a size target or instructions about what to keep.",
				handler: (args, ctx) => editContextCommand(mode, args, ctx),
			});
		}
	}

	async function editContextCommand(mode: "tidy" | "compact", args: string, ctx: ExtensionCommandContext): Promise<void> {
		const command = `/${commandName}-${mode}`;
		if (pendingCommand) {
			ctx.ui.notify(`${pendingCommand} is already waiting for the current run to finish.`, "info");
			return;
		}
		let template: string;
		try {
			template = mode === "compact" ? DEFAULT_COMPACT_PROMPT : loadTidyPrompt(settings.tidyPrompt);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			return;
		}
		pendingCommand = command;
		try {
			// Measure once the agent is idle, so the size in the prompt is the one the model sees.
			if (!ctx.isIdle()) ctx.ui.notify(`The model will ${mode} its context when the current run finishes.`, "info");
			const epoch = lifecycleEpoch;
			await ctx.waitForIdle();
			// A branch switch, reset, reload or /clm off while waiting: that is a different context.
			if (epoch !== lifecycleEpoch) {
				ctx.ui.notify(`The live context changed while ${command} was waiting, so nothing was sent. Run it again if you still want it.`, "warning");
				return;
			}
			const activeStore = store;
			if (!state.enabled || !activeStore) {
				ctx.ui.notify(
					!state.enabled
						? "CLM is off, so there is no live context to compact. Turn it on with /clm on."
						: "The live-context mirror is unavailable, so the model cannot edit its context.",
					"warning",
				);
				return;
			}
			const { next, observed, budget } = sizeFigures(ctx);
			// No usable measurement (e.g. just after resume): estimate the context that would be sent.
			const effective = next === undefined && observed === undefined ? contextSnapshot(ctx).effectiveMessages : undefined;
			if (effective?.length === 0) {
				ctx.ui.notify(`Nothing to ${mode} yet: the context is empty.`, "warning");
				return;
			}
			const current = next ?? observed ?? estimateRequestTokens(ctx, effective ?? []);
			const prompt = buildTidyPrompt(template, { mirror: activeStore.filePath, current, budget, instructions: args });
			try {
				pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			} catch (error) {
				ctx.ui.notify(`${command} was not sent: ${error instanceof Error ? error.message : String(error)}`, "warning");
				return;
			}
			ctx.ui.notify(`Asked the model to ${mode} its context (now about ${formatTokens(current)} tokens).`, "info");
		} finally {
			pendingCommand = undefined;
		}
	}

	/**
	 * The exact context-hook snapshot when there is one: checkpoints anchor to that message
	 * space, which may differ from the raw session after earlier context handlers. Before
	 * the hook has run (e.g. just after resume), reconstruct it from the session.
	 */
	function contextSnapshot(ctx: ExtensionContext): CurrentContextView & { rawMessages: LiveContextMessage[] } {
		const captured = currentContextView;
		if (captured?.rawMessages) return { ...captured, rawMessages: captured.rawMessages };
		const entries = branchEntries(ctx);
		const sessionRawMessages = entries?.length ? entries.flatMap(entry => entry.messages) : contextHookMessages(asLiveMessages(
			buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages,
		));
		if (entries && editingMode === "clm") cleanup.bind(sessionRawMessages, entries, observationCap.mode === "warn" ? observationCap.maxCharacters : undefined);
		const sessionProjection = state.enabled ? applyProjection(sessionRawMessages, activeCheckpoint()) : undefined;
		const visibleRaw = selectContextVisibleMessages(sessionRawMessages);
		const effective = cleanup.visible(selectContextVisibleMessages(
			sessionProjection?.valid ? sessionProjection.messages : sessionRawMessages,
		));
		const suffix = sessionProjection?.valid
			? selectContextVisibleMessages(sessionProjection.suffix)
			: [];
		const rawTokens = estimateLiveContextTokens(visibleRaw);
		const modelEffective = withContinuity(ctx, effective);
		return {
			rawMessageCount: sessionRawMessages.length,
			rawMessages: [...sessionRawMessages],
			effectiveMessages: [...modelEffective],
			suffixMessageCount: suffix.length,
			rawTokens,
			effectiveTokens: sameMessageSequence(visibleRaw, modelEffective)
				? rawTokens
				: estimateLiveContextTokens(modelEffective),
			capturedAt: new Date().toISOString(),
		};
	}

	/** Open the panel (CLM) or viewer (conservative) on `tab`; outside the TUI, print that page. */
	async function openViewer(args: string, ctx: ExtensionCommandContext): Promise<void> {
		if (editingMode === "clm" && args.trim() === "settings" && contextMode(ctx) !== "tui") {
			ctx.ui.notify(settingsText(ctx), "info");
			return;
		}
		const current = contextSnapshot(ctx);
		const rawMessages = current.rawMessages;
		const branch = ctx.sessionManager.getBranch();
		const lastMessageTimestamp = [...branch]
			.reverse()
			.find((entry) => entry.type === "message")?.timestamp;
		const model = buildLiveContextViewModel({
			state,
			entries: branch,
			snapshotStale: Boolean(
				typeof lastMessageTimestamp === "string" && lastMessageTimestamp > current.capturedAt,
			),
			tree: ctx.sessionManager.getTree(),
			leafId: ctx.sessionManager.getLeafId(),
			mirrorPath: store?.filePath,
			current,
			rawMessages,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
			mode: contextMode(ctx),
			...(editingMode === "clm"
				? { budget: resolveBudget(budgetPolicy, ctx.model?.contextWindow)?.budget }
				: {}),
		});
		await showLiveContextViewer(
			ctx,
			model,
			args,
			editingMode === "clm"
				? { tabs: CLM_VIEW_TABS, commandName, settings: settingsController(ctx) }
				: { commandName: `${commandName}-view` },
		);
	}

	// CLM mode has one entry point: `/clm` opens the panel. Conservative mode keeps its viewer command.
	if (editingMode !== "clm") {
		pi.registerCommand(`${commandName}-view`, {
			description: "Open the live-context projection viewer",
			getArgumentCompletions(prefix: string) {
				return LIVE_CONTEXT_VIEW_TABS
					.filter((value) => value.startsWith(prefix))
					.map((value) => ({ value, label: value }));
			},
			handler: async (args, ctx) => openViewer(args, ctx),
		});
	}

	async function configCommand(words: string[], ctx: ExtensionCommandContext): Promise<void> {
		const [key, ...valueWords] = words;
		if (!key) {
			await openViewer("settings", ctx);
			return;
		}
		if (key.toLowerCase() === "reset") {
			try {
				resetSettings(ctx);
				ctx.ui.notify("CLM settings reset to the defaults.", "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			}
			return;
		}
		const descriptor = settingDescriptor(key);
		if (!descriptor) {
			ctx.ui.notify(`Unknown setting "${key}". Settings: ${CLM_SETTING_COMMAND_KEYS.join(", ")}.`, "warning");
			return;
		}
		if (valueWords.length === 0) {
			ctx.ui.notify(
				`${descriptor.label}: ${descriptor.format(settings, { modelWindow: ctx.model?.contextWindow })} — ${descriptor.description}`,
				"info",
			);
			return;
		}
		try {
			ctx.ui.notify(`CLM ${changeSetting(key, valueWords.join(" "), ctx)}.`, "info");
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
		}
	}

	async function handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
		await ctx.waitForIdle();
		const words = args.trim().split(/\s+/).filter(Boolean);
		if (editingMode === "clm") {
			// Values keep their case (steering paths); actions and setting names do not.
			const [first = "", ...rest] = words;
			const verb = first.toLowerCase();
			if (verb === "" || (CLM_VIEW_TABS as readonly string[]).includes(verb)) {
				await openViewer(verb || "overview", ctx);
				return;
			}
			if (verb === "status") {
				ctx.ui.notify(shortStatus(ctx), "info");
				return;
			}
			if (verb === "config") {
				await configCommand(rest, ctx);
				return;
			}
			if (verb === "budget") {
				await configCommand(["budget", ...rest], ctx);
				return;
			}
		}
		const [actionWord = "status", ...rest] = words.map((word) => word.toLowerCase());
		const action = actionWord;
		switch (action) {
			case "status": {
				// Conservative mode; CLM mode answers `/clm status` above.
				const active = activeContinuityAnnotations(annotations).length;
				const archived = annotations.filter(
					(annotation) => annotation.retention === "archive" && annotation.resolvedAt === undefined,
				).length;
				ctx.ui.notify(
					`${statusDetails(state, store?.filePath, observedUsage, currentContextView)}\nannotations: ${active} active continuity/pin · ${archived} active archive · ${annotations.length} total`,
					"info",
				);
				return;
			}
			case "path":
				ctx.ui.notify(store?.filePath ?? "Live-context mirror is unavailable.", store ? "info" : "warning");
				return;
			case "on":
				if (!persistOutcomeDurable({
					...state,
					enabled: true,
					revision: state.revision + 1,
					checkpoint: undefined,
					event: { kind: "enabled", at: new Date().toISOString() },
				}, ctx)) return;
				updateStatus(ctx);
				ctx.ui.notify("Live context enabled.", "info");
				return;
			case "off":
				if (!persistOutcomeDurable({
					...state,
					enabled: false,
					revision: state.revision + 1,
					checkpoint: undefined,
					event: { kind: "disabled", at: new Date().toISOString() },
				}, ctx)) return;
				lifecycleEpoch++;
				turnBaseline = undefined;
				pendingDraft = undefined;
				runtimeActive = undefined;
				currentContextView = undefined;
				updateStatus(ctx);
				stickyNotice = undefined;
				stickyNoticeRepeats = 0;
				ctx.ui.notify("Live context disabled. Raw Pi context will be used.", "info");
				return;
			case "reset":
				if (!persistDurable(resetProjectionState(state, "Projection reset by user."), ctx)) return;
				lifecycleEpoch++;
				turnBaseline = undefined;
				pendingDraft = undefined;
				runtimeActive = undefined;
				currentContextView = undefined;
				lastBudgetReading = undefined;
				projectionReplaced = true;
				updateStatus(ctx);
				stickyNotice = undefined;
				stickyNoticeRepeats = 0;
				ctx.ui.notify("Live-context projection reset. Raw Pi context will be used.", "info");
				return;
			case "commit":
				if (editingMode !== "clm") { ctx.ui.notify("Commit is CLM mode only.", "warning"); return; }
				{
					const queued = await queuePendingDraft(ctx);
					ctx.ui.notify(queued.message, queued.ok ? "info" : "warning");
				}
				return;
			default:
				break;
		}
		ctx.ui.notify(
			editingMode === "clm"
				? `Usage: /${commandName} [${CLM_VIEW_TABS.join("|")}|status|config [<setting> <value>|reset]|on|off|reset|commit|path]`
				: `Usage: /${commandName} [status|on|off|reset|path]`,
			"warning",
		);
	}

	pi.on("session_start", async (event, ctx) => {
		verificationContext = ctx;
		subagentsAdapter ??= attachSubagentsAdapter(process.env, (message) => {
			ctx?.ui?.notify?.(`[LIVE CONTEXT] ${message}`, "warning");
		});
		await subagentsAdapter.register({ sessionId: ctx?.sessionManager?.getSessionId?.() }).catch(() => undefined);
		// Live-smoke diagnostic (opt-in via PI_CLM_SMOKE_MARKER): records each pi
		// session that CLM-initialized (parent and spawned children), for the
		// coexistence smoke script in scripts/live-coexistence-smoke.sh.
		const smokeMarker = process.env["PI_CLM_SMOKE_MARKER"]?.trim();
		if (smokeMarker) {
			try {
				const { appendFileSync } = await import("node:fs");
				appendFileSync(smokeMarker, `${new Date().toISOString()} session ${ctx?.sessionManager?.getSessionId?.() ?? "?"}\n`);
			} catch {
				// diagnostics only
			}
		}
		quarantined = undefined;
		pressure.reset();
		budgetTracker.reset();
		mirrorMutationSeen = false;
		restore(ctx);
		if (settingsWarning) ctx.ui.notify(`pi-clm: ${settingsWarning}`, "warning");
		if (steeringError) ctx.ui.notify(`pi-clm: steering document not loaded: ${steeringError}`, "warning");
		await replaceStore(ctx);
		updateStatus(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		if (!state.enabled || !store) return;
		const helper = join(EXTENSION_DIR, "skills", "clm-live-context", "scripts", "clm-tidy.py");
		const sections = [event.systemPrompt, systemGuidance(store.filePath, editingMode, helper)];
		if (steering) sections.push(steeringPromptSection(steering));
		return { systemPrompt: sections.join("\n\n") };
	});

	pi.on("context", (event, ctx) => renderContext(ctx, asLiveMessages(event.messages)));

	async function renderContext(ctx: ExtensionContext, rawMessages: LiveContextMessage[]): Promise<{ messages: AgentMessage[] } | undefined> {
		verificationContext = ctx;
		if (!state.enabled) {
			turnBaseline = undefined;
			pendingDraft = undefined;
			runtimeActive = undefined;
			continuitySize.observe(0);
			const visible = cleanup.withoutResolved(rawMessages);
			return visible.length === rawMessages.length ? undefined : { messages: asAgentMessages(visible) };
		}
		if (!store) {
			turnBaseline = undefined;
			pendingDraft = undefined;
			runtimeActive = undefined;
			const output = withContinuity(ctx, cleanup.withoutResolved(rawMessages));
			const sizeNotice = continuitySizeNotice(output);
			if (sizeNotice) {
				output.push({
					role: "custom",
					customType: NOTICE_TYPE,
					content: sizeNotice,
					display: false,
					timestamp: Date.now(),
				});
			}
			return { messages: asAgentMessages(output) };
		}

		if (!rawLedgerMatches(ctx, rawMessages)) {
			pendingDraft = undefined;
			runtimeActive = undefined;
			turnBaseline = undefined;
			lastBudgetReading = undefined;
			currentContextView = undefined;
			const message = "Raw event messages do not match the verified session ledger; provenance is unknown, so unverified origins were withheld and the staged commit was discarded.";
			// Use only the verified ledger. No role-based filter is safe: an upstream rewrite
			// can promote a tool result into user/assistant/custom content.
			return await failClosedContext(ctx, message);
		}

		// Activate any accepted draft at this verified context boundary before rendering.
		if (editingMode === "clm") cleanup.bind(rawMessages, branchEntries(ctx) ?? [], observationCap.mode === "warn" ? observationCap.maxCharacters : undefined);
		const initialLeaf = ctx.sessionManager.getLeafId() ?? null;
		const initialStore = store;
		const initialEpoch = lifecycleEpoch;
		const initialPolicy = policyEpoch;
		const initialSession = ctx.sessionManager.getSessionId();
		function refreshOrRecover(leaf: string | null, reason: string) {
			if (store === initialStore && lifecycleEpoch === initialEpoch && policyEpoch === initialPolicy &&
				state.enabled && ctx.sessionManager.getSessionId() === initialSession) {
				const fresh = deliveredLedger(ctx, rawMessages, leaf);
				if (fresh) return renderContext(ctx, fresh);
			}
			return failClosedContext(ctx, reason);
		}
		const commitResult = await commitPendingDraft(ctx, rawMessages);
		if (quarantined !== undefined) {
			pendingDraft = undefined;
			runtimeActive = undefined;
			turnBaseline = undefined;
			lastBudgetReading = undefined;
			currentContextView = undefined;
			const message = `Durable CLM state is quarantined; the unverified runtime projection is not used. ${quarantined}`;
			queueOutcomeNotice(message);
			ctx.ui.notify(`pi-clm: ${message}`, "error");
			const ledger = ledgerMessages(ctx);
			const safe = ledger ? cleanup.withoutResolved(selectContextVisibleMessages(ledger)) : [];
			safe.push({
				role: "custom",
				customType: NOTICE_TYPE,
				content: message,
				display: false,
				timestamp: Date.now(),
			});
			return { messages: asAgentMessages(safe) };
		}

		// The await is a lease boundary. If tree navigation or store replacement changed the
		// verified ledger, do not continue with the pre-await raw event messages.
		if (commitResult === "retry" || !rawLedgerMatches(ctx, rawMessages)) {
			return await refreshOrRecover(
				commitResult === "committed" && runtimeActive ? runtimeActive.leafId : initialLeaf,
				`The verified session ledger changed during draft ${commitResult === "committed" ? "publication" : "commit"}; the pre-await context was discarded.`,
			);
		}
		const renderStore = store;
		const renderEpoch = lifecycleEpoch;
		const renderSessionId = ctx.sessionManager.getSessionId();
		let renderLeafId = ctx.sessionManager.getLeafId() ?? null;
		const renderPolicyEpoch = policyEpoch;
		const renderSettingsDigest = policyDigest();
		const renderLeaseValid = (): boolean => renderStore === store &&
			state.enabled &&
			lifecycleEpoch === renderEpoch &&
			ctx.sessionManager.getSessionId() === renderSessionId &&
			isBranchContinuation(ctx, renderLeafId, ctx.sessionManager.getLeafId() ?? null, "publishing") &&
			policyEpoch === renderPolicyEpoch &&
			policyDigest() === renderSettingsDigest &&
			rawLedgerMatches(ctx, rawMessages);

		let effectiveMessages = rawMessages;
		let suffixMessages: LiveContextMessage[] = [];
		let projection = applyProjection(rawMessages, activeCheckpoint());
		let recovered = false;
		let reanchored: Extract<ProjectionReanchoring, { valid: true }> | undefined;

		if (!projection.valid && activeCheckpoint()) {
			const target = activeCheckpoint()!;
			// Pi's `/tree` undo changes the raw prefix without changing entry identity, so a
			// prefix mismatch is not evidence that the managed compaction is stale. Replay the
			// checkpoint onto the live branch first; the positional digest stays as the fast path.
			const branch = branchEntries(ctx);
			const replay = branch && branch.length > 0
				? reanchorProjection(branch, target)
				: { valid: false as const, reason: PROJECTION_NO_ENTRY_IDENTITY_REASON };
			if (replay.valid) {
				reanchored = replay;
				projection = { valid: true, messages: replay.messages, suffix: replay.suffix };
			} else {
				const recovery = recoverProjectionFromRetryErrors(rawMessages, target, checkpointHistory);
				if (recovery.valid) {
					rebaseRecoveredProjection(ctx, rawMessages, target, recovery);
					projection = recovery;
					recovered = true;
				}
			}
		} else if (!activeCheckpoint()) {
			const historical = findHistoricalRecovery(rawMessages);
			if (historical) {
				rebaseRecoveredProjection(ctx, rawMessages, historical.target, historical.recovery);
				projection = historical.recovery;
				recovered = true;
			}
		}

		if (reanchored && activeCheckpoint()) {
			const target = activeCheckpoint()!;
			const rebased = createProjectionCheckpoint({
				revision: activeRevision() + 1,
				sourceMessages: rawMessages,
				sourceEntries: coveredSourceEntries(ctx, rawMessages),
				projectedMessages: reanchored.messages,
				beforeEstimate: estimateLiveContextTokens(selectContextVisibleMessages(rawMessages)),
				afterEstimate: estimateLiveContextTokens(selectContextVisibleMessages(reanchored.messages)),
				estimateUnit: "tokens",
			});
			const details = [
				reanchored.deletedEntryIds.length > 0
					? `dropped ${reanchored.deletedEntryIds.length} undone session entr${reanchored.deletedEntryIds.length === 1 ? "y" : "ies"}`
					: "",
				reanchored.replacedEntryIds.length > 0
					? `sent raw content for ${reanchored.replacedEntryIds.length} rewritten session entr${reanchored.replacedEntryIds.length === 1 ? "y" : "ies"}`
					: "",
			].filter(Boolean);
			const message =
				`Re-anchored projection revision ${target.revision} onto the current branch` +
				(details.length > 0 ? `; ${details.join(" and ")}` : "") +
				` as revision ${rebased.revision}.`;
			if (editingMode === "clm") {
				if (target.clm) rebased.clm = { ...target.clm, warnings: cleanup.checkpointWarnings(rebased.projectedMessages) };
				runtimeActive = {
					revision: rebased.revision,
					checkpoint: rebased,
					activatedAt: rebased.createdAt,
					sessionId: ctx.sessionManager.getSessionId(),
					lifecycleEpoch,
					leafId: ctx.sessionManager.getLeafId() ?? null,
					policyEpoch,
					settingsDigest: policyDigest(),
				};
			} else {
				persist({
					version: 1,
					enabled: state.enabled,
					revision: rebased.revision,
					checkpoint: rebased,
					lastOutcome: {
						kind: "applied",
						message,
						beforeEstimate: rebased.beforeEstimate,
						afterEstimate: rebased.afterEstimate,
						estimateUnit: "tokens",
						at: rebased.createdAt,
					},
				});
			}
			awaitObservationForRevision = rebased.revision;
			if (reanchored.replacedEntryIds.length > 0) {
				ctx.ui.notify(
					`pi-clm: the live context could not be re-anchored exactly: session entries` +
					` ${reanchored.replacedEntryIds.join(", ")} changed in place, so their raw content was sent instead` +
					" of the compacted version.",
					"warning",
				);
			}
			queueOutcomeNotice(message);
		}

		if (projection.valid) {
			effectiveMessages = projection.messages;
			suffixMessages = projection.suffix;
			if (activeCheckpoint() || recovered) {
				invalidationStreak = 0;
				compositionWarned = false;
			}
		} else {
			invalidationStreak += 1;
			runtimeActive = undefined;
			pendingDraft = undefined;
			if (!persistDurable(resetProjectionState(state, projection.reason), ctx)) {
				const ledger = ledgerMessages(ctx);
				const safe = ledger ? cleanup.withoutResolved(selectContextVisibleMessages(ledger)) : [];
				safe.push({
					role: "custom",
					customType: NOTICE_TYPE,
					content: `Durable reset failed; using only the verified ledger. ${quarantined ?? ""}`,
					display: false,
					timestamp: Date.now(),
				});
				return { messages: asAgentMessages(safe) };
			}
			// The meter must follow the history that is actually sent: a reading taken from the
			// dropped projection would keep quoting a context that no longer exists.
			lastBudgetReading = undefined;
			currentContextView = undefined;
			observedUsage = undefined;
			calibrator.reset();
			ctx.ui.notify(
				`pi-clm: compaction could not be re-anchored onto this branch (${projection.reason})` +
					` and was discarded, so the raw context (${rawMessages.length} messages) will be sent.` +
					" Re-run /clm-tidy before continuing.",
				"error",
			);
			let notice = `Discarded a stale projection: ${projection.reason}`;
			if (invalidationStreak >= 2) {
				notice +=
					" Consecutive projections were invalidated before use, so further mirror edits" +
					" will keep being discarded until the raw context prefix is stable again.";
				if (!compositionWarned) {
					compositionWarned = true;
					ctx.ui.notify(compositionWarningText(), "warning");
				}
			}
			queueOutcomeNotice(notice);
		}
		// Re-anchoring (conservative mode) and projection reset append CLM's own durable
		// state entry, which legitimately changes Pi's current leaf. Recapture the lease
		// after those writes so the late mirror publication is not mistaken for an
		// external tree move.
		renderLeafId = ctx.sessionManager.getLeafId() ?? null;

		const visibleRawMessages = selectContextVisibleMessages(rawMessages);
		if (editingMode === "clm") calibrator.observe(lastProviderReportedTokens(rawMessages));
		const prepared = prepareRequest(ctx, effectiveMessages, suffixMessages, Boolean(activeCheckpoint()), pendingNotice);
		effectiveMessages = prepared.messages;
		pendingOverflowNotice = prepared.overflowNotice;
		const visibleSuffixMessages = selectContextVisibleMessages(suffixMessages);
		const rawTokens = estimateLiveContextTokens(visibleRawMessages);
		const projectionTokens = sameMessageSequence(visibleRawMessages, effectiveMessages)
			? rawTokens
			: estimateLiveContextTokens(effectiveMessages);
		const modelEffectiveMessages = withContinuity(ctx, effectiveMessages);
		currentContextView = {
			rawMessageCount: rawMessages.length,
			rawMessages: [...rawMessages],
			effectiveMessages: [...modelEffectiveMessages],
			suffixMessageCount: visibleSuffixMessages.length,
			rawTokens,
			effectiveTokens: modelEffectiveMessages !== effectiveMessages
				? estimateLiveContextTokens(modelEffectiveMessages)
				: projectionTokens,
			rawDigest: digestMessages(rawMessages),
			capturedAt: new Date().toISOString(),
		};
		updateStatus(ctx);

		// Extension-managed continuity is outside the editable projection so
		// mirror compression cannot silently remove an active obligation or exact pin.
		const draftForRender = pendingDraft;
		const withReminders = draftForRender && draftForRender.baseRevision === activeRevision()
			? (() => {
				const draftProjection = applyProjection(rawMessages, draftForRender.checkpoint);
				return cleanup.visible(draftProjection.valid ? draftProjection.messages : draftForRender.checkpoint.projectedMessages, draftForRender.resolvedWarnings);
			})()
			: effectiveMessages;
		const mirrorMessages = withReminders.filter(message => !reminder(message));
		const snapshot = renderContextDocument(mirrorMessages, {
			blockIdFor: cleanup.blockId,
			revision: draftForRender?.generation ?? activeRevision(),
			...(editingMode === "clm"
				? {
					protectedIndexes: new Set<number>(),
					lockedIndexes: lockedRepresentationIndexes(mirrorMessages),
					// Nonce stays constant until the next accepted edit: header ids read on
					// one call remain valid on the next.
					documentSeed: `${ctx.sessionManager.getSessionId()}:${draftForRender?.checkpoint.sourceDigest ?? activeCheckpoint()?.sourceDigest ?? "raw"}`,
				}
				: {}),
		});
		try {
			// The late mirror refresh is itself an await boundary. Predicate publication on
			// the captured store/session/lifecycle/policy/ledger, and revalidate after it.
			await renderStore!.write(snapshot.text, undefined, renderLeaseValid);
			if (draftForRender && pendingDraft === draftForRender) {
				pendingDraft.renderedDigest = textDigest(snapshot.text);
				// Rebase the draft's CAS token on this authorized successful refresh.
				pendingDraft.storeGeneration = renderStore!.currentGeneration();
			}
			turnBaseline = {
				withReminders,
				rawMessages: [...rawMessages],
				effectiveMessages: [...mirrorMessages],
				snapshot,
			};
		} catch (error) {
			if (!renderLeaseValid()) {
				return await refreshOrRecover(
					renderLeafId,
					"The session tree, ledger, store, lifecycle or policy changed during mirror refresh; the pre-await context was discarded.",
				);
			}
			turnBaseline = undefined;
			const message = error instanceof Error ? error.message : String(error);
			queueOutcomeNotice(`Mirror refresh failed: ${message}`);
			ctx.ui.notify(pendingNotice ?? message, "error");
		}
		if (!renderLeaseValid()) {
			return await refreshOrRecover(
				renderLeafId,
				"The session tree, ledger, store, lifecycle or policy changed during mirror refresh; the pre-await context was discarded.",
			);
		}

		const output = [...modelEffectiveMessages];
		const outcomeNotice = pendingNotice ?? (stickyNoticeRepeats > 0 && stickyNotice ? stickyNotice : undefined);
		if (!pendingNotice && outcomeNotice && stickyNoticeRepeats > 0) stickyNoticeRepeats -= 1;
		const sizeNotice = continuitySizeNotice(output);
		const overflowNotice = pendingOverflowNotice;
		let reasoningNotice: string | undefined;
		if (freshReasoning && freshReasoning.epoch === lifecycleEpoch && settings.reasoningWarning > 0 &&
			freshReasoning.characters > settings.reasoningWarning && turnBaseline?.snapshot === snapshot && !pendingDraft) {
			const block = snapshot.blocks.slice().reverse().find((candidate) => candidate.role === "assistant");
			if (block && digestMessages([block.source]) === freshReasoning.digest) {
				reasoningNotice = `[pi-clm] Long reasoning in block ${block.id} (${freshReasoning.characters.toLocaleString("en-US")} characters). Once you can continue from the conclusion alone, shorten this block in place. Keep the conclusion, supporting evidence, open questions, and any answer you still need.`;
			}
		}
		freshReasoning = undefined;
		const notices = [
			outcomeNotice,
			reasoningNotice,
			overflowNotice,
			editingMode === "clm"
				? budgetNotice(ctx, rawMessages, modelEffectiveMessages, [outcomeNotice, reasoningNotice, overflowNotice, sizeNotice].filter((n): n is string => Boolean(n)))
				: pressureNotice(ctx),
			sizeNotice,
		]
			.filter((notice): notice is string => Boolean(notice));
		pendingNotice = undefined;
		for (const notice of notices) {
			output.push({
				role: "custom",
				customType: NOTICE_TYPE,
				content: notice,
				display: false,
				timestamp: Date.now(),
			});
		}
		// The compaction-cancellation reading must include the notices that are actually
		// appended to the provider request, not just the projection plus continuity.
		if (currentContextView) currentContextView.effectiveTokens = estimateLiveContextTokens(output);
		if (editingMode === "clm") {
			calibrator.record(
				estimateTextTokens(ctx.getSystemPrompt?.() ?? "") + estimateLiveContextTokens(output),
				rawMessages.length,
			);
		}
		if (!renderLeaseValid()) {
			return await refreshOrRecover(
				renderLeafId,
				"The session tree, ledger, store, lifecycle or policy changed before the response was returned; the pre-await context was discarded.",
			);
		}
		return { messages: asAgentMessages(output) };
	}

	pi.on("session_before_compact", async (event, ctx) => {
		if (editingMode !== "clm" || !state.enabled || nativeCompaction === "on" || event.reason === "manual") return undefined;
		if (nativeCompaction === "off") {
			queueOutcomeNotice(
				`Pi's automatic compaction (${event.reason}) was cancelled: pi-clm manages this context. Edit the mirror to free space.`,
			);
			ctx.ui.notify(`pi-clm: cancelled Pi's ${event.reason} compaction (PI_CLM_NATIVE_COMPACTION=off).`, "info");
			return { cancel: true };
		}
		// auto: Pi measures the raw transcript, which CLM never shrinks, and its summary keeps
		// ~20k recent raw tokens — on a small window that re-admits more than the projection
		// held and discards the model's edits. While pi-clm has a budget to enforce, the
		// overflow guard is the substitute for threshold compaction; only overflow recovery
		// (after a provider-side failure) is left to Pi as the last resort.
		if (event.reason !== "threshold") return undefined;
		const resolved = resolveBudget(budgetPolicy, ctx.model?.contextWindow);
		if (!resolved || overflowGuard.mode === "off") return undefined;
		const limit = overflowGuardLimit(resolved.budget, resolved.reserve, ctx.model?.contextWindow);
		if (limit <= 0) return undefined;
		// v1 narrow truth table: cancel only when the post-guard reading is fresh for
		// the compacting transcript and provably fits. Stale or unmeasurable readings
		// allow native compaction instead of making an unsafe promise.
		const ledger = ledgerMessages(ctx);
		if (!currentContextView || !ledger || digestMessages(ledger) !== currentContextView.rawDigest) return undefined;
		const effective = calibrator.apply(estimateTextTokens(ctx.getSystemPrompt?.() ?? "") + currentContextView.effectiveTokens);
		if (effective > limit) return undefined;
		ctx.ui.notify(
			`pi-clm: cancelled Pi's threshold compaction (raw-history based); the effective context is ~${effective.toLocaleString("en-US")} tokens and the overflow guard enforces ${limit.toLocaleString("en-US")}.`,
			"info",
		);
		return { cancel: true };
	});

	pi.on("session_compact_failed", async (event, ctx) => {
		if (editingMode !== "clm") return;
		queueOutcomeNotice(`Pi compaction failed (${event.reason}); the active CLM projection and draft are preserved.`);
		ctx.ui.notify(`pi-clm: Pi compaction failed; context state preserved.`, "warning");
	});

	pi.on("turn_start", () => {
		mirrorMutationSeen = false;
		toolCallsThisTurn = 0;
	});

	pi.on("tool_call", (event, ctx) => {
		if (oneToolPerTurn && state.enabled) {
			toolCallsThisTurn += 1;
			if (toolCallsThisTurn > 1) {
				return {
					block: true,
					reason:
						`pi-clm paper mode allows exactly one tool call per turn; this ${event.toolName} call (#${toolCallsThisTurn} in the turn) was not executed. ` +
						"Issue it again on its own in your next turn.",
				};
			}
		}
		if (!state.enabled || !store || editingMode === "clm") return;
		if (classifyMirrorToolCall(event.toolName, event.input, ctx.cwd, store.filePath) !== "write") return;
		if (mirrorMutationSeen) {
			return {
				block: true,
				reason: "Live context allows one mirror write per assistant turn. Batch the context edit into one command.",
			};
		}
		mirrorMutationSeen = true;
	});

	// v1 deliberately has no output-limit lifting path. The legacy lastBudgetReading
	// lift is removed: this no-op handler never mutates provider limits or adds absent fields.
	pi.on("before_provider_request", () => undefined);

	pi.on("tool_result", (event, ctx) => {
		if (editingMode !== "clm" || !state.enabled) return undefined;
		const warnAt = observationCap.mode === "warn" ? observationCap.maxCharacters : undefined;
		if (warnAt === undefined && !sizeTrailer) return undefined;
		const content = [...event.content];
		const textParts = content.filter((part) => part.type === "text");
		const characters = textParts.reduce((sum, part) => sum + part.text.length, 0);
		const notices: string[] = [];
		if (warnAt !== undefined && characters > warnAt) {
			warnedToolCalls.add(event.toolCallId);
			notices.push(`[pi-clm] Large tool result (${characters.toLocaleString("en-US")} characters). ${TOOL_TIDY_GUIDANCE}`);
		}
		const capacity = ctx.model?.contextWindow;
		const resolved = sizeTrailer && resolveBudget(budgetPolicy, capacity);
		if (resolved) {
			const resultTokens = calibrator.apply(textParts.reduce((sum, part) => sum + estimateTextTokens(part.text), 0));
			const approx = (lastBudgetReading?.estimated ?? 0) + resultTokens;
			const capacityNote = capacity !== undefined && Number.isFinite(capacity) && capacity > 0 && capacity !== resolved.budget
				? ` (soft limit, capacity ${capacity.toLocaleString("en-US")})` : "";
			notices.push(`[context: ~${approx.toLocaleString("en-US")} of ${resolved.budget.toLocaleString("en-US")}${capacityNote} tokens after this result]`);
		}
		if (notices.length === 0) return undefined;
		const trailer = "\n" + notices.join("\n");
		const lastText = [...content].reverse().find((part) => part && typeof part === "object" && (part as { type?: string }).type === "text") as { type: "text"; text: string } | undefined;
		if (lastText) {
			const index = content.lastIndexOf(lastText);
			content[index] = { ...lastText, text: `${lastText.text}${trailer}` };
		} else {
			content.push({ type: "text", text: trailer.trim() });
		}
		return { content };
	});

	function reasoningCharacters(message: Extract<AgentMessage, { role: "assistant" }>): number {
		if (!settings.reasoningWarning || message.stopReason !== "stop" || !Array.isArray(message.content) ||
			message.content.some(part => part.type === "toolCall") ||
			("tool_calls" in message && Array.isArray(message.tool_calls) && message.tool_calls.length)) return 0;
		const characters = message.content.reduce((sum, part) => sum + (part.type === "thinking" && !part.redacted ? part.thinking.length : 0), 0);
		return characters > settings.reasoningWarning ? characters : 0;
	}

	// A private field on the finalized session message records eligibility without changing its provider content.
	pi.on("message_end", ({ message }) => {
		if (editingMode !== "clm" || !state.enabled) return;
		if ((message.role === "toolResult" && warnedToolCalls.delete(message.toolCallId)) ||
			(message.role === "assistant" && reasoningCharacters(message))) {
			const warned = { ...message, clmCleanupWarning: true };
			return { message: warned };
		}
	});

	pi.on("turn_end", async (event, ctx) => {
		verificationContext = ctx;
		if (!state.enabled || !store) return;
		captureObservedUsage(ctx);
		if (!turnBaseline) return;
		freshReasoning = undefined;
		const message = event.message;
		if (message?.role === "assistant" && editingMode === "clm") {
			const characters = reasoningCharacters(message);
			if (characters) freshReasoning = { digest: digestMessages(asLiveMessages([message])), characters, epoch: lifecycleEpoch };
			if (currentContextView && message.stopReason !== "error" && message.stopReason !== "aborted") {
				const turn = ctx.sessionManager.getBranch().filter(entry => entry.type === "message" &&
					entry.message.role === "assistant" && entry.message.stopReason !== "aborted" && entry.message.stopReason !== "error").length;
				for (const notice of cleanup.due(currentContextView.effectiveMessages, turn)) {
					pi.sendMessage(notice, { triggerTurn: false });
				}
			}
		}
		const baseline = turnBaseline;
		const activeStore = store;
		const epoch = lifecycleEpoch;
		turnBaseline = undefined;

		let editedText: string | undefined;
		try {
			editedText = await activeStore.read();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			queueOutcomeNotice(`Mirror read failed: ${message}`);
			return;
		}
		// A tree move/reset/shutdown during async I/O invalidates the captured draft,
		// even when the newly selected branch happens to have the same revision number.
		const baselineRevision = pendingDraft?.generation ?? activeRevision();
		if (epoch !== lifecycleEpoch || activeStore !== store || !state.enabled || baseline.snapshot.revision !== baselineRevision) return;
		if (editedText === undefined || editedText.trim() === baseline.snapshot.text.trim()) return;

		// Pi's provider-independent token estimator is injected as the single acceptance
		// and reporting metric; the core's default character estimate stays for callers
		// that do not provide one.
		const result = applyContextDocument(editedText, baseline.snapshot, {
			editingMode,
			estimate: estimateLiveContextTokens,
			estimateUnit: "tokens",
		});
		const at = new Date().toISOString();
		const beforeTokens = result.beforeEstimate;
		const afterTokens = result.afterEstimate;
		if (!result.accepted) {
			const rejectionMessage = result.reason ?? "Context edit rejected.";
			recordRejection(rejectionMessage, beforeTokens, afterTokens, at);
			updateStatus(ctx);
			return;
		}

		const revision = baselineRevision + 1;
		const appliedMessage = editingMode === "clm"
			? `Accepted draft revision ${revision}. Call live_context_commit on a subsequent turn to queue it.`
			: `Applied revision ${revision}; estimated tokens ${beforeTokens}→${afterTokens}.`;
		// §11 limitation 1 fix: the turn that performed the accepted edit — its
		// assistant message (mirror write) and tool results — is consumed into the
		// checkpoint anchor, so it stops lingering in the projected context. The
		// mirror text governs the turn's content; the raw transcript keeps it.
		const editTurnMessages = [
			...((event as { message?: { role?: string } | undefined })?.message?.role === "assistant"
				? [(event as { message: unknown }).message]
				: []),
			...(((event as { toolResults?: unknown[] | undefined })?.toolResults ?? []) as unknown[]).filter(
				(candidate) =>
					candidate && (candidate as { role?: string }).role === "toolResult",
			),
		] as AgentMessage[];
		const editTurnRaw = asLiveMessages(editTurnMessages);
		// Only absorb the editing turn when it immediately follows the mirror baseline.
		// A user or extension message interleaved with tool execution belongs in the live suffix.
		let anchoredSource = baseline.rawMessages;
		if (editTurnRaw.length) {
			const observed = ledgerMessages(ctx)?.slice(baseline.rawMessages.length, baseline.rawMessages.length + editTurnRaw.length) ?? [];
			if (editingMode !== "clm" || (observed.length === editTurnRaw.length && digestMessages(observed) === digestMessages(editTurnRaw))) {
				anchoredSource = [...baseline.rawMessages, ...editTurnRaw];
			}
		}
		let checkpoint;
		let resolvedWarnings: string[] = [];
		try {
			const planned = editingMode === "clm" && result.editTrace
				? cleanup.project(baseline.withReminders ?? baseline.snapshot.messages, result.messages, result.editTrace)
				: undefined;
			resolvedWarnings = [...new Set([...(pendingDraft?.resolvedWarnings ?? []), ...(planned?.resolved ?? [])])];
			checkpoint = createProjectionCheckpoint({
				revision,
				sourceMessages: anchoredSource,
				sourceEntries: coveredSourceEntries(ctx, anchoredSource),
				projectedMessages: planned?.messages ?? result.messages,
				beforeEstimate: beforeTokens,
				afterEstimate: afterTokens,
				estimateUnit: "tokens",
				createdAt: at,
				editTrace: planned?.trace ?? result.editTrace,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const rejectionMessage = `Could not stage the context edit: ${message}`;
			recordRejection(rejectionMessage, beforeTokens, afterTokens, at);
			updateStatus(ctx);
			return;
		}
		const restored = result.diagnostics.length > 0 ? ` ${result.diagnostics.join(" ")}` : "";
		const shape = editShapeText(result.editTrace, result.diagnostics);
		if (editingMode === "clm") {
			const replacedQueued = pendingDraft?.queued === true;
			pendingDraft = {
				resolvedWarnings,
				generation: revision,
				baseRevision: activeRevision(),
				checkpoint,
				createdAt: at,
				shape,
				queued: false,
				sessionId: ctx.sessionManager.getSessionId(),
				lifecycleEpoch,
				leafId: ctx.sessionManager.getLeafId() ?? null,
				policyEpoch,
				settingsDigest: policyDigest(),
				storeGeneration: activeStore.currentGeneration(),
				acceptedMirrorDigest: textDigest(editedText),
			};
			if (replacedQueued) queueOutcomeNotice("The queued draft was replaced by a newer draft; commit again.");
		} else {
			// Conservative mode keeps its immediate activation contract.
			persist({
				version: 1,
				enabled: state.enabled,
				revision,
				checkpoint,
				lastOutcome: {
					kind: "applied",
					message: appliedMessage,
					beforeEstimate: beforeTokens,
					afterEstimate: afterTokens,
					estimateUnit: "tokens",
					at,
				},
			});
			awaitObservationForRevision = revision;
		}
		if (editingMode !== "clm") {
			const modelEffectiveMessages = withContinuity(ctx, result.messages);
			currentContextView = {
				rawMessageCount: baseline.rawMessages.length,
				rawMessages: [...baseline.rawMessages],
				effectiveMessages: [...modelEffectiveMessages],
				suffixMessageCount: 0,
				rawTokens: estimateLiveContextTokens(selectContextVisibleMessages(baseline.rawMessages)),
				effectiveTokens: modelEffectiveMessages !== result.messages
					? estimateLiveContextTokens(modelEffectiveMessages)
					: afterTokens,
				rawDigest: digestMessages(baseline.rawMessages),
				capturedAt: at,
			};
		}
		queueOutcomeNotice(`${appliedMessage}${shape ? ` ${shape}` : ""}${restored}`);
		updateStatus(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restore(ctx);
		queueOutcomeNotice(`Restored live-context state for the selected branch (revision ${activeRevision()}).`);
	});

	pi.on("session_compact", async (_event, ctx) => {
		verificationContext = ctx;
		try {
			persist(resetProjectionState(state, "Projection reset after native Pi compaction."));
		} catch (error) {
			lifecycleEpoch++;
			pendingDraft = undefined;
			runtimeActive = undefined;
			turnBaseline = undefined;
			currentContextView = undefined;
			lastBudgetReading = undefined;
			projectionReplaced = true;
			quarantined = `Native compaction succeeded but the durable reset could not be verified (${error instanceof Error ? error.message : String(error)}).`;
			queueOutcomeNotice(quarantined);
			ctx.ui.notify(`pi-clm: ${quarantined}`, "error");
			updateStatus(ctx);
			return;
		}
		lifecycleEpoch++;
		turnBaseline = undefined;
		pendingDraft = undefined;
		runtimeActive = undefined;
		currentContextView = undefined;
		lastBudgetReading = undefined;
		projectionReplaced = true;
		queueOutcomeNotice("Native Pi compaction became the new raw context baseline.");
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		subagentsAdapter?.dispose();
		subagentsAdapter = undefined;
		lifecycleEpoch++;
		turnBaseline = undefined;
		pendingDraft = undefined;
		runtimeActive = undefined;
		currentContextView = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		await store?.cleanup().catch(() => undefined);
		store = undefined;
	});
}
