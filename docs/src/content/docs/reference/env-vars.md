---
title: Environment variables
description: RUSTY_* variables read at runtime by the CI jobs and the local CLI.
---

Non-secret configuration lives in `RUSTY_*` env vars rather than action inputs, so the same values can be reused between the GitHub Action, the Azure DevOps task, and the GitLab CI job without duplication.

## Core

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_LLM_MODEL` | `anthropic/claude-sonnet-4-20250514` | LLM model in `provider/model` format. `openrouter/*` and `azure-openai/*` models accept an optional `:<effort>` suffix (`max`, `xhigh`, `high`, `medium`, `low`, `minimal`, `none`), also in `RUSTY_REVIEW_MODELS`, `RUSTY_JUDGE_MODEL` and `RUSTY_LLM_TRIAGE_MODEL`. See [LLM providers](/guides/llm-providers/#reasoning-effort) |
| `RUSTY_REVIEW_STYLE` | `balanced` | One of `strict`, `balanced`, `lenient`, `roast`, `thorough` |
| `RUSTY_FOCUS_AREAS` | all enabled | Comma-separated: `security,performance,bugs,style,tests,docs` |
| `RUSTY_IGNORE_PATTERNS` | — | Comma-separated globs to skip (e.g. `*.lock,dist/**`) |
| `RUSTY_MODE` | — | Set to `pipeline` in Azure Pipelines container |
| `RUSTY_FAIL_ON_CRITICAL` | `true` | Exit with code 1 when critical findings are produced |
| `RUSTY_REVIEW_DRAFTS` | `false` | Review draft PRs (skipped by default) |
| `RUSTY_INCREMENTAL_REVIEW` | `true` | Review only the diff since the previously-reviewed commit (GitHub Action) or PR iteration (Azure DevOps). Set to `false` to always review the full PR diff |
| `RUSTY_SKILLS` | on | Set to `false` to skip [repository skill](/guides/repository-skills/) discovery regardless of `.rusty-bot.json` |

## LLM provider — Anthropic / OpenAI / Google

| Variable | Description |
| --- | --- |
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `OPENAI_API_KEY` | OpenAI API key |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Google AI API key |

## LLM provider — Azure OpenAI

| Variable | Description |
| --- | --- |
| `AZURE_OPENAI_API_KEY` | Azure OpenAI API key (also accepted as `AZURE_API_KEY`) |
| `AZURE_OPENAI_RESOURCE_NAME` | Azure OpenAI resource name (API key path) |
| `RUSTY_AZURE_RESOURCE_NAME` | Azure OpenAI resource name (managed identity path) |
| `RUSTY_AZURE_DEPLOYMENT` | Azure OpenAI deployment name (managed identity path) |

The managed identity vars (`RUSTY_AZURE_*`) take priority over the API-key vars when both are set. See [LLM providers](/guides/llm-providers/) for details.

## LLM provider — OpenAI-compatible

| Variable | Description |
| --- | --- |
| `RUSTY_LLM_BASE_URL` | Base URL of an OpenAI-compatible endpoint (LiteLLM, vLLM, Ollama, …) |
| `RUSTY_LLM_API_KEY` | API key for the custom endpoint (optional for unauthenticated local instances) |

## Retries and step limits

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_LLM_MAX_RETRIES` | `2` | Max additional retries after a transient LLM error. Capped at the length of the built-in backoff schedule (2 entries today — values higher than that are silently lowered). Set to `0` to disable retries entirely. |
| `RUSTY_REVIEW_PASS_TIMEOUT_MS` | `480000` | Wall-clock budget in milliseconds for one review pass, retries included. A pass that runs out of time is aborted and counts as failed, so consensus continues with the surviving passes. Empty or invalid values (non-numeric, below `1`) fall back to `480000` (8 minutes). |
| `RUSTY_REVIEW_DEADLINE_MS` | unset | Optional review-wide budget in milliseconds, measured from the start of the review. Every pass gets at most the time remaining, and skim files whose pass hit the deadline are reported as not reviewed instead of being promoted to the deep tier. Set it a couple of minutes below your CI job's timeout. Unset or invalid = no deadline. |
| `RUSTY_LLM_MAX_STEPS` | `20` | Max tool-using steps per review pass. The last allowed step is always forced to `toolChoice: "none"`, so the model has to emit its final answer instead of ending on a tool call with no text. Empty or invalid values (non-numeric, below `1`) fall back to `20`. The cap is the only bound on the tool loop, so there is always one. |
| `RUSTY_MODEL_CONCURRENCY` | `4` | Max concurrent in-flight LLM requests per review run. Accepts integers from `1` through `32`; empty or invalid values fall back to `4`. When greater than `1`, one slot is reserved for review work so optional title and description calls cannot crowd out review requests, and queued review calls dispatch before optional ones. At `1`, optional title and description model calls are deferred until required review model calls finish so they do not consume the review timeout. |

## Temperature and top-p

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_LLM_TEMPERATURE` | provider default | Global temperature for all agents |
| `RUSTY_LLM_TOP_P` | provider default | Global top-p for all agents |
| `RUSTY_REVIEW_TEMPERATURE` | `RUSTY_LLM_TEMPERATURE` | Temperature override for the review agent |
| `RUSTY_REVIEW_MODELS` | `RUSTY_LLM_MODEL` | Comma-separated per-pass review models for consensus, e.g. `anthropic/claude-sonnet,openai/gpt-5-mini` |
| `RUSTY_REVIEW_TEMPERATURES` | `RUSTY_REVIEW_TEMPERATURE` | Comma-separated per-pass review temperatures |
| `RUSTY_REVIEW_TOP_PS` | `RUSTY_REVIEW_TOP_P` | Comma-separated per-pass review top-p values |
| `RUSTY_REVIEW_ADAPTIVE_PASSES` | `true` | Ordinary deep-review chunks use fewer consensus passes (2) while large or security-sensitive chunks keep up to 3. Set to `false` to force every chunk through the full pass count. |
| `RUSTY_CONSENSUS_PASSES` | `3` | Consensus pass count when the repo config does not set `consensusPasses`. Must be an integer from 1 to 5; anything else logs a warning and falls back to the default |
| `RUSTY_CONSENSUS_THRESHOLD` | majority of passes | Votes a finding needs to survive when the repo config does not set `consensusThreshold`. Integer >= 1, clamped to the pass count; invalid values fall back to the default |
| `RUSTY_CONSENSUS_SINGLE_VOTE_ARBITRATION` | `false` | When `true` and the judge is enabled, below-threshold findings go to the judge in a separate call instead of being dropped. Accepted findings are published; if the call fails, nothing new is published. |
| `RUSTY_CLUSTER_LINE_WINDOW` | `5` | Max line distance for two findings to join one cluster. Non-negative number; invalid or empty values fall back to the default |
| `RUSTY_CLUSTER_JACCARD` | `0.3` | Message Jaccard similarity needed to cluster findings of different categories. Must be 0-1; values outside fall back to the default |
| `RUSTY_CLUSTER_CATEGORY_JACCARD` | `0.2` | Message Jaccard similarity needed to cluster findings of the same category. Must be 0-1; values outside fall back to the default |
| `RUSTY_LOG_RAW_FINDINGS_FILE` | — | With `RUSTY_LOG_RAW_FINDINGS=true`, also append the per-pass and cluster records (including each cluster's variants) to this path as NDJSON, independent of `LOG_LEVEL`. Write failures only log a warning |
| `RUSTY_TRIAGE_TEMPERATURE` | `RUSTY_LLM_TEMPERATURE` | Temperature override for the triage agent |
| `RUSTY_JUDGE_TEMPERATURE` | `RUSTY_LLM_TEMPERATURE` | Temperature override for the judge agent |
| `RUSTY_DESCRIPTION_TEMPERATURE` | `RUSTY_LLM_TEMPERATURE` | Temperature override for the description agent |
| `RUSTY_TITLE_TEMPERATURE` | `RUSTY_LLM_TEMPERATURE` | Temperature override for the title-rename agent |

Per-agent values override the global setting; omitting any value falls back to the provider default.

## Judge pass

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_JUDGE_ENABLED` | `false` | Enable the post-generation judge / filter pass. Parsed case-insensitively (`true`/`1`/`yes`); any other non-empty value is rejected with a warning and the judge stays disabled |
| `RUSTY_JUDGE_THRESHOLD` | `6` | Minimum confidence score (0–10) to keep a finding. Values outside the range are clamped to `0`/`10` with a warning |
| `RUSTY_JUDGE_MODEL` | same as `RUSTY_LLM_MODEL` | Model for the judge (can be a cheaper model) |
| `RUSTY_DESIGN_PASS` | `false` | When `true`, whole-PR reviews add one call over the whole diff that looks only for cross-file design problems (the same concern solved several ways, duplicated logic, helpers that do not scope by their scope argument, meaningless flag combinations, locks held across I/O). Findings publish only when the judge confirms them, so this needs `RUSTY_JUDGE_ENABLED=true` |
| `RUSTY_LOG_JUDGE_SCORES` | `false` | Log every judge evaluation (not just rejections) at info level — file/line/severity/category/confidence/accepted/defaulted/reasoning. Diagnostic for calibrating `RUSTY_JUDGE_THRESHOLD` |

See [Judge / filter pass](/guides/judge-pass/).

## Cascading triage

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_LLM_TRIAGE_MODEL` | — | LLM model for triage classification; setting this enables cascading |
| `RUSTY_CASCADE_ENABLED` | auto | Explicitly enable (`true`) or disable (`false`) cascading; default is auto (enabled when triage model is set) |

See [Cascading review](/guides/cascading-review/).

## Graph-ranked context

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_GRAPH_CONTEXT` | `false` | Enable GraphSift-style ranked context selection for deep-review prompts |
| `RUSTY_GRAPH_CONTEXT_TOKEN_BUDGET` | `2000` | Hard token budget for selected dependency context |
| `RUSTY_GRAPH_CONTEXT_MAX_CANDIDATES` | `8` | Maximum directly related files to consider after ranking |

See [Graph-ranked context](/guides/graph-ranked-context/).

## OpenGrep

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_OPENGREP_RULES` | `auto` | OpenGrep config string — ruleset ID (e.g. `p/security-audit`) or path to a rule file (e.g. `.semgrep.yml`) |

See [OpenGrep pre-scan](/guides/opengrep/).

## PR description generation

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_GENERATE_DESCRIPTION` | `false` | Generate a PR description when it's empty or a placeholder |
| `RUSTY_DESCRIPTION_MAX_STEPS` | adaptive | Lowers the description writer's model-round cap, which is otherwise picked from the size and spread of the diff (1 to 12). Whole numbers from `1` to `12`; `1` turns its tools off; other values are ignored and the adaptive cap applies |

See [PR description generation](/guides/pr-description/).

## PR title rewriting

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_RENAME_TITLE_TO_CONVENTIONAL` | `false` | Rewrite non-conventional PR titles into Conventional Commits format |

See [PR title rewriting](/guides/pr-title/).

## MCP tools

| Variable | Default | Description |
| --- | --- | --- |
| `RUSTY_MCP_CONFIG` | `./mcp-servers.json` | Path to a JSON file declaring MCP servers (stdio or HTTP). Missing file disables MCP silently. |

See [MCP tools](/guides/mcp-tools/).

## Ticket integrations

| Variable | Description |
| --- | --- |
| `RUSTY_JIRA_BASE_URL` | Jira instance URL |
| `RUSTY_JIRA_EMAIL` | Jira auth email |
| `RUSTY_JIRA_API_TOKEN` | Jira API token (also exposed as the `jira-api-token` action input) |
| `RUSTY_LINEAR_API_KEY` | Linear API key (also exposed as the `linear-api-key` action input) |

See [Ticket integration](/guides/ticket-integration/).

---

For the canonical list, see
[`action.yml`](https://github.com/jegork/rusty-bot/blob/main/action.yml) and
[`.env.example`](https://github.com/jegork/rusty-bot/blob/main/.env.example) in
the repo.
