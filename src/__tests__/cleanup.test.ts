import assert from "node:assert/strict";
import { test } from "node:test";
import { CleanupWarnings, CLEANUP_REMINDER, CLEANUP_RESOLVED, TOOL_TIDY_GUIDANCE } from "../cleanup.ts";
import { applyContextDocument, renderContextDocument } from "../context-document.ts";
import type { LiveContextMessage } from "../types.ts";

const tool = (): LiveContextMessage => ({
	role: "toolResult", toolCallId: "t", toolName: "read", timestamp: 1,
	content: [{ type: "text", text: "large output" }], clmCleanupWarning: true,
});
const thought = (): LiveContextMessage => ({
	role: "assistant", stopReason: "stop", timestamp: 3, clmCleanupWarning: true,
	content: [{ type: "thinking", thinking: "useful working" }, { type: "text", text: "answer" }],
});
const user = { role: "user", content: "continue", timestamp: 4 };

function round(warnings: CleanupWarnings, messages: LiveContextMessage[], turn: number): LiveContextMessage[] {
	return warnings.due(messages, turn).map(notice => ({ ...notice, role: "custom", timestamp: turn }));
}

test("every outstanding occurrence repeats on the fourth turn, even with identical content", () => {
	const a = tool(), b = tool(), c = thought();
	const warnings = new CleanupWarnings();
	const sources = [a, b, c];
	warnings.bind(sources, sources.map((message, i) => ({ id: String(i), messages: [message] })));
	assert.notEqual(warnings.blockId(a), warnings.blockId(b));
	const first = round(warnings, [a, b], 3);
	assert.equal(first.length, 2);
	const withFirst = [a, b, ...first];
	assert.deepEqual(round(warnings, withFirst, 6), []);
	const second = round(warnings, [...withFirst, c], 7);
	assert.deepEqual(second.map(m => (m.details as { ref: string }).ref), sources.map(warnings.blockId));
	assert.deepEqual(warnings.visible([...withFirst, c, ...second]).slice(0, withFirst.length), withFirst);
});

test("legacy tool results need the exact arrival warning and matching raw character count", () => {
	const source = tool();
	delete source.clmCleanupWarning;
	const content = [{ type: "text", text: "a".repeat(70) }, { type: "text",
		text: "x".repeat(140) + "\n[pi-clm] Large tool result (210 characters). " + TOOL_TIDY_GUIDANCE +
			"\n[context: ~2,000 of 10,000 tokens after this result]" }];
	source.content = content;
	const softLimit = { ...source, content: content.map(part => ({
		...part, text: part.text.replace("of 10,000 tokens", "of 10,000 (soft limit, capacity 100,000) tokens"),
	})) };
	const quoted = { ...source, content: [{ type: "text", text: JSON.stringify(source.content) }] };
	const warnings = new CleanupWarnings();
	warnings.bind([source, quoted, softLimit], [{ id: "a", messages: [source] }, { id: "b", messages: [quoted] }, { id: "c", messages: [softLimit] }]);
	assert.match(warnings.blockId(softLimit)!, /^warn-c-/);
	assert.match(warnings.blockId(source)!, /^warn-a-/);
	assert.equal(warnings.blockId(quoted), undefined);
});

test("an edit plans all reminder removals without changing the active conversation", () => {
	const a = thought(), b = thought();
	const warnings = new CleanupWarnings();
	warnings.bind([a, b], [{ id: "a", messages: [a] }, { id: "b", messages: [b] }]);
	const first = round(warnings, [a, b], 1);
	const second = round(warnings, [a, b, ...first], 5);
	const original = [a, b, ...first,user,...second];
	const snapshot = renderContextDocument([a, b, user], { blockIdFor: warnings.blockId, documentSeed: "test" });
	const edited = applyContextDocument(snapshot.text.replace(snapshot.blocks[0].body, "Conclusion A"), snapshot, { editingMode: "clm" });
	assert.equal(edited.accepted, true);
	const candidate = warnings.project(original, edited.messages, edited.editTrace!);
	assert.deepEqual(candidate.resolved, [warnings.blockId(a)]);
	assert.deepEqual(warnings.visible(original), original, "a failed or queued commit leaves all rounds in place");
	assert.deepEqual(candidate.messages, [edited.messages[0], b, first[1], user, second[1]]);
	assert.equal(candidate.trace.sources.length, original.length);
	assert.equal(candidate.trace.outputMessageCount, candidate.messages.length);
	// Simulate a later round appended after the edit but before activation.
	assert.deepEqual(warnings.visible([...candidate.messages, ...first], candidate.resolved), [...candidate.messages, first[1]]);
	const shifted = renderContextDocument([user,b], { blockIdFor: warnings.blockId });
	assert.equal(shifted.blocks[1].id, warnings.blockId(b));
});

