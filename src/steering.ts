/**
 * Steering document: the one place where context-management *strategy* may enter the
 * prompt. The harness itself only states the editing protocol; a steering file tells the
 * model when to compact, what to keep, how to structure notes, and so on. It is
 * swappable so experiments can compare "no strategy" against a paper-style brief or an
 * evolved skill, and it is hashed so runs can be attributed to an exact document.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

export const BUNDLED_STEERING = resolve(import.meta.dirname, "../steering/house-brief.md");

export interface SteeringDocument {
	path: string;
	name: string;
	text: string;
	/** First 12 hex chars of the SHA-256 of the file bytes (matches `sha256sum`). */
	hash: string;
}

export function steeringPathFromEnv(env: NodeJS.ProcessEnv = process.env): string | null | undefined {
	const raw = env.PI_CLM_STEERING?.trim();
	if (raw === undefined) return undefined;
	if (!raw || raw === "none" || raw === "off") return null;
	return raw;
}

export function loadSteeringDocument(path: string): SteeringDocument {
	const absolute = resolve(path);
	const raw = readFileSync(absolute);
	const text = raw.toString("utf8").trim();
	if (!text) throw new Error(`steering document is empty: ${absolute}`);
	return {
		path: absolute,
		name: basename(absolute),
		text,
		// Hash of the file bytes, so it matches `sha256sum <file>`.
		hash: createHash("sha256").update(raw).digest("hex").slice(0, 12),
	};
}

/** System-prompt section appended after the editing protocol. */
export function steeringPromptSection(doc: SteeringDocument): string {
	return `## Context-management guidance (${doc.name})\n\n${doc.text}`;
}

export function steeringStatusLine(
	doc: SteeringDocument | undefined,
	// Injected to avoid a hard dependency cycle in the viewer; src/icl/skills-registry.
	installed?: { name: string; seq: number; sha256: string; sourceRun: string | null } | null,
): string {
	const base = doc ? `steering: ${doc.name} (sha256sum ${doc.hash}…) · ${doc.path}` : "steering: none (protocol only)";
	if (!installed) return base;
	const run = installed.sourceRun ? ` · from ${installed.sourceRun}` : "";
	return `${base} · installed: ${installed.name} v${installed.seq} (sha ${installed.sha256.slice(0, 8)}…)${run}`;
}
