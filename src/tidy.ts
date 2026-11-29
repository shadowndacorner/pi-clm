/**
 * `/clm-tidy [instructions]`: ask the model to compact its own live context now.
 *
 * This is a fixed prompt, not a harness-side edit: the model decides what to keep and
 * edits the mirror with its tools, and the edit is validated and committed at turn end like
 * any other. (Pi's `/compact` instead summarizes the raw transcript with a separate call
 * and resets the CLM projection.)
 *
 * A replacement template (the `tidy prompt` setting) may use `{{mirror}}`, `{{current}}`,
 * `{{budget}}` and `{{instructions}}`; unknown placeholders are left as written.
 */

import { CLEANUP_RESUME_GUIDANCE } from "./cleanup.ts";
import { readFileSync } from "node:fs";

import { formatTokens } from "./settings.ts";

export const DEFAULT_TIDY_PROMPT = `Free room in your live context by trimming it where it sits.

${CLEANUP_RESUME_GUIDANCE}

Your next request is about {{current}} tokens{{budget}}. Your context is mirrored at \`{{mirror}}\`; edit that file, following the Editable context protocol, to remove what you no longer need.

Keep what you still need: the task and the user's latest requests, decisions and their reasons, open items, and exact values (ids, paths, numbers) you will use again. Drop what you no longer need: tool output you have already used, superseded drafts and intermediate steps.

Trim in place: replace the body of each spent block with what it was and what it proved, and keep every header you retain. Apply all of those edits in one write; many localized patches in one revision, not one summary of the conversation. Only if localized trims cannot free enough room, delete every header and write a single notes block in their place, saying why.

{{instructions}}

When the edit is saved, call \`live_context_commit\` to queue it for the next request boundary. Do not assume the queued draft is active in this turn.

Your last step: if the work you were doing is still ongoing, continue it after committing; otherwise, reply in one line: which blocks you trimmed, and the new approximate size.`;

export interface TidyPromptValues {
	mirror: string;
	/** Calibrated size of the next request, tokens. */
	current: number;
	budget?: number;
	/** Free text after `/clm-tidy`. */
	instructions?: string;
}

export function buildTidyPrompt(template: string, values: TidyPromptValues): string {
	const instructions = values.instructions?.trim() ? `Also: ${values.instructions.trim()}` : "";
	const replacements = new Map<string, string>([
		["mirror", values.mirror],
		["current", formatTokens(values.current)],
		["budget", values.budget === undefined ? "" : ` (budget ${formatTokens(values.budget)})`],
		["instructions", instructions],
	]);
	// Typed instructions are never dropped: a template without the placeholder gets them at the end.
	const withInstructions = instructions && !template.includes("{{instructions}}") ? `${template}\n\n{{instructions}}` : template;
	// An empty instructions slot takes its own blank lines with it; the rest of the template stays as written.
	const emptySlot = "\u0000";
	return withInstructions
		.replace(/\{\{(\w+)\}\}/g, (match, name: string) => (name === "instructions" && !instructions ? emptySlot : replacements.get(name) ?? match))
		.replace(/\n*\u0000\n*/g, (slot) => (slot.includes("\n") ? "\n\n" : ""))
		.trim();
}

/** `PI_CLM_TIDY_PROMPT`: a template path; unset, `default`, `none` or `off` mean the built-in prompt. */
export function tidyPromptFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env.PI_CLM_TIDY_PROMPT?.trim();
	if (!raw || ["default", "none", "off"].includes(raw.toLowerCase())) return undefined;
	return raw;
}

/** The built-in prompt, or the template at `path` (read on every use, so edits apply at once). */
export function loadTidyPrompt(path: string | undefined): string {
	if (!path) return DEFAULT_TIDY_PROMPT;
	let text: string;
	try {
		text = readFileSync(path, "utf8").trim();
	} catch (error) {
		throw new Error(`tidy prompt not loaded: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!text) throw new Error(`tidy prompt is empty: ${path}`);
	return text;
}