test("pure reordering before a reminder keeps it, deleting its target resolves it", () => {
	const a = thought(), b = thought();
	const warnings = new CleanupWarnings();
	warnings.bind([a, b], [{ id: "a", messages: [a] }, { id: "b", messages: [b] }]);
	const notes = round(warnings, [a, b], 1);
	const snapshot = renderContextDocument([a, b, user], { blockIdFor: warnings.blockId, documentSeed: "move" });
	const meta = snapshot.text.slice(0, snapshot.text.indexOf(snapshot.blocks[0].header)).trimEnd();
	const blocks = snapshot.blocks.map(block => block.header + "\n" + block.body);
	const original = [a, b, ...notes,user];
	for (const drop of [false, true]) {
		const text = [meta, blocks[1], ...(drop ? [] : [blocks[0]]), blocks[2]].join("\n\n");
		const edit = applyContextDocument(text, snapshot, { editingMode: "clm" });
		assert.equal(edit.accepted, true);
		const result = warnings.project(original, edit.messages, edit.editTrace!);
		assert.deepEqual(result.messages, drop ? [b, notes[1], user] : [b, a,...notes,user]);
		assert.equal(result.messages.filter(m => m.customType === CLEANUP_REMINDER).length, drop ? 1 : 2);
	}
});

test("extension warnings count only visible text on a durable custom message", () => {
	const warnings = new CleanupWarnings();
	const meta = { role: "custom", customType: "fixture", display: false, details: "large".repeat(100) };
	const large = { ...meta, content: [{ type: "text", text: "123" }, { type: "text", text: "45" }] };
	const messages = [large, { ...meta, content: "1234" }, { ...meta, content: [{ type: "image", data: "base64".repeat(100) }] },
		{ ...large, customType: CLEANUP_REMINDER }, { ...large, role: "user" }, { ...large }];
	const entries = messages.map((m, i) => ({ id: String(i), type: i === 5 ? "message" : "custom_message", messages: [m] }));
	warnings.bind(messages, entries, 4);
	assert.deepEqual(messages.map(warnings.blockId).map(Boolean), [true, false, false, false, false, false]);
	const notes = round(warnings, messages, 1);
	const restored = new CleanupWarnings();
	const cloned = structuredClone([...messages, ...notes]);
	restored.bind(cloned, entries);
	assert.equal(restored.blockId(cloned[0]), warnings.blockId(large), "retain an announced warning across resume and setting changes");
	assert.equal(round(restored, cloned, 5).length, 1);
});

test("resume warns only new deliveries and continues durable unresolved warnings on this branch", () => {
	const warnings = new CleanupWarnings();
	const entries = ["old", "active", "resolved", "new"].map(id => ({
		type: "custom_message", id, messages: [{ role: "custom", customType: "fixture", content: "12345" }],
	}));
	const messages = entries.flatMap(entry => entry.messages);
	warnings.bind(messages, entries, 4);
	const [, active, resolved] = round(warnings, messages, 1);
	const history = entries.slice(0, 3);
	warnings.restore([...history,
		{ type: "custom_message", id: "reminder", customType: CLEANUP_REMINDER, details: active.details },
		{ type: "custom_message", id: "reminder2", customType: CLEANUP_REMINDER, details: resolved.details },
		{ type: "custom", customType: CLEANUP_RESOLVED, data: [warnings.blockId(messages[2])] },
	]);
	warnings.bind(messages, entries, 4);
	assert.deepEqual(messages.map(warnings.blockId).map(Boolean), [false, true, false, true]);
	warnings.restore(entries);
	warnings.bind(messages, entries, 4);
	assert.deepEqual(round(warnings, messages, 5), []);
});
