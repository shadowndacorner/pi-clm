import { digestMessages, renderMessage } from "./context-document.ts";
import type { BranchEntryLike, ProjectionCheckpoint } from "./projection.ts";
import type { ContextEditTrace, LiveContextMessage } from "./types.ts";

export const CLEANUP_REMINDER = "pi-clm-cleanup-reminder";
export const CLEANUP_RESOLVED = "pi-clm-cleanup-resolved";
export const CLEANUP_RESUME_GUIDANCE = "Once you can name what a warned block proved and preserve the details you still need, make the in-place tidy your next tool action. Before editing, create or reuse one live_context_annotate continuity note with purpose=cleanup-resume, anchored to the interrupted task, with the exact next work action in futureAction. With that note saved, patch the spent block using its full ID and the mirror path in the current Editable context instructions. If an old path fails, use the current instructions to locate the mirror. Commit the validated draft with live_context_commit, then resume the saved action and resolve the note. Follow any newer user direction. Keep a block intact while your next step still needs its full contents.";

export const TOOL_TIDY_GUIDANCE = "Use the full output as long as the investigation needs it. Once you have the evidence you need, shorten this result in place while it is recent. Keep the source, finding, and any exact details you will use again.";
const EARLIER_TOOL_GUIDANCE = "Once you have the evidence you need, consider tidying this result now while the cached prefix before it is still reusable.";

interface Warning {
	ref: string;
	label: string;
}

interface Reminder {
	ref: string;
	turn: number;
}

export function reminder(message: LiveContextMessage): Reminder | undefined {
	if (message.role !== "custom" || message.customType !== CLEANUP_REMINDER) return undefined;
	const details = message.details as Partial<Reminder> | undefined;
	if (typeof details?.ref !== "string" || !Number.isSafeInteger(details.turn)) return undefined;
	return details as Reminder;
}

/** Older sessions persisted the exact arrival trailer but no eligibility flag. */
function hasPreviousToolWarning(source: LiveContextMessage): boolean {
	if (source.role !== "toolResult" || !Array.isArray(source.content)) return false;
	const parts = source.content.filter(part => part?.type === "text" && typeof part.text === "string");
	const last: string | undefined = parts.at(-1)?.text;
	if (!last) return false;
	const start = last.lastIndexOf("\n[pi-clm] Large tool result (");
	if (start < 0) return false;
	const trailer = last.slice(start + 1).replace(/\n\[context: ~[\d,]+ of [\d,]+(?: \(soft limit, capacity [\d,]+\))? tokens after this result\]$/, "");
	const count = parts.reduce((sum, part) => sum + part.text.length, 0) - (last.length - start);
	const prefix = `[pi-clm] Large tool result (${count.toLocaleString("en-US")} characters). `;
	return trailer === prefix + TOOL_TIDY_GUIDANCE || trailer === prefix + EARLIER_TOOL_GUIDANCE;
}

// These CLM messages describe the projection itself and must never create new reminders.
const managedDeliveries = new Set([
	CLEANUP_REMINDER, "live-context-continuity", "live-context-notice", "live-context-projection",
	"clm:terminal-incomplete", "clm:terminal-orphan-result", "clm:terminal-duplicate-result", "clm:terminal-duplicate-group",
]);

function visibleTextSize(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	return content.reduce((sum, part) => sum + (part?.type === "text" && typeof part.text === "string" ? part.text.length : 0), 0);
}

/** References are assigned by the verified Pi ledger, with separate IDs even for byte-identical messages. */
export class CleanupWarnings {
	private warnings = new WeakMap<LiveContextMessage, Warning>();
	readonly resolved = new Set<string>();

	private readonly historicalDeliveries = new Set<string>();
	private readonly announced = new Map<string, Set<string>>();

