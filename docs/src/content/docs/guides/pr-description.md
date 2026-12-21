---
title: PR description generation
description: Write a short, evidence-backed reviewer briefing when a PR description is empty or a placeholder.
---

Off by default. When enabled, Rusty Bot writes a short reviewer briefing as the PR description without feeding bot-written prose into the review prompt or ticket extraction.

## Enabling it

```bash
RUSTY_GENERATE_DESCRIPTION=true
```

## How it works

1. Rusty Bot snapshots the original PR metadata at the start of the run
2. If the description is empty, whitespace-only, a short placeholder (e.g. "TODO", "WIP"), or an untouched generated description (see [Ownership](#ownership)), it drafts an update once ticket resolution finishes (or after required model work finishes when `RUSTY_MODEL_CONCURRENCY=1`). Every other description is left alone, and no tokens are spent on it. A run that cannot name the revision it reviews (no head commit, or no revision id) skips the update before any model call
3. The writer gets one complete view of the PR, chosen apart from the review's scope. A full review hands it the same diff, stamped with the revision that read was checked at. On an incremental review the earlier generated briefing is extended with only the new changes when all of these hold: it is untouched and complete (not marked partial), it was written for exactly the revision the last review covered, it holds nothing but its opening summary (its sections cite evidence the new changes cannot supply again), the platform returned the new changes in full, and, on GitHub and GitLab, the earlier head is an ancestor of the current one (a force push can drop earlier changes without any removal showing in the new diff; when the ancestry is unknown it counts as not an ancestor). Otherwise the whole PR is read once more through a read that cannot move the review's inline-comment anchors. The ancestry check and that read share one 15-second limit, and the update is skipped if the read fails, times out, comes back with nothing the writer may show, or cannot be tied to the revision under review. A full run with nothing the writer may show skips the update before any model call, so a placeholder stays as it is. The review itself always keeps its own delta
4. A dedicated agent writes a reviewer briefing rather than a file inventory (see below). Besides the diff it sees a bounded list of every changed path (with which ones were cut short or left out of the diff), the changed tests in their own section, the linked tickets' titles and acceptance criteria, and, on an exact full-history checkout, the subjects of up to ten commits reachable from the PR head but not from the checkout's copy of the target branch. Files withheld from the writer, by ignore patterns or because their names are ambiguous, are counted but never listed or shown; binary files are listed without a diff
5. For larger changes the agent may investigate before writing, read-only and on a budget picked from the diff (see below). Trivial changes, and models that reject tools, keep a single call
6. Right before the write, after any title update, the bot reads the description and head commit again and writes only when both still match what it captured at the start (and, on Azure DevOps, the reviewed iteration is still the latest). These rereads share one 15-second limit and stop when the run fails; a reread that answers late is ignored, and the run does not wait for it. Otherwise, or when a reread fails, it skips the update and logs a reason code. The write is one request and is never retried, rate-limit retries included
7. The review and description-based ticket extraction use only author-written text — generated descriptions and any body that opens with a bot marker (even when generation is disabled) are excluded from review prompts and description parsing, while ordinary human descriptions and source branch matching remain intact. Independent provider-linked tickets are also retained as reported by the hosting platform API and may still reflect links the provider itself inferred (such as closing references).

## What the description contains

The description opens with what behavior changes, then adds only the sections that apply: **Before and after**, **How it works**, **Blast radius** (at most three downstream effects), **What must hold** (the one assumption to check, marked unproven unless the cited evidence shows it), **Risks** (at most three, each with a check), **Cleared concerns**, **Breaking changes**, **Migration notes**, and **How to verify** (at most three suggested checks). A one-sentence answer is preferred to filler sections.

Every diff hunk, linked ticket and lookup result the writer is shown gets an evidence id, and every impact, risk, cleared concern, assumption and diagram edge has to cite one. Ids are checked against what that run actually supplied: claims citing anything else are dropped, a risk without a real source is left out, and an assumption only a ticket backs is shown as unproven, since a ticket says what was asked for, not what was built. A lookup gets an id only when it found something: an error, an unavailable or empty search, a missing file or an empty history gets none, and its pointer comes from the answer (the file and line found, the file read, or the commit), never from search text the model wrote. A search or history answer with several hits is kept as context without an id, since no one hit is the location a claim rests on, and an answer the output cap cut short never gets one. When a model rejects tools partway and the draft is retried without them, every lookup id is dropped, while hunk and ticket ids stay. Hunk ids are printed by the diff compressor and count against the diff budget, blank lines between files included; a hunk's labelled marker is printed only together with at least one of its lines. A ticket is cut short only when its full id and some of its own text still fit, and the coverage note counts tickets left out and tickets cut short. Each kept claim shows a pointer a reviewer can open, code before tickets, such as `src/review-pipeline.ts:712-720`, `changed test ...`, `ticket ...` or `lookup ...`. Nothing is run while writing, so a changed test is never reported as a passing one. A sentence stating how a test, build or check came out (it ran, passed or failed) is removed from the summary, any other field or item that states one is dropped, and a diagram with such a label is left out entirely. Instructions such as "Verify that the build passes" and behavior such as "The build now passes flags to Vite" or "The migration check fails when the schema is missing" are kept, while "Tests passed when run locally" is removed. This detection is a word-pattern heuristic, not a proof: unusual phrasing can slip through, and a sentence that only reads like a result can be dropped. If no opening summary is left, the draft fails and the current description is left unchanged, on incremental runs too. A full rewrite never sees the old generated text. When an incremental run extends an earlier briefing, that briefing is sent as history only: its claims have to be supported again or reported as unverified, and claims about changes the new commits revert are removed.

When input is missing, a one-line coverage note says what. It counts the changed text files the writer read only in part and those it did not read, out of all the changed text files it may read. It also counts linked tickets left out or cut short, and says when the diff itself is known to leave changes out. Files withheld on purpose and binary files are not counted. The note is about the description only: the code review reads the diff separately.

Generated text is rendered as plain text: HTML and markdown delimiters are escaped, and @-mentions, issue references, URLs and closing keywords such as `Fixes #12` are shown inert in code spans, so a generated description can neither notify anyone nor close an issue. The header and all section markup come from the renderer, never from the model. Each section is a separate block, so a size limit drops whole sections rather than cutting text mid-way.

The **How it works** section appears only when a small graph shows a relationship the text cannot, such as a request crossing several components or a lifecycle. The model never writes diagram syntax: it returns one graph of a fixed kind (flow, sequence, state or dependency) with 3 to 8 distinct node labels and 2 to 10 connections, each citing code evidence; the code they cite is listed once in a Sources line under the graph or text list, with at least one source for every connection before any extra citation. Labels are a single line of at most 48 letters, digits and spaces, with no Mermaid keywords, markup or URLs. Connections without code evidence are dropped, a repeated connection is merged, and a graph that is then too small, disconnected, points at a missing node or, for dependencies, loops is left out entirely while the rest of the description is kept. Sequences keep the order the connections were given; lifecycles may loop back to themselves. Rusty Bot generates the node ids and the syntax itself: `sequenceDiagram` for interactions, `stateDiagram-v2` for lifecycles, `flowchart TD` for decisions and `flowchart LR` for dependencies.

Rendering differs by platform. GitHub and GitLab get a fenced Mermaid block, which both render. Azure DevOps gets the same connections as a numbered text list (`1. Webhook: starts a run → Review pipeline`) until Mermaid has been checked in its pull request preview. Clients that do not render Mermaid show the fenced source as code.

A tiny fix renders as a single sentence with no heading:

```markdown
<!-- rusty-bot-description:v2 rev=3f2a9c1 head=3f2a9c1 partial=0 hash=<sha-256> -->

Whitespace-only PR bodies now qualify for generation.
```

A change that crosses a boundary names its consequence and a check:

```markdown
<!-- rusty-bot-description:v2 rev=3f2a9c1 head=3f2a9c1 partial=0 hash=<sha-256> -->

The review now uses the author's original description. Generated issue references no longer choose tickets for the same run.

## Blast radius

- **Ticket resolution:** Issues named only in a generated description are not fetched for the run that wrote them. (`src/review-pipeline.ts:712-720`)

## How to verify

- Rerun on a PR whose generated description names an issue and confirm the ticket list follows the author's text.
```

## Length limits

Azure DevOps caps a description at 4,000 characters. The final description, header included, is fitted to that before it is posted, by dropping whole sections in this order: **How it works**, **Cleared concerns**, **How to verify**, **Blast radius**, **Before and after**, **What must hold**, **Risks**. A closing note names what was left out. The summary, **Breaking changes**, **Migration notes** and the coverage note are never dropped; if they alone do not fit, nothing is posted. A fitted description is marked partial in its header, and so is one whose first prompt did not hold the whole change. That includes files withheld on purpose and files the writer looked up afterwards, even when no coverage note is shown, so the next run reads the whole PR again instead of extending the description. It also includes a diff known not to show the writer every change: a GitHub diff section the parser skips (an added or deleted text file, a bare rename or mode change, a quoted or undecodable name), a GitLab comparison that timed out or withheld a file as too large, collapsed or with no diff, an Azure DevOps change list with more pages or a file whose content could not be read, or a deleted file the diff leaves out. GitHub and GitLab declare no limit to fit.

## Investigation budget

The first matching rule sets how many model rounds the writer gets and one deadline that covers waiting for a model slot, reading evidence, and every round. A model round can make several lookups at once.

| Change                                                            | Rounds       | Deadline |
| ----------------------------------------------------------------- | ------------ | -------- |
| touches a migration path, or more than 30 files                   | 12           | 180s     |
| more than 10 files, or files in more than one top-level directory | 10           | 120s     |
| one file with at most 5 changed lines                             | 1 (no tools) | 15s      |
| at most 3 files and 60 changed lines                              | 3            | 30s      |
| anything else                                                     | 6            | 60s      |

The same rules set how much of the diff the first prompt holds, counting only the files the writer may see: about 60,000 tokens for the first row, 45,000 for the second and 30,000 for the rest, with one fifteenth of it reserved for changed tests. Models served by Ollama stay at 30,000, since Ollama cuts a prompt longer than its context window without an error. The amounts are estimates at four characters per token, and no setting changes them.

When text files are still cut short or left out, and more than one round is allowed, the writer can also read the rest of their diffs. It is told to do so before making claims about behavior or risk. This lookup answers from the diff the run already holds, so it needs no checkout and makes no platform request, and it never names a withheld file. One lookup covers up to 10 files and about 10,000 characters, and counts against the limits below. A file leaves the coverage note only when every missing line reached the model whole; a cut-off or failed lookup, a file read, a search, or a retry without tools does not count.

`RUSTY_DESCRIPTION_MAX_STEPS` (a whole number from `1` to `12`) can only lower the round count; `1` turns the tools off. Other values are ignored. The last round offers no tools, so the writer has to finish with a description there. From a checkout or a hosted platform, the writer can search code, read files, and search target-branch history; file reads are offered only from an exact checkout of the PR head commit. It is never offered CodeGraph lookups, even without ignore patterns: their answers are opaque text that cannot be checked for ignored or ambiguous names. The review's own CodeGraph tools are unchanged. A read returns a regular file at exactly the path named, or nothing: never a directory listing, a symbolic link's target, or another file reached through an alias such as `./a`, `a//b` or a different letter case. Across the whole run it may make at most 12 lookups, 3 at a time, and everything handed back to it, notices and refusals included, adds up to at most 48,000 characters; lookups past those limits are refused without running.

## Limitations

With a hosted-platform search (no checkout), `searchCode` sees the default branch, not the PR head, so code the PR adds will not be found; GitHub results from any other repository are dropped. Until the review is done, hosted searches only answer from what the review already searched, so the writer never spends search quota the review needs; anything else is reported as unavailable. When ignore patterns are set, the writer's lookups never read ignored paths or return them in search and history answers. A checkout that is only the merge commit is not searched at all. Without a checkout the writer reads no files, since a hosted platform's contents API can follow a link to another file. The writer searches history by content only, never by path, since a lookup scoped to one path cannot see the other side of a rename; a history list cut short by its limit is marked incomplete. Paths containing a line break or a character that stands in for undecodable bytes are left out of everything the writer sees, and a GitHub binary whose quoted name is not valid UTF-8 is dropped from the diff. The commit subjects come from the checkout's copy of the target branch, which can lag, so they may include commits already merged. An answer that does not finish on its own (a pending tool call, or output cut off by length), a malformed answer, or the deadline leaves the description unchanged. A model that rejects tools outright gets one retry without them, inside the same deadline. No other failed model call is retried, and a lookup the model asks for with arguments that do not fit the tool ends the draft rather than going back to the model.

## Ownership

A generated description opens with one header line that records the format version, the revision it was written for (`rev`, a commit sha, or the iteration id on Azure DevOps), the head commit, whether it is partial, and a SHA-256 checksum of those fields and the exact text below the header. Only a description whose header parses and whose checksum still matches is treated as the bot's own and may be replaced.

Any edit makes it a protected description: a rollout note added below the briefing, a changed word, added or removed whitespace (Windows line endings are the one exception), a second marker, or a header in any other format. The checksum detects edits; it is not a signature and does not prove who wrote the text.

Descriptions written before this header existed (a bare `<!-- rusty-bot-description -->` first line) are protected too and are never migrated. To have the bot write one again, clear the description by hand. A human description, including one that quotes the marker further down, is never replaced.

## Safety

The bot never replaces a description it cannot show to be its own, untouched output, and it never drops a person's text to recover a briefing.

The recheck right before the write narrows the window for a race but does not close it: none of the three platforms offers a conditional description update, so an edit saved between that recheck and the write is still overwritten. The write is tried once, so such a race costs at most that one edit, and a failed write leaves the current description in place.
