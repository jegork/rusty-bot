---
title: PR description generation
description: Automatically generate a structured PR description from the diff when it's empty or a placeholder.
---

Off by default. When enabled, Rusty Bot generates a structured PR description for human reviewers without feeding bot-written prose into the review prompt or ticket extraction.

## Enabling it

```bash
RUSTY_GENERATE_DESCRIPTION=true
```

## How it works

1. Rusty Bot snapshots the original PR metadata at the start of the run
2. If the description is empty, whitespace-only, a short placeholder (e.g. "TODO", "WIP"), or a previously bot-generated description (identified by the bot HTML marker on its own first line), it drafts an update once ticket resolution finishes (or after required model work finishes when `RUSTY_MODEL_CONCURRENCY=1`)
3. A dedicated agent produces a structured description: summary, per-file change table, breaking changes, and migration notes (sections are omitted when not applicable). Besides the diff it sees a bounded list of every changed path (with which ones were cut short or left out of the diff), the changed tests in their own section, the linked tickets' titles and acceptance criteria, and, on an exact full-history checkout, the subjects of up to ten commits reachable from the PR head but not from the checkout's copy of the target branch. Files withheld from the writer, by ignore patterns or because their names are ambiguous, are counted but never listed or shown; binary files are listed without a diff
4. For larger changes the agent may investigate before writing, read-only and on a budget picked from the diff (see below). Trivial changes, and models that reject tools, keep a single call
5. The description is updated on the PR via the platform API independently of review publication (after any title update)
6. The review and description-based ticket extraction use only author-written text — generated descriptions (including marked bot bodies on subsequent runs, even when generation is disabled) are excluded from review prompts and description parsing, while ordinary human descriptions and source branch matching remain intact. Independent provider-linked tickets are also retained as reported by the hosting platform API and may still reflect links the provider itself inferred (such as closing references).

## Investigation budget

The first matching rule sets how many model rounds the writer gets and one deadline that covers waiting for a model slot, reading evidence, and every round. A model round can make several lookups at once.

| Change                                                            | Rounds       | Deadline |
| ----------------------------------------------------------------- | ------------ | -------- |
| touches a migration path, or more than 30 files                   | 12           | 180s     |
| more than 10 files, or files in more than one top-level directory | 10           | 120s     |
| one file with at most 5 changed lines                             | 1 (no tools) | 15s      |
| at most 3 files and 60 changed lines                              | 3            | 30s      |
| anything else                                                     | 6            | 60s      |

`RUSTY_DESCRIPTION_MAX_STEPS` (a whole number from `1` to `12`) can only lower the round count; `1` turns the tools off. Other values are ignored. The last round offers no tools, so the writer has to finish with a description there. The writer can search code, read files, and search target-branch history; file reads are offered only from an exact checkout of the PR head commit. It is never offered CodeGraph lookups, even without ignore patterns: their answers are opaque text that cannot be checked for ignored or ambiguous names. The review's own CodeGraph tools are unchanged. A read returns a regular file at exactly the path named, or nothing: never a directory listing, a symbolic link's target, or another file reached through an alias such as `./a`, `a//b` or a different letter case. Across the whole run it may make at most 12 lookups, 3 at a time, and everything handed back to it, notices and refusals included, adds up to at most 48,000 characters; lookups past those limits are refused without running.

## Limitations

With a hosted-platform search (no checkout), `searchCode` sees the default branch, not the PR head, so code the PR adds will not be found; GitHub results from any other repository are dropped. Until the review is done, hosted searches only answer from what the review already searched, so the writer never spends search quota the review needs; anything else is reported as unavailable. When ignore patterns are set, the writer's lookups never read ignored paths or return them in search and history answers. A checkout that is only the merge commit is not searched at all. Without a checkout the writer reads no files, since a hosted platform's contents API can follow a link to another file. The writer searches history by content only, never by path, since a lookup scoped to one path cannot see the other side of a rename; a history list cut short by its limit is marked incomplete. Paths containing a line break or a character that stands in for undecodable bytes are left out of everything the writer sees, and a GitHub binary whose quoted name is not valid UTF-8 is dropped from the diff. The commit subjects come from the checkout's copy of the target branch, which can lag, so they may include commits already merged. An answer that does not finish on its own (a pending tool call, or output cut off by length), a malformed answer, or the deadline leaves the description unchanged. A model that rejects tools outright gets one retry without them, inside the same deadline. No other failed model call is retried, and a lookup the model asks for with arguments that do not fit the tool ends the draft rather than going back to the model.

## Safety

The bot never overwrites a human-written description. The detection is conservative — any description with meaningful prose, issue references, or structured content is left untouched, including human descriptions that quote the bot HTML marker further down. Bot-generated descriptions are identified only when the HTML marker appears as its own first line, so they can be safely regenerated on subsequent runs and excluded from review intent.