	restore(branch: readonly { type?: string; id?: string; customType?: string; details?: unknown; data?: unknown }[]): void {
		this.warnings = new WeakMap();
		this.historicalDeliveries.clear();
		this.announced.clear();
		this.resolved.clear();
		for (const entry of branch) {
			if (entry.type === "custom_message" && entry.id) {
				this.historicalDeliveries.add(entry.id);
				const ref = (entry.details as Partial<Reminder> | undefined)?.ref;
				if (entry.customType === CLEANUP_REMINDER && typeof ref === "string") {
					const target = ref.slice("warn-".length, ref.lastIndexOf("-"));
					const refs = this.announced.get(target) ?? new Set<string>();
					refs.add(ref);
					this.announced.set(target, refs);
				}
			}
			if (entry.type === "custom" && entry.customType === CLEANUP_RESOLVED && Array.isArray(entry.data)) {
				for (const ref of entry.data) if (typeof ref === "string") this.resolved.add(ref);
			}
		}
	}

	bind(raw: LiveContextMessage[], entries: BranchEntryLike[], deliveryThreshold?: number): void {
		const outstanding = new Set(raw.map(reminder).filter(item => item !== undefined).map(item => item.ref));
		let index = 0;
		for (const entry of entries) {
			for (let offset = 0; offset < entry.messages.length; offset++) {
				const source = raw[index++];
				if (!source) continue;
				let label: string;
				if (entry.type === "custom_message" && source.role === "custom") {
					if (typeof source.customType !== "string" || managedDeliveries.has(source.customType)) continue;
					const historical = this.historicalDeliveries.has(entry.id);
					const prior = this.announced.get(entry.id);
					if (historical && !prior) continue;
					if (historical || deliveryThreshold === undefined || visibleTextSize(source.content) <= deliveryThreshold) {
						if (!outstanding.size && !prior) continue;
						const ref = `warn-${entry.id}-${digestMessages([source]).slice(0, 12)}`;
						if (!outstanding.has(ref) && !prior?.has(ref)) continue;
					}
					label = "extension message";
				} else {
					if (source.role !== "assistant" && source.role !== "toolResult") continue;
					if (source.clmCleanupWarning !== true && !hasPreviousToolWarning(source)) continue;
					label = source.role === "assistant" ? "reasoning" : `${source.toolName} result`;
				}
				const ref = `warn-${entry.id}-${digestMessages([source]).slice(0, 12)}`;
				if (this.resolved.has(ref)) continue;
				this.warnings.set(source, { ref, label });
			}
		}
	}

	checkpointWarnings(messages: LiveContextMessage[]) {
		return messages.flatMap((message, index) => {
			const warning = this.warnings.get(message);
			return warning && !this.resolved.has(warning.ref) ? [{ index, ...warning }] : [];
		});
	}

	restoreCheckpoint(checkpoint: ProjectionCheckpoint): void {
		for (const { index, ref, label } of checkpoint.clm?.warnings ?? []) {
			const source = checkpoint.projectedMessages[index];
			if (source) this.warnings.set(source, { ref, label });
		}
	}

	blockId = (source: LiveContextMessage): string | undefined => {
		const ref = this.warnings.get(source)?.ref;
		return ref && !this.resolved.has(ref) ? ref : undefined;
	};

	/** A configured cap can change a source's presentation without resolving it. */
	inheritRepresentations(before: LiveContextMessage[], after: LiveContextMessage[]): void {
		if (before === after) return;
		for (let i = 0; i < before.length; i++) {
			const warning = this.warnings.get(before[i]);
			if (warning && before[i] !== after[i]) this.warnings.set(after[i], warning);
		}
	}

	due(visible: LiveContextMessage[], turn: number): Array<{ customType: string; content: string; display: false; details: Reminder }> {
		const targets = new Map<string, Warning>();
		const latest = new Map<string, number>();
		for (const message of visible) {
			const warning = this.warnings.get(message);
			if (warning && !this.resolved.has(warning.ref)) targets.set(warning.ref, warning);
			const item = reminder(message);
			if (item) latest.set(item.ref, item.turn);
		}
		const repeat = [...targets.keys()].some(ref => latest.has(ref) && turn - latest.get(ref)! >= 4);
		return [...targets.values()].filter(({ ref }) => repeat || !latest.has(ref)).map(({ ref, label }) => ({
			customType: CLEANUP_REMINDER,
			content: `[CLM tidy] ${ref} (${label}). Once you have its finding, tidy this block before the next task tool call. Create or reuse the cleanup-resume note, patch this full ID in the current mirror, commit, then continue the saved action.`,
			display: false,
			details: { ref, turn },
		}));
	}

