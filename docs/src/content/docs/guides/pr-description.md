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
2. If the description is empty, whitespace-only, a short placeholder (e.g. "TODO", "WIP"), or a previously bot-generated description, it drafts an update
3. A dedicated agent produces a structured description: summary, per-file change table, breaking changes, and migration notes (sections are omitted when not applicable)
4. The description is updated on the PR via the platform API independently of review publication
5. The review and ticket extraction use only author-written text — generated descriptions (including marked bot bodies on subsequent runs, even when generation is disabled) are excluded from review prompts and ticket parsing, while ordinary human descriptions, provider-linked tickets, and source branch matching remain intact

## Safety

The bot never overwrites a human-written description. The detection is conservative — any description with meaningful prose, issue references, or structured content is left untouched. Bot-generated descriptions are identified by an HTML marker, so they can be safely regenerated on subsequent runs and excluded from review intent.
