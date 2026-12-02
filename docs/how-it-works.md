# How pi-clm works

pi-clm lets the model manage its own context. The context the model will see on its next
request is mirrored to a file; the model edits that file with ordinary tools; the edited
version becomes its next context. CLM appends each activated checkpoint to the active Pi branch. Reloading or reopening the session restores the committed context and includes later messages. Uncommitted drafts expire on restart. The original messages stay in the session history.

## The mirror

Before every request pi-clm writes the model-visible conversation to a private file:

```text
[[LIVE_CONTEXT version=1 revision=2 document=<nonce> baseline=<digest>]]

[[CTX_TURN document=<nonce> index=1 role=user id=1-b1ba26e534cb protected=false]]
Count lines of two commands.

[[CTX_TURN document=<nonce> index=2 role=notes id=new-tracker protected=false]]
TASK TRACKER
- ...
```

During its turn the model may rewrite that file however it likes — the intended move is a
**tidy pass**: shorten spent tool output and superseded work *where it sits*, keep every header
you retain, batch those localized patches into one write. It may also delete or reorder blocks,
insert new ones (`id=new-…`, any role label) or grow a scratchpad. Replacing everything with
plain text stays available but is the declared exception: it requires a
`[[CLM REWRITE revision=<current> document=<nonce> reason=<capacity pressure>]]` line, becomes
one `notes` block, and keeps every owner turn. A bare summary or a draft that still carries old
headers is rejected rather than taken for a rewrite. `scripts/clm-tidy.py` (in the
`clm-live-context` skill) applies checked patches and
refuses the common accidents. At the end of the turn pi-clm validates the file, keeps
untouched messages as their original objects, repairs tool-call pairs, saves the result as
a revision on the current branch, and uses it for the next request. Nothing shrinks
unless the model shrinks it; the harness only guarantees the request is legal and tells
the model how much room it has.

## What runs without the model

CLM appends a size estimate when a tool result arrives and warns when the result exceeds
10,000 text characters. The model can extract the useful evidence and tidy that result
while it is recent. CLM calibrates its estimates against provider usage on later requests.

In warning mode the same character threshold applies to text in model-visible Pi
extension messages. Extension bookkeeping, attached metadata, and CLM’s own notices
do not count. When work arrives on the same branch during a tidy, CLM preserves the
incoming messages in order after the edited prefix and checks the updated request
against the budget before activating the draft.

Once the model has had a turn to use a warned tool result, extension message, or completed reasoning block,
CLM appends a reminder with its mirror block ID. Every four completed turns it repeats
all outstanding reminders. Each reminder stays in its original position until a successful
commit edits or removes its block. A failed commit leaves the reminders available for retry.
The model saves its next work action in a continuity note before editing. The commit
confirmation repeats that action so the model can resume its task and resolve the note.

The overflow guard is opt-in. When enabled, it can replace the oldest eligible tool
results with notes pointing to saved files as the request approaches its limit.

Pi's automatic compaction is paused in CLM mode; it measures the raw transcript and would
discard the model's edits. Manual `/compact` still works, but it summarizes the raw
history and resets the projection; `/clm-tidy` instead asks the model to do the
compaction by editing its mirror, with a fixed prompt you can replace.

## The panel

`/clm` opens the panel; `/clm overview|input|edits|settings` opens a page directly
(outside the TUI it prints the page). `1–4` or `Tab` switch pages, `q` closes.

- **overview** — context size per request, the budget as a dashed line, and the points
  where an edit was accepted. It opens on the latest request; `← →` step through
  compaction points (the chart pans to keep the selection centred) and back to now; `z`
  cycles the x axis between **all** (the whole history fitted into the width, the default;
  peak per bucket), **detail** (one column per request, panning) and **turns** (one column
  per user turn); `Enter` opens a compaction point in **edits** (or, at now, the current
  input).
- **input** — how much of the raw transcript the model currently sees, and the effective
  message list.
- **edits** — per revision, every message before and after. `Enter` expands a message into
  a side-by-side diff (changed words highlighted; one column below 60 columns), `a`
  expands all, `↑ ↓` scroll through a long diff, `← →` switch revisions.
- **settings** — sizes, the guard limit and files above the settings list; `↑ ↓` select and
  `Enter` changes a setting (cycles its choices, or asks for a value). Changes apply at
  once and are saved in the session; see [configuration.md](configuration.md).

## Safety

The mirror holds conversation data (`0700`/`0600`, under the OS temp dir, removed at
shutdown). Model-editable memory is a prompt-injection surface: injected text can induce
the model to rewrite its own constraints. pi-clm keeps the real system prompt out of the
mirror and lowers authored roles to plain text, but it cannot stop a model from dropping
context it should have kept. Remote tool backends cannot see the local mirror.

## Further reading

[architecture.md](architecture.md) describes the system as implemented: the request
lifecycle, the mirror format, validation, persistence and branches, the budget, the
overflow guard, settings, the panel, and the design notes and known limitations.