	withoutResolved(messages: LiveContextMessage[]): LiveContextMessage[] {
		return messages.filter(message => {
			const item = reminder(message);
			return !item || !this.resolved.has(item.ref);
		});
	}

	/** Suppress resolved notices, including ones appended while a draft was queued. */
	visible(messages: LiveContextMessage[], pending: readonly string[] = []): LiveContextMessage[] {
		const targets = new Set(messages.map(this.blockId));
		return messages.filter(message => {
			const item = reminder(message);
			return !item || (targets.has(item.ref) && !this.resolved.has(item.ref) && !pending.includes(item.ref));
		});
	}

	/** The mirror omits managed reminders. Reinsert survivors at their original conversation boundaries. */
	project(original: LiveContextMessage[], edited: LiveContextMessage[], trace: ContextEditTrace): {
		messages: LiveContextMessage[]; resolved: string[]; trace: ContextEditTrace;
	} {
		const sources = original.filter(message => !reminder(message));
		const resolved = new Set<string>();
		const positions: Array<number | undefined> = [];
		for (const row of trace.sources) {
			const source = sources[row.sourceIndex];
			const warning = this.warnings.get(source);
			positions[row.sourceIndex] = row.outputIndex;
			if (!warning || this.resolved.has(warning.ref)) continue;
			const after = row.outputIndex === undefined ? undefined : edited[row.outputIndex];
			if (!after || (after !== source && renderMessage(after) !== renderMessage(source))) resolved.add(warning.ref);
			else this.warnings.set(after, warning);
		}
		if (sources.length === original.length) return { messages: edited, resolved: [...resolved], trace };

		// For every original boundary, find the range in which a reminder can stay
		// between the same surviving messages. This also handles several rounds at one gap.
		const left = [0];
		const right: number[] = [];
		right[sources.length] = edited.length;
		for (let i = 0; i < sources.length; i++) {
			left[i + 1] = Math.max(left[i], (positions[i] ?? -1) + 1);
			const j = sources.length - 1 - i;
			right[j] = Math.min(right[j + 1], positions[j] ?? edited.length);
		}
		const gaps = new Map<number, number[]>();
		const originalIndexes: number[] = [];
		const noticeTrace: ContextEditTrace["sources"] = [];
		for (const [sourceIndex, message] of original.entries()) {
			const item = reminder(message);
			if (!item) {
				originalIndexes.push(sourceIndex);
				continue;
			}
			if (resolved.has(item.ref)) {
				noticeTrace.push({ sourceIndex, kind: "removed" });
				continue;
			}
			const boundary = originalIndexes.length;
			const gap = left[boundary];
			if (gap > right[boundary]) throw new Error("This reorder crosses an outstanding cleanup reminder. Keep blocks on their original sides or tidy its target first.");
			if (edited[gap]?.role === "toolResult") throw new Error("This edit would place a cleanup reminder inside a tool-call group. Keep the group together.");
			const list = gaps.get(gap) ?? [];
			list.push(sourceIndex);
			gaps.set(gap, list);
		}
		const messages: LiveContextMessage[] = [];
		const indexes: number[] = [];
		for (let i = 0; i <= edited.length; i++) {
			for (const sourceIndex of gaps.get(i) ?? []) {
				noticeTrace.push({ sourceIndex, outputIndex: messages.length, kind: "kept" });
				messages.push(original[sourceIndex]);
			}
			if (i < edited.length) {
				indexes.push(messages.length);
				messages.push(edited[i]);
			}
		}
		const traced = trace.sources.map(row => ({ ...row, sourceIndex: originalIndexes[row.sourceIndex],
			...(row.outputIndex === undefined ? {} : { outputIndex: indexes[row.outputIndex] }) }));
		return { messages, resolved: [...resolved], trace: {
			...trace, sourceMessageCount: original.length, outputMessageCount: messages.length,
			sources: traced.concat(noticeTrace).sort((a,b) => a.sourceIndex - b.sourceIndex),
			additions: trace.additions.map(row => ({ ...row, outputIndex: indexes[row.outputIndex] })),
		} };
	}
}
