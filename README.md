# Rusty Bot

AI-powered PR review bot with configurable review styles, focus areas, and ticket compliance checking. Works with GitHub, GitLab, and Azure DevOps.

Built on the [AI SDK](https://ai-sdk.dev) (TypeScript).

## Features

- **5 review styles** — Strict, Balanced, Lenient, Roast, Thorough
- **6 focus areas** — Security, Performance, Bugs, Code Style, Test Coverage, Documentation
- **Triage-driven cascading review** — cheap model classifies files as skip/skim/deep-review, each tier gets an appropriate level of scrutiny
- **Code search on the PR head** — in CI and the local CLI the agent's `searchCode` / `getFileContext` tools read the checkout (`git grep` / `git show` on the PR head commit), so code added or renamed in the PR is found; without a checkout they fall back to the platform API
- **Tree-sitter context expansion** — hunks expand to enclosing function/class boundaries instead of fixed line counts (TS, JS, Python, Go, Java, Rust)
- **Structured summary comments** — severity table, collapsible issue details, missing tests list, files reviewed
- **Inline code comments** — findings posted directly on PR diff lines
- **Ticket compliance** — discovers linked tickets from PR description, branch name, and platform APIs (GitHub linked issues, ADO work items), then checks if requirements are addressed
- **OpenGrep pre-scan** — runs [OpenGrep](https://opengrep.dev/) SAST on changed files before LLM review, feeds findings for triage (gracefully skipped when not installed)
- **Multi-provider LLM** — OpenAI, Anthropic, Google, OpenRouter, Requesty, Azure OpenAI / AI Foundry, Ollama, or any OpenAI-compatible endpoint
- **PR description generation** — optionally write a short reviewer briefing (changed behavior, downstream effects, the assumption to check) when the description is empty or a placeholder (off by default)
- **Scope creep detection** — optionally list changes in the diff that fall outside the PR's stated intent (title, description, linked tickets) in a dedicated summary section (off by default; enable with `RUSTY_FLAG_SCOPE_CREEP=true`)
- **Risk assessment** — optionally rate each PR low, medium or high from three answers (who is affected if it is wrong, how it would be noticed, whether a redeploy undoes it). The level is derived in code from the answers, shown in the summary, and compared with the author's `risk:` label on Azure DevOps: a higher bot rating opens an active thread with the reasoning; a missing label fails the task (off until a repo adds a `risk` section to `.rusty-bot.json`, which enables assessment and label enforcement together, or the pipeline sets `RUSTY_RISK_ASSESSMENT=true`). The repo can also set its own [level rules](#risk-level-rules) and [required reviewers per level](#actions-per-level)
- **Incremental review** — on subsequent pushes the bot reviews only the diff since the previously-reviewed state (commit on GitHub/GitLab, PR iteration on Azure DevOps) instead of the entire PR, cutting tokens on multi-commit PRs. The previous summary, recommendation, and surfaced findings are carried forward so the agent keeps PR-wide context without re-reading the full diff (on by default; opt out with `RUSTY_INCREMENTAL_REVIEW=false`)
- **GitHub + GitLab + Azure DevOps + local CLI** — a drop-in GitHub Action, pipeline task for Azure DevOps, GitLab CI job, or a `rusty-bot` CLI that runs reviews against any local git repo

## Quick Start

Rusty Bot runs as a one-shot job inside your CI: pick [GitHub Action Setup](#github-action-setup), [Azure DevOps Pipeline Setup](#azure-devops-pipeline-setup) or [GitLab CI Setup](#gitlab-ci-setup). To review a local branch from your terminal, see [Local CLI](#local-cli).

## Project Structure

```
packages/
├── core/           # shared review engine
│   ├── src/
│   │   ├── agent/      # AI SDK review agent, judge/filter pass, prompt templates, Zod output schema
│   │   ├── analysis/   # pure analysis of consensus raw-findings ndjson (`rusty-bot analyze-findings`)
│   │   ├── diff/       # unified diff parser, tree-sitter context expansion, file filter, token-aware compression
│   │   ├── formatter/  # summary comment + inline comment markdown renderers
│   │   ├── triage/     # file classification for cascading review (skip/skim/deep-review)
│   │   ├── tickets/    # ticket ref extraction, providers (GitHub/Jira/Linear/ADO)
│   │   ├── opengrep/   # OpenGrep SAST runner and JSON output parser
│   │   └── types.ts    # shared type definitions
│   └── src/prompts/    # externalized prompt templates (styles + focus areas)
├── github/         # GitHub provider library (used by github-action)
├── github-action/  # One-shot CLI driven by GitHub Actions env + event payload
├── azure-devops/   # Azure DevOps pipeline task (Docker entrypoint)
├── gitlab/         # GitLab CI task — provider + CLI driven by CI_MERGE_REQUEST_* env
└── cli/            # `rusty-bot` CLI for local terminal-based reviews against any git repo
```

## GitHub Action Setup

The repo publishes a Docker-based GitHub Action. Drop it into any repo to get AI review on pull requests without hosting anything — reviews run on the GitHub-hosted runner, authenticated with the built-in `GITHUB_TOKEN`.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened]

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
      contents: read
      issues: read
    steps:
      - uses: actions/checkout@v4
      - uses: jegork/rusty-bot@v1
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
        env:
          RUSTY_LLM_MODEL: anthropic/claude-sonnet-4-20250514
          RUSTY_REVIEW_STYLE: balanced
          RUSTY_FOCUS_AREAS: security,bugs,performance
          RUSTY_FAIL_ON_CRITICAL: "true"
```

The `actions/checkout` step gives the reviewer read-only search over the PR's code; without it the agent falls back to the GitHub code-search API, which only sees the default branch. The default `fetch-depth: 1` is enough — the Action fetches the PR head commit itself with the same `GITHUB_TOKEN`.

**Required permissions** (set on the job, not the whole workflow):

- `pull-requests: write` — post summary and inline review comments
- `issues: read` — read linked issues for ticket compliance
- `contents: read` — read the diff and convention file from the target branch

**Action inputs** (secret-bearing only — everything else flows through `env:`):

| Input                  | Notes                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `github-token`         | Defaults to `${{ github.token }}`; the built-in token works when the `permissions:` block above is set           |
| `anthropic-api-key`    | Required when `RUSTY_LLM_MODEL` targets an `anthropic/*` model                                                   |
| `openai-api-key`       | Required when `RUSTY_LLM_MODEL` targets an `openai/*` model                                                      |
| `google-api-key`       | Required when `RUSTY_LLM_MODEL` targets a `google/*` model                                                       |
| `azure-openai-api-key` | Required when `RUSTY_LLM_MODEL` targets an `azure-openai/*` model                                                |
| `llm-api-key`          | API key for an OpenAI-compatible endpoint (set together with `RUSTY_LLM_BASE_URL`, e.g. LiteLLM, Requesty, vLLM) |
| `jira-api-token`       | Enable Jira ticket compliance (combine with `RUSTY_JIRA_BASE_URL` + `RUSTY_JIRA_EMAIL` env)                      |
| `linear-api-key`       | Enable Linear ticket compliance                                                                                  |

Everything else — `RUSTY_REVIEW_STYLE`, `RUSTY_FOCUS_AREAS`, `RUSTY_LLM_MODEL`, `RUSTY_JUDGE_*`, `RUSTY_LLM_TRIAGE_MODEL`, temperatures, `RUSTY_OPENGREP_RULES`, `RUSTY_REVIEW_DRAFTS`, etc. — is set per-step via `env:`. See the env-var table below for the full list.

The Action runs inside the published Docker image (`ghcr.io/jegork/rusty-bot:latest`), which includes OpenGrep. First run in a repo adds ~20–40s for the image pull; subsequent runs are cached by the runner.

**Skipped events:** the Action exits early with no error for `closed`/`labeled`/`unlabeled`/`assigned`/`unassigned` and for draft PRs (unless `review-drafts: "true"`).

## Azure DevOps Pipeline Setup

Rusty Bot runs inside a container in Azure Pipelines. The pipeline env vars (`SYSTEM_PULLREQUEST_*`, etc.) are automatically available inside the container.

```yaml
trigger: none

pr:
  branches:
    include:
      - main

pool:
  vmImage: ubuntu-latest

container:
  image: ghcr.io/jegork/rusty-bot:latest
  env:
    RUSTY_MODE: pipeline

steps:
  - script: node /app/packages/azure-devops/dist/cli.js
    displayName: Rusty Bot PR Review
    env:
      SYSTEM_ACCESSTOKEN: $(System.AccessToken)
      RUSTY_LLM_MODEL: $(RUSTY_LLM_MODEL)
      ANTHROPIC_API_KEY: $(ANTHROPIC_API_KEY)
      RUSTY_REVIEW_STYLE: $(RUSTY_REVIEW_STYLE)
      RUSTY_FOCUS_AREAS: $(RUSTY_FOCUS_AREAS)
      RUSTY_FAIL_ON_CRITICAL: "true"
```

The pipeline's default `checkout: self` is used automatically: the reviewer searches the PR's code with `git grep` on the PR head commit, fetching that commit with `$(System.AccessToken)` when the shallow merge-commit checkout lacks it. `fetchDepth: 0` is **not** required.

Set `RUSTY_LLM_MODEL`, `ANTHROPIC_API_KEY`, and other variables as pipeline variables in Azure DevOps. For Azure OpenAI with managed identity, replace the API key vars with `RUSTY_AZURE_RESOURCE_NAME` and `RUSTY_AZURE_DEPLOYMENT`.

The task exits with code 1 when critical issues are found (configurable via `RUSTY_FAIL_ON_CRITICAL`), which can gate PR merges.

## GitLab CI Setup

Rusty Bot ships with a GitLab CI integration that runs as a job inside the published Docker image. The job reads GitLab's predefined `CI_*` variables (`CI_MERGE_REQUEST_IID`, `CI_PROJECT_PATH`, `CI_API_V4_URL`) so there's nothing to configure beyond a token and an LLM key. See [`gitlab-ci-example.yml`](./gitlab-ci-example.yml) for the full snippet.

```yaml
rusty-bot-review:
  stage: test
  image: ghcr.io/jegork/rusty-bot:latest
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables:
    RUSTY_MODE: gitlab
    RUSTY_LLM_MODEL: anthropic/claude-sonnet-4-20250514
    RUSTY_REVIEW_STYLE: balanced
    RUSTY_FOCUS_AREAS: security,bugs,performance
    RUSTY_FAIL_ON_CRITICAL: "true"
  script:
    - node /app/packages/gitlab/dist/cli.js
```

**Authentication:** Set `RUSTY_GITLAB_TOKEN` to a [project access token](https://docs.gitlab.com/ee/user/project/settings/project_access_tokens.html) with the `api` scope as a CI/CD variable (Settings → CI/CD → Variables). `CI_JOB_TOKEN` is read-only on most installs and cannot post MR notes or discussions. [Repository skills](#repository-skills) also need `RUSTY_GITLAB_TOKEN`: GitLab does not let a job token list repository folders (`repository/tree`), so with only `CI_JOB_TOKEN` skill discovery is skipped and the `skills` log event says so.

**LLM key:** Set the matching key for your chosen provider as a CI/CD variable too (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, etc.).

**Self-hosted GitLab:** No extra config needed — `CI_API_V4_URL` is populated by the runner. Set `RUSTY_GITLAB_API_URL` only when invoking the CLI outside of GitLab CI.

**What the bot does on GitLab:**

- Posts a structured summary as an MR note (severity table, missing tests, ticket compliance)
- Posts inline review comments on the MR diff via the discussions API
- Updates the MR title/description when `RUSTY_RENAME_TITLE_TO_CONVENTIONAL=true` or `RUSTY_GENERATE_DESCRIPTION=true`
- Resolves linked closing issues (`Closes #123`) via the GitLab `closes_issues` endpoint
- Supports incremental review via head SHA — subsequent pushes only review the delta
- Searches the MR's code in the job's checkout at `CI_PROJECT_DIR`, falling back to the GitLab API when it is missing

The job exits with code 1 when critical issues are found (configurable via `RUSTY_FAIL_ON_CRITICAL`), which can gate MR merges when the job is on the merge train or required.

## Local CLI

The `@rusty-bot/cli` package adds a `rusty-bot` binary that runs the review pipeline against a local git repo with no GitHub/Azure DevOps harness. Useful for previewing what the bot would say on a branch before opening a PR, scripting reviews in pre-commit/pre-push hooks, or running the bot in CI environments that aren't GitHub or Azure DevOps.

```bash
# from the repo root, after pnpm install + pnpm -r build
pnpm --filter @rusty-bot/cli start -- --base main --head HEAD

# or, after npm/pnpm linking the bin
rusty-bot --repo /path/to/repo --base main --head feature-branch --format markdown
```

The CLI reuses the same review engine, prompts, triage, MCP wiring, convention-file loading, and judge pass as the GitHub/Azure DevOps harnesses. Comment-posting is a no-op — findings are printed to stdout (markdown summary + collapsible inline findings, or JSON).

**Flags:**

| Flag                 | Description                                                                | Default    |
| -------------------- | -------------------------------------------------------------------------- | ---------- |
| `--repo <path>`      | path to the git repo                                                       | cwd        |
| `--base <ref>`       | base ref to diff against                                                   | `main`     |
| `--head <ref>`       | head ref to review                                                         | `HEAD`     |
| `--style <style>`    | `strict` \| `balanced` \| `lenient` \| `roast` \| `thorough`               | `balanced` |
| `--focus <list>`     | comma-separated focus areas (`security,performance,bugs,style,tests,docs`) | all        |
| `--ignore <list>`    | comma-separated glob patterns to skip                                      | —          |
| `--format <fmt>`     | `markdown` or `json`                                                       | `markdown` |
| `--fail-on-critical` | exit non-zero when any critical finding is present                         | off        |
| `-h`, `--help`       | show help text                                                             | —          |

**Environment:**

The CLI reads the same env vars as the other harnesses — `RUSTY_LLM_MODEL`, the matching provider API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.), `RUSTY_LLM_TRIAGE_MODEL`, `RUSTY_CASCADE_ENABLED`, `RUSTY_JUDGE_*`, `RUSTY_OPENGREP_RULES`, MCP server configs, etc. See the [Configuration](#configuration) section for the full list.

**Repo config and skills:** the CLI reads `.rusty-bot.json` and discovers [repository skills](#repository-skills) on the `--base` ref, the same way CI reads them from the target branch. A malformed `.rusty-bot.json` therefore fails a local run too, naming the file.

**`searchCode` tool:** the CLI searches the commit `--head` resolves to with `git grep`, the same backend the CI handlers use on their checkout. PR-mutation methods (post comment, update title/description, etc.) are no-ops in the CLI since there is no PR to mutate.

## Configuration

### Environment Variables

| Variable                             | Description                                                                                                                                                                                                                                                                                                                                                                                                                                            | Default                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| `RUSTY_LLM_MODEL`                    | LLM model in `provider/model` format. `openrouter/*` and `azure-openai/*` models accept an optional `:<effort>` suffix, see [Reasoning effort](#reasoning-effort)                                                                                                                                                                                                                                                                                      | `anthropic/claude-sonnet-4-20250514`    |
| `OPENAI_API_KEY`                     | OpenAI API key                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                                       |
| `ANTHROPIC_API_KEY`                  | Anthropic API key                                                                                                                                                                                                                                                                                                                                                                                                                                      | —                                       |
| `GOOGLE_GENERATIVE_AI_API_KEY`       | Google AI API key                                                                                                                                                                                                                                                                                                                                                                                                                                      | —                                       |
| `RUSTY_REVIEW_STYLE`                 | default review style                                                                                                                                                                                                                                                                                                                                                                                                                                   | `balanced`                              |
| `RUSTY_FOCUS_AREAS`                  | comma-separated focus areas                                                                                                                                                                                                                                                                                                                                                                                                                            | all enabled                             |
| `RUSTY_IGNORE_PATTERNS`              | comma-separated glob patterns to skip                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                       |
| `RUSTY_FAIL_ON_CRITICAL`             | exit 1 on critical findings (pipeline/action mode)                                                                                                                                                                                                                                                                                                                                                                                                     | `true`                                  |
| `RUSTY_REVIEW_DRAFTS`                | review draft PRs in GitHub Action mode                                                                                                                                                                                                                                                                                                                                                                                                                 | `false`                                 |
| `RUSTY_INCREMENTAL_REVIEW`           | review only the diff since the last reviewed commit (GitHub, GitLab) or PR iteration (Azure DevOps); previous summary + findings are carried forward as context                                                                                                                                                                                                                                                                                        | `true`                                  |
| `RUSTY_LLM_HEADERS_TIMEOUT_MS`       | undici headers timeout for outbound `fetch` (LLM router + provider APIs) — raised above the 300s default to accommodate slow upstream models on large prompts                                                                                                                                                                                                                                                                                          | `600000`                                |
| `RUSTY_LLM_BODY_TIMEOUT_MS`          | undici body timeout for outbound `fetch`; resets per chunk so generations longer than this still complete as long as chunks keep arriving                                                                                                                                                                                                                                                                                                              | `600000`                                |
| `RUSTY_OLLAMA_BASE_URL`              | base URL for the `ollama/*` provider — set to `https://ollama.com` for [Ollama Cloud](https://ollama.com), or a remote host for self-hosted Ollama                                                                                                                                                                                                                                                                                                     | `http://127.0.0.1:11434`                |
| `RUSTY_OLLAMA_API_KEY`               | bearer token for the `ollama/*` provider (required for Ollama Cloud, ignored for unauthenticated local instances); falls back to `OLLAMA_API_KEY`                                                                                                                                                                                                                                                                                                      | —                                       |
| `RUSTY_LOG_AGENT_STEPS`              | when `true`, log a line per agent step (`stepNumber`, `finishReason`, `toolCallCount`, `toolNames`, token usage); diagnostic for slow / tool-looping passes                                                                                                                                                                                                                                                                                            | `false`                                 |
| `RUSTY_LOG_RAW_FINDINGS`             | when `true`, log each consensus pass's findings before clustering (file/line/severity/category/message); diagnostic for tuning Jaccard / line-proximity thresholds                                                                                                                                                                                                                                                                                     | `false`                                 |
| `RUSTY_LOG_RAW_FINDINGS_FILE`        | with `RUSTY_LOG_RAW_FINDINGS=true`, also append the per-pass and cluster records (with each cluster's variants) to this path as NDJSON, regardless of `LOG_LEVEL`; write failures only warn                                                                                                                                                                                                                                                            | —                                       |
| `RUSTY_CONSENSUS_PASSES`             | consensus pass count when the repo config does not set `consensusPasses` (integer 1-5; anything else warns and uses the default)                                                                                                                                                                                                                                                                                                                       | `3`                                     |
| `RUSTY_CONSENSUS_THRESHOLD`          | votes needed for a finding to survive when the repo config does not set `consensusThreshold` (integer >= 1, clamped to the pass count)                                                                                                                                                                                                                                                                                                                 | majority                                |
| `RUSTY_CLUSTER_LINE_WINDOW`          | max line distance for findings to join one cluster                                                                                                                                                                                                                                                                                                                                                                                                     | `5`                                     |
| `RUSTY_CLUSTER_JACCARD`              | message Jaccard similarity needed to cluster findings of different categories (0-1; values outside use the default)                                                                                                                                                                                                                                                                                                                                    | `0.3`                                   |
| `RUSTY_CLUSTER_CATEGORY_JACCARD`     | message Jaccard similarity needed to cluster findings of the same category (0-1; values outside use the default)                                                                                                                                                                                                                                                                                                                                       | `0.2`                                   |
| `RUSTY_LOG_JUDGE_SCORES`             | when `true`, log every judge evaluation (not just rejections) at info level — file/line/severity/category/confidence/accepted/defaulted/reasoning; diagnostic for calibrating `RUSTY_JUDGE_THRESHOLD`                                                                                                                                                                                                                                                  | `false`                                 |
| `RUSTY_JIRA_BASE_URL`                | Jira instance URL                                                                                                                                                                                                                                                                                                                                                                                                                                      | —                                       |
| `RUSTY_JIRA_EMAIL`                   | Jira auth email                                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                       |
| `RUSTY_JIRA_API_TOKEN`               | Jira API token                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                                       |
| `RUSTY_LINEAR_API_KEY`               | Linear API key                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                                       |
| `RUSTY_GITLAB_TOKEN`                 | GitLab project/personal access token (`api` scope) used by the GitLab CI job                                                                                                                                                                                                                                                                                                                                                                           | falls back to `CI_JOB_TOKEN`            |
| `RUSTY_GITLAB_API_URL`               | GitLab API v4 base URL (override for self-hosted; defaults to `CI_API_V4_URL`)                                                                                                                                                                                                                                                                                                                                                                         | —                                       |
| `RUSTY_GITLAB_PROJECT_PATH`          | Override `CI_PROJECT_PATH` when invoking the GitLab CLI outside of GitLab CI                                                                                                                                                                                                                                                                                                                                                                           | —                                       |
| `RUSTY_GITLAB_MR_IID`                | Override `CI_MERGE_REQUEST_IID` when invoking the GitLab CLI outside of GitLab CI                                                                                                                                                                                                                                                                                                                                                                      | —                                       |
| `AZURE_OPENAI_API_KEY`               | Azure OpenAI API key (or `AZURE_API_KEY`)                                                                                                                                                                                                                                                                                                                                                                                                              | —                                       |
| `AZURE_OPENAI_RESOURCE_NAME`         | Azure OpenAI resource name                                                                                                                                                                                                                                                                                                                                                                                                                             | —                                       |
| `RUSTY_AZURE_RESOURCE_NAME`          | Azure OpenAI resource (managed identity mode)                                                                                                                                                                                                                                                                                                                                                                                                          | —                                       |
| `RUSTY_AZURE_DEPLOYMENT`             | Azure OpenAI deployment (managed identity mode)                                                                                                                                                                                                                                                                                                                                                                                                        | —                                       |
| `RUSTY_AZURE_FOUNDRY_RESOURCE_NAME`  | Azure AI Foundry resource for non-OpenAI models (managed identity mode)                                                                                                                                                                                                                                                                                                                                                                                | —                                       |
| `RUSTY_AZURE_FOUNDRY_DEPLOYMENT`     | Azure AI Foundry deployment for non-OpenAI models (managed identity mode)                                                                                                                                                                                                                                                                                                                                                                              | —                                       |
| `RUSTY_AZURE_ANTHROPIC_BASE_URL`     | Azure AI Foundry Anthropic endpoint (e.g. `https://<resource>.services.ai.azure.com/anthropic/v1`)                                                                                                                                                                                                                                                                                                                                                     | —                                       |
| `RUSTY_AZURE_ANTHROPIC_API_KEY`      | Foundry API key for the Anthropic deployment (or `AZURE_ANTHROPIC_API_KEY`)                                                                                                                                                                                                                                                                                                                                                                            | —                                       |
| `RUSTY_AZURE_ANTHROPIC_DEPLOYMENT`   | Foundry deployment name (managed identity / Entra ID mode)                                                                                                                                                                                                                                                                                                                                                                                             | —                                       |
| `RUSTY_LLM_BASE_URL`                 | OpenAI-compatible endpoint URL (e.g. LiteLLM)                                                                                                                                                                                                                                                                                                                                                                                                          | —                                       |
| `RUSTY_LLM_API_KEY`                  | API key for custom endpoint                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                       |
| `RUSTY_JUDGE_ENABLED`                | enable post-generation judge/filter pass                                                                                                                                                                                                                                                                                                                                                                                                               | `false`                                 |
| `RUSTY_JUDGE_THRESHOLD`              | minimum confidence score (0–10) to keep a finding                                                                                                                                                                                                                                                                                                                                                                                                      | `6`                                     |
| `RUSTY_JUDGE_MODEL`                  | model for the judge (can be cheaper than reviewer)                                                                                                                                                                                                                                                                                                                                                                                                     | same as `RUSTY_LLM_MODEL`               |
| `RUSTY_DESIGN_PASS`                  | when `true`, whole-PR reviews add one call that looks only for cross-file design problems; needs the judge. See [Design consistency pass](#design-consistency-pass)                                                                                                                                                                                                                                                                                    | `false`                                 |
| `RUSTY_LLM_TRIAGE_MODEL`             | LLM model for triage classification (enables cascading)                                                                                                                                                                                                                                                                                                                                                                                                | —                                       |
| `RUSTY_CASCADE_ENABLED`              | explicitly enable/disable cascading (`true`/`false`)                                                                                                                                                                                                                                                                                                                                                                                                   | auto (enabled when triage model is set) |
| `RUSTY_OPENGREP_RULES`               | OpenGrep config string (ruleset or path to rule file)                                                                                                                                                                                                                                                                                                                                                                                                  | `auto`                                  |
| `RUSTY_CODEGRAPH`                    | experimental: when `true`, index the PR head with CodeGraph and give deep-review passes the `exploreCode` and `findSymbol` tools, see [CodeGraph Tools](#codegraph-tools-experimental)                                                                                                                                                                                                                                                                 | `false`                                 |
| `RUSTY_SKILLS`                       | set to `false` to skip [repository skill](#repository-skills) discovery whatever `.rusty-bot.json` says                                                                                                                                                                                                                                                                                                                                                | on                                      |
| `RUSTY_CODEGRAPH_INDEX_TIMEOUT_MS`   | how long indexing may take before the review continues without the CodeGraph tools                                                                                                                                                                                                                                                                                                                                                                     | `120000`                                |
| `RUSTY_GENERATE_DESCRIPTION`         | generate PR description when empty/placeholder                                                                                                                                                                                                                                                                                                                                                                                                         | `false`                                 |
| `RUSTY_DESCRIPTION_MAX_STEPS`        | lowers the description writer's adaptive cap on model rounds (whole numbers `1`–`12`; `1` turns its tools off; other values are ignored), see [PR Description Generation](#pr-description-generation)                                                                                                                                                                                                                                                  | adaptive                                |
| `RUSTY_RENAME_TITLE_TO_CONVENTIONAL` | rewrite non-conventional PR titles into Conventional Commits format                                                                                                                                                                                                                                                                                                                                                                                    | `false`                                 |
| `RUSTY_FLAG_SCOPE_CREEP`             | list changes that fall outside the PR's stated intent in a "Scope Creep" section of the summary comment                                                                                                                                                                                                                                                                                                                                                | `false`                                 |
| `RUSTY_RISK_ASSESSMENT`              | ask the review to rate the PR's risk (who is affected, how a defect would be noticed, whether a redeploy undoes it) and compare it with the author's `risk:` label. The label comparison needs a provider with label support (Azure DevOps today); other platforms get the assessment in the summary. Fallback for repos without a `risk` section in `.rusty-bot.json`                                                                                 | `false`                                 |
| `RUSTY_RISK_LABEL_PREFIX`            | PR label prefix the author's level is read from (`risk:low`, `risk:medium`, `risk:high`)                                                                                                                                                                                                                                                                                                                                                               | `risk:`                                 |
| `RUSTY_RISK_REQUIRE_LABEL`           | with risk assessment on, exit 1 when the PR carries no (or more than one) risk label                                                                                                                                                                                                                                                                                                                                                                   | `true`                                  |
| `RUSTY_LLM_MAX_RETRIES`              | application-level retries on transient LLM errors (max 2)                                                                                                                                                                                                                                                                                                                                                                                              | `2`                                     |
| `RUSTY_LLM_MAX_STEPS`                | cap on multi-step tool-using trajectories per review pass. The final allowed step is forced to `toolChoice: "none"` so the model has to emit text (and therefore structured output), which avoids tool-happy models — Anthropic in particular — terminating with `finishReason: "tool-calls"` and zero text. Unset, empty or invalid = 20. The cap is the only bound on the tool loop, so there is always one.                                         | `20`                                    |
| `RUSTY_REVIEW_PASS_TIMEOUT_MS`       | wall-clock budget in milliseconds for one review pass, including its retries. A pass that runs out of time is aborted and counts as failed, so consensus continues with the surviving passes. Unset, empty, non-numeric or below `1` = `480000` (8 minutes).                                                                                                                                                                                           | `480000`                                |
| `RUSTY_REVIEW_DEADLINE_MS`           | optional review-wide budget in milliseconds, measured from the start of the review. Every pass gets at most the time remaining; skim files whose pass hit the deadline are reported as not reviewed instead of being promoted to the deep tier. Unset or invalid = no deadline.                                                                                                                                                                        | unset                                   |
| `RUSTY_MODEL_CONCURRENCY`            | max concurrent in-flight LLM requests per review run (integers `1`–`32`; empty or invalid = `4`). When greater than `1`, one slot is reserved for review work so optional title and description generation never crowd out review calls; waiting review calls dispatch ahead of optional ones. At `1`, optional title and description model calls are deferred until required review model work finishes so they cannot eat into the review timeout.   | `4`                                     |
| `RUSTY_LLM_STRUCTURING_MODEL`        | model id for a separate structuring pass (e.g. `azure-openai/gpt-5.4-mini`). When set, the review model writes freeform prose with tools available and no schema pressure, and a cheap structuring model translates the prose into the required JSON. Eliminates the entire class of "model terminates with tool-calls and zero text" failures since the review model is no longer on the schema-output path. Adds one cheap LLM call per review pass. | —                                       |
| `RUSTY_LLM_JSON_PROMPT_INJECTION`    | comma-separated model IDs (or `prefix*` wildcards) to force-on prompt-injected JSON output, overriding the auto-detected default                                                                                                                                                                                                                                                                                                                       | —                                       |
| `RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT` | comma-separated model IDs (or `prefix*` wildcards) to force-on native `json_schema` structured output, overriding the auto-detected default                                                                                                                                                                                                                                                                                                            | —                                       |
| `RUSTY_LLM_DISABLE_THINKING`         | comma-separated `azure-foundry/<deployment>` IDs (or `prefix*` wildcards) to send `thinking: { type: "disabled" }` on chat-completions requests. Useful for Moonshot Kimi K2 deployments whose thinking trace eats the output budget and causes JSON truncation. Only takes effect on `azure-foundry/*` configs.                                                                                                                                       | —                                       |
| `RUSTY_LLM_TEMPERATURE`              | global LLM temperature                                                                                                                                                                                                                                                                                                                                                                                                                                 | provider default                        |
| `RUSTY_LLM_TOP_P`                    | global LLM top-p                                                                                                                                                                                                                                                                                                                                                                                                                                       | provider default                        |
| `RUSTY_REVIEW_TEMPERATURE`           | temperature override for the review agent                                                                                                                                                                                                                                                                                                                                                                                                              | `RUSTY_LLM_TEMPERATURE`                 |
| `RUSTY_TRIAGE_TEMPERATURE`           | temperature override for the triage agent                                                                                                                                                                                                                                                                                                                                                                                                              | `RUSTY_LLM_TEMPERATURE`                 |
| `RUSTY_JUDGE_TEMPERATURE`            | temperature override for the judge agent                                                                                                                                                                                                                                                                                                                                                                                                               | `RUSTY_LLM_TEMPERATURE`                 |
| `RUSTY_DESCRIPTION_TEMPERATURE`      | temperature override for the description agent                                                                                                                                                                                                                                                                                                                                                                                                         | `RUSTY_LLM_TEMPERATURE`                 |
| `RUSTY_TITLE_TEMPERATURE`            | temperature override for the title-rename agent                                                                                                                                                                                                                                                                                                                                                                                                        | `RUSTY_LLM_TEMPERATURE`                 |

### LLM Provider Configuration

Rusty Bot supports eight ways to connect to an LLM, resolved in this order:

**1. Azure OpenAI with API key** — for Azure AI Foundry GPT deployments:

```bash
RUSTY_LLM_MODEL=azure-openai/gpt-5.3-codex
AZURE_OPENAI_API_KEY=your-key
AZURE_OPENAI_RESOURCE_NAME=ai-code-review-foundry
```

The resource name is the subdomain from your endpoint URL (e.g. `https://ai-code-review-foundry.cognitiveservices.azure.com` → `ai-code-review-foundry`). Uses `@ai-sdk/azure` directly with the Responses API (`/v1/responses`).

**2. Azure OpenAI with Managed Identity** — no API keys needed when running on Azure:

```bash
RUSTY_AZURE_RESOURCE_NAME=my-openai-resource
RUSTY_AZURE_DEPLOYMENT=gpt-4o
```

Uses `DefaultAzureCredential` from `@azure/identity`, which automatically picks up managed identity in Azure VMs, AKS, App Service, Azure Functions, and Azure Pipelines. Also works with `az login` locally.

**3. Non-OpenAI models on Azure AI Foundry with API key** — Kimi, Llama, Mistral, etc. served from the Foundry endpoint but only reachable via Chat Completions:

```bash
RUSTY_LLM_MODEL=azure-foundry/Kimi-K2.6
AZURE_OPENAI_API_KEY=your-key
AZURE_OPENAI_RESOURCE_NAME=ai-code-review-foundry
```

Identical config to `azure-openai/`, but routes through `/v1/chat/completions` instead of `/v1/responses` because non-OpenAI Foundry models don't support the Responses API. Use this prefix whenever the deployment isn't a first-party OpenAI model.

**4. Non-OpenAI models on Azure AI Foundry with Managed Identity**:

```bash
RUSTY_AZURE_FOUNDRY_RESOURCE_NAME=ai-code-review-foundry
RUSTY_AZURE_FOUNDRY_DEPLOYMENT=Kimi-K2.6
```

Same `DefaultAzureCredential` path as the OpenAI MI mode, but kept on separate env vars so the two can coexist on the same machine.

**5. Anthropic on Azure AI Foundry with API key** — for Claude deployments served from Foundry's Models-as-a-Service:

```bash
RUSTY_LLM_MODEL=azure-anthropic/claude-sonnet-4-5
RUSTY_AZURE_ANTHROPIC_BASE_URL=https://my-foundry.services.ai.azure.com/anthropic/v1
RUSTY_AZURE_ANTHROPIC_API_KEY=your-foundry-key
```

The deployment after `azure-anthropic/` must match the deployment name in Foundry. The base URL is the resource's Anthropic endpoint up to and including `/v1` — `@ai-sdk/anthropic` appends `/messages` itself. Uses `@ai-sdk/anthropic` with a custom `baseURL`, so Anthropic features like prompt caching and tool use work unchanged.

**6. Anthropic on Azure AI Foundry with Entra ID** — managed identity / `az login`, no API key:

```bash
RUSTY_AZURE_ANTHROPIC_BASE_URL=https://my-foundry.services.ai.azure.com/anthropic/v1
RUSTY_AZURE_ANTHROPIC_DEPLOYMENT=claude-sonnet-4-5
```

Uses `DefaultAzureCredential` to fetch a fresh token (scope `https://cognitiveservices.azure.com/.default`) for every request, just like the Azure OpenAI managed identity path.

**7. OpenAI-compatible endpoint** — for LiteLLM, vLLM, or any proxy:

```bash
RUSTY_LLM_BASE_URL=http://localhost:4000/v1
RUSTY_LLM_MODEL=gpt-4o
RUSTY_LLM_API_KEY=optional-key
```

**8. Ollama (local or [Ollama Cloud](https://ollama.com))** — uses the native [`ai-sdk-ollama`](https://www.npmjs.com/package/ai-sdk-ollama) provider, so it supports tool calling and can be mixed per-pass with other providers in `RUSTY_REVIEW_MODELS`:

```bash
# local Ollama (default)
RUSTY_LLM_MODEL=ollama/llama3.2

# Ollama Cloud
RUSTY_LLM_MODEL=ollama/gpt-oss:120b
RUSTY_OLLAMA_BASE_URL=https://ollama.com
RUSTY_OLLAMA_API_KEY=...   # get one at https://ollama.com/account
```

To mix Ollama with other providers in a consensus ensemble:

```bash
RUSTY_OLLAMA_BASE_URL=https://ollama.com
RUSTY_OLLAMA_API_KEY=...
RUSTY_REVIEW_MODELS=anthropic/claude-sonnet-4-5,ollama/gpt-oss:120b,requesty/google/gemini-3.1-pro
```

Structured output: by default Ollama uses prompt-injected JSON via the structuring model (set `RUSTY_LLM_STRUCTURING_MODEL` to a known-good model like `requesty/google/gemini-3.1-flash-lite-preview`). Opt into native JSON schema for specific models with `RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT=ollama/gpt-oss*`.

**9. Direct provider API keys (default)**:

```bash
RUSTY_LLM_MODEL=anthropic/claude-sonnet-4-20250514
ANTHROPIC_API_KEY=sk-ant-...
```

Supported prefixes and the key each one reads:

| Prefix        | Example                                | API key                        |
| ------------- | -------------------------------------- | ------------------------------ |
| `anthropic/`  | `anthropic/claude-sonnet-4-5`          | `ANTHROPIC_API_KEY`            |
| `openai/`     | `openai/gpt-5-mini`                    | `OPENAI_API_KEY`               |
| `google/`     | `google/gemini-3.1-pro`                | `GOOGLE_GENERATIVE_AI_API_KEY` |
| `openrouter/` | `openrouter/x-ai/grok-4.3`             | `OPENROUTER_API_KEY`           |
| `requesty/`   | `requesty/anthropic/claude-sonnet-4-6` | `REQUESTY_API_KEY`             |

Any other prefix fails at startup with a config error that lists the supported ones. A missing key fails the same way and names the env var.

### Model + Provider Routing Notes

The same model id can route through different inference providers (e.g. `requesty/deepseek/deepseek-v4-pro` vs. `requesty/fireworks/deepseek-v4-pro`). They are **not interchangeable** — different provider backends serve the same model with different latency profiles, tool-calling reliability, and rate limits. When picking a route for `RUSTY_REVIEW_MODELS` or `RUSTY_JUDGE_MODEL`, the choice between proxy backends matters as much as the choice between models.

Empirically observed gotchas:

- **`requesty/fireworks/deepseek-v4-pro` tool-loops on review-tier calls.** With `RUSTY_LLM_MAX_STEPS=10` and active `searchCode` / `getFileContext` tools, observed reviewer passes hanging for 10-15 minutes before the step cap fires. Use `requesty/deepseek/deepseek-v4-pro` (the official DeepSeek provider on Requesty) for the review path instead. Fireworks-routed deepseek is fine for the **judge** because the judge has no tools and can't tool-loop.
- **`ollama/deepseek-v4-pro:cloud` (Ollama Cloud) was observed sustaining 503 "Server overloaded" through full retry budget** during peak load. The 503 is genuinely retried by `isTransientRetryableError`, but if all attempts fail you've lost the pass. Capacity has fluctuated; flip to a Requesty-backed deepseek if Ollama Cloud's hosted instance is congested.
- **`moonshot/kimi-k2.5` requires `temperature=1`.** Lower values are rejected by the upstream and the call fails. The `HARD_TEMPERATURE_LOCKS` table in `model.ts` rewrites the temperature on this exact pattern; it does NOT catch `kimi-k2.6` or proxy variants like `requesty/fireworks/kimi-k2.6`. Empirically the k2.x series benefits from `temperature=1` regardless of the route — set it explicitly via `RUSTY_REVIEW_TEMPERATURES` for any kimi-shaped pass.
- **Single-provider ensembles defeat consensus diversity.** If you set `RUSTY_REVIEW_MODELS` to three Anthropic models, the cluster algorithm has very little signal to filter — different sizes of the same model agree more than different vendors. Mix providers (Anthropic / xAI / Moonshot / DeepSeek / OpenAI / Google) for the consensus path to be useful.
- **Skim tier inherits `RUSTY_REVIEW_MODELS[0]`.** When the cascade triages a file as "skim" rather than "deep-review", the skim pass uses a single-pass review with the **first** entry in `RUSTY_REVIEW_MODELS` (`consensus.ts:113-120`). If slot 1 is a slow model (`deepseek-v4-pro` reasoning takes minutes per call), skim becomes slow too — even though the skim tier is supposed to be the fast triage path. Put a quick model (grok, kimi, gemini) in slot 1 and let the slower / more analytical models live in slots 2-3 where they only fire on consensus deep-review chunks.

If you observe a new failure pattern tied to a specific provider+model combination, add an entry here so the next person doesn't burn an afternoon on the same shape.

### OpenRouter as an alternative gateway

Same shape as Requesty — `openrouter/*` model ids are sent through the OpenAI-compatible provider to `https://openrouter.ai/api/v1` when `OPENROUTER_API_KEY` is set. No code change needed.

```bash
OPENROUTER_API_KEY=sk-or-v1-...
RUSTY_LLM_MODEL=openrouter/anthropic/claude-sonnet-4-5
RUSTY_REVIEW_MODELS=openrouter/x-ai/grok-4.3,openrouter/moonshotai/kimi-k2.6,openrouter/deepseek/deepseek-v4-pro
```

You can mix gateways in one ensemble — `requesty/...`, `openrouter/...`, `ollama/...`, and direct provider ids all resolve per-pass through their own routes.

Caveats:

- **Native structured output is off by default for OpenRouter.** `supportsNativeStructuredOutput` doesn't include `openrouter/` in its allow-list because OpenRouter's proxying of `response_format: json_schema` varies by underlying model. Route through the structuring model (`RUSTY_LLM_STRUCTURING_MODEL`) instead, or opt in per-pattern with `RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT=openrouter/anthropic/*` if you've verified the upstream honors it.
- **OpenRouter's load balancer picks an inference backend per request**, so the same `openrouter/deepseek/deepseek-v4-pro` request can land on Fireworks, DeepSeek's own API, Together, etc. — bringing the same provider-routing-matters lesson with it. Pin a specific backend with the `:nitro` suffix (fastest available) or the OpenRouter-native `provider` parameter if you need determinism.
- **No bot-level prompt-cache integration**, the way `requesty/*` gets `auto_cache: true`. OpenRouter has its own caching for some models — handled upstream, no env var to flip on the bot side.

#### Reasoning effort

Without an explicit effort, every model runs at its provider default (GPT-6 Luna, for example, defaults to `medium`). Append `:<effort>` to any `openrouter/*` or `azure-openai/*` model string to send the effort with each request. This works in `RUSTY_LLM_MODEL`, in each `RUSTY_REVIEW_MODELS` entry, and in `RUSTY_JUDGE_MODEL` and `RUSTY_LLM_TRIAGE_MODEL`:

```bash
RUSTY_REVIEW_MODELS=openrouter/openai/gpt-6-luna:xhigh,openrouter/moonshotai/kimi-k2.6,openrouter/deepseek/deepseek-v4-pro:batch:high
RUSTY_LLM_TRIAGE_MODEL=openrouter/google/gemini-3-flash:low
```

- Accepted values match OpenRouter's [`reasoning.effort`](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens): `max`, `xhigh`, `high`, `medium`, `low`, `minimal`, `none`. Each model supports only some of these, so check the model's `supported_efforts` on OpenRouter.
- Only the **last** `:segment` is read, and only when it is one of those values. OpenRouter variants (`:batch`, `:free`, `:nitro`, `:online`, ...) and Ollama tags (`ollama/qwen3:32b`) stay part of the model id. To combine a variant with an effort, put the effort last: `openrouter/x/y:batch:high`.
- **Azure OpenAI.** `azure-openai/<deployment>:<effort>` sends `reasoningEffort` to the Responses API, forced on even when the deployment name doesn't look like a reasoning model (e.g. `azure-openai/review-model:high`). Needs `AZURE_OPENAI_RESOURCE_NAME`, like any `azure-openai/*` model.
- **OpenRouter and Azure OpenAI only.** An effort suffix on any other provider (`anthropic/...:high`, `azure-foundry/...:high`, `ollama/...:high`, or an `openrouter/*` model sent to `RUSTY_LLM_BASE_URL`) fails with a config error. It is not silently ignored.
- The effort appears in the model name shown in review comments and logs (e.g. `openrouter/openai/gpt-6-luna:xhigh`, `azure/gpt-6-luna:xhigh`). Pattern matching for `RUSTY_LLM_JSON_PROMPT_INJECTION` / `RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT` uses the id without the suffix.

### Model Inference Settings

Set a global temperature/top-p for all agents, or override per agent. Per-agent values take priority over the global fallback.

```bash
# global defaults
RUSTY_LLM_TEMPERATURE=0.3
RUSTY_LLM_TOP_P=0.9

# per-agent overrides (each falls back to the global value when unset)
RUSTY_REVIEW_TEMPERATURE=0.3
RUSTY_TRIAGE_TEMPERATURE=0
RUSTY_JUDGE_TEMPERATURE=0
RUSTY_DESCRIPTION_TEMPERATURE=0.5
```

Some models enforce a fixed temperature (e.g. `moonshot/kimi-k2.5` only accepts `temperature=1`). Use the per-agent override when you run different models per agent.

### Structured Output Compatibility

Rusty Bot asks the model to return findings as a typed JSON object via `response_format: json_schema` (the AI SDK's native structured output). Some providers (notably MiniMax M2.x and DeepSeek V4 in thinking mode) do not implement that protocol, and routers like Requesty only proxy `json_schema` for OpenAI / Anthropic / Google / Moonshot today. When the model can't honour the schema, the response comes back empty and the review pass fails with `STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED`.

Rusty Bot detects this automatically and falls back to **prompt-injected JSON** for non-supported model strings — the JSON Schema is appended to the system prompt and Rusty Bot parses the JSON object out of the text response. The default rule is:

- Native `json_schema`: any model whose ID starts with `openai/`, `anthropic/`, `google/`, `azure-openai/`, `requesty/openai/`, `requesty/anthropic/`, `requesty/google/`, `requesty/moonshot/`, or `requesty/fireworks/`. Azure OpenAI, Azure-hosted Anthropic (both API key and Entra ID), and OpenAI-compatible endpoints also default to native.
- Prompt injection: everything else (e.g. `requesty/minimaxi/...`, `requesty/deepseek/...`, `requesty/qwen/...`).

Override the default per model with two env vars (CSV; trailing-`*` matches a prefix):

```bash
# force prompt injection (escape hatch when a "supported" model regresses)
RUSTY_LLM_JSON_PROMPT_INJECTION=requesty/openai/gpt-5-pro,requesty/google/*

# force native json_schema (when a custom proxy translates it correctly)
RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT=requesty/deepseek/deepseek-v4-pro
```

Force-on takes precedence over force-off when the same model appears in both lists.

#### Two-pass structured output (alternative to forcing one schema mode)

Some models — Kimi K2.x with thinking enabled, Anthropic models with tools — sometimes terminate with `finishReason: "tool-calls"` and zero text instead of emitting JSON, regardless of which schema mode is in use. The single-model path can't recover from that: there's no text for either the native parser or the prompt-injection parser to work with.

`RUSTY_LLM_STRUCTURING_MODEL` opts into a two-call flow:

```bash
RUSTY_LLM_STRUCTURING_MODEL=azure-openai/gpt-5.4-mini
```

When set, the review model runs with tools and writes freeform prose (no schema pressure), then a cheap structuring model translates the prose into the schema-conformant JSON. Tool-loop failures evaporate because the review model is no longer on the schema-output path. `RUSTY_LLM_JSON_PROMPT_INJECTION` / `RUSTY_LLM_NATIVE_STRUCTURED_OUTPUT` are evaluated against the _structuring_ model's capabilities when this is set.

Costs: one extra LLM call per review pass (small on a cheap model) and ~3–8s of extra latency. Trade-off: small risk of information loss in the prose-to-JSON translation if the structuring model misses a field.

### Per-Repository Configuration

Review settings are read from the `RUSTY_*` variables of the CI job (see [Environment Variables](#environment-variables)). Policies that belong to a repository rather than a pipeline live in a `.rusty-bot.json` at the repo root, described below.

### Repo config file

Check in `.rusty-bot.json` to carry repository policy with the code. Like the convention file it is fetched from the **target branch**, so a pull request cannot change the policy that reviews it. Unknown keys are rejected and a malformed file fails the run, so a broken policy is never silently ignored. When the file is absent the bot falls back to the env vars.

```json
{
  "risk": {
    "enabled": true,
    "labelPrefix": "risk:",
    "requireLabel": true,
    "reasons": [
      "migration",
      "authz",
      "tenant-scope",
      "financial-figures",
      "external-contract",
      "resource",
      "prompt",
      "infra",
      "deps",
      "ui-only"
    ],
    "promptFile": ".rusty-bot/risk.md",
    "rules": [
      { "level": "high", "anyReason": ["authz", "tenant-scope"] },
      { "level": "high", "any": { "detectability": "silent", "reversibility": "repair" } },
      {
        "level": "low",
        "all": { "scope": "one_user", "detectability": "immediate", "reversibility": "redeploy" }
      },
      { "level": "medium" }
    ],
    "onLevel": {
      "high": { "requiredReviewers": ["tech-lead@example.com"] }
    }
  }
}
```

The rubric itself lives in the repo. `promptFile` names a markdown file, read from the same target branch, whose text replaces the bot's default explanation of the three questions. The bot always appends the fixed answer contract (`one_user` / `one_feature` / `everyone`, `immediate` / `monitored` / `silent`, `redeploy` / `rerun` / `repair`) and derives the level in code, so the team owns what the questions mean while the spelling and scoring of the answers cannot drift from the schema. Example `.rusty-bot/risk.md`:

```markdown
Judge the PR as a whole by answering three questions about what happens if it is wrong.

- Who is affected? We run one production organisation, so scope is measured in customers and users, not tenants. Anything that reads an unbounded number of rows into memory affects everyone.
- How would we find out? Figures shown in a report are silent when wrong; a job that reports success while sending nothing is silent.
- Does a redeploy undo it? Bulk data rewrites, column type changes and anything already exported to the warehouse are not undone by a redeploy.

Intent does not lower risk: a refactor in a risky area is as risky as a feature there.
```

| Key                 | Meaning                                                                                                                                                                                  | Default                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `risk.enabled`      | ask the review for a risk assessment and compare it with the author's label (label support: Azure DevOps)                                                                                | `true`                             |
| `risk.labelPrefix`  | PR label prefix the author's level is read from                                                                                                                                          | `risk:`                            |
| `risk.requireLabel` | fail the run when the PR carries no (or more than one) risk label. Note that any `risk` section turns the policy on with this default, even one that only sets `reasons` or `promptFile` | `true`                             |
| `risk.reasons`      | fixed vocabulary for reason tags; free-form when omitted                                                                                                                                 | unset                              |
| `risk.promptFile`   | repo-relative markdown rubric replacing the bot's default prose; the answer contract is always appended                                                                                  | bot default                        |
| `risk.rules`        | level policy: rules evaluated top to bottom, the first match sets the level. See [Risk level rules](#risk-level-rules)                                                                   | bot default rules                  |
| `risk.onLevel`      | actions for the higher of the author's label level and the bot's level. See [Actions per level](#actions-per-level)                                                                      | none                               |
| `skills.enabled`    | discover [repository skills](#repository-skills) on the target branch                                                                                                                    | `true`                             |
| `skills.paths`      | repo-relative folders searched for skills, in order; setting it replaces the defaults. Entries must be relative, without `..` or backslashes                                             | `[".rusty-bot/skills", ".skills"]` |

#### Risk level rules

The model only answers the three questions; the level is always computed in code from those answers. `risk.rules` lets the repo decide how. Without it the bot uses its default, which is the same as:

```json
"rules": [
  { "level": "high", "any": { "scope": "everyone", "detectability": "silent", "reversibility": "repair" } },
  { "level": "low",  "all": { "scope": "one_user", "detectability": "immediate", "reversibility": "redeploy" } },
  { "level": "medium" }
]
```

That default makes any worst answer high. In a single-service product nearly every backend change reaches "everyone", so nearly every backend PR comes out high, even when a defect would be loud and a redeploy undoes it. The example in the config above instead keeps "everyone" alone at medium and reserves high for silent or unrepairable changes and for named reasons:

| Answers (scope / detectability / reversibility) | Default rules          | Example rules |
| ----------------------------------------------- | ---------------------- | ------------- |
| everyone / immediate / redeploy                 | high                   | medium        |
| everyone / monitored / rerun                    | high                   | medium        |
| one_feature / monitored / redeploy              | medium                 | medium        |
| one_user / immediate / redeploy                 | low                    | low           |
| any answers, reason `authz`                     | depends on the answers | high          |
| one_user / silent / redeploy                    | high                   | high          |

Each rule has a `level` (`low`, `medium` or `high`) and zero or more conditions. When a rule has more than one condition, all of them must hold:

- `any`: at least one listed axis has the listed value.
- `all`: every listed axis has the listed value; axes that are not listed are not checked.
- `anyReason`: at least one of the assessment's reason tags is listed. Tags are compared without case.

An axis takes one value (`"scope": "everyone"`) or an array that means "any of these" (`"scope": ["one_feature", "everyone"]`). The rule without conditions is the catch-all.

The file is checked before the review and the run fails with the rule index when a rule is invalid: an unknown level, axis or axis value; an empty condition; no catch-all, a second catch-all, or a catch-all that is not the last rule; or, when `risk.reasons` is set, an `anyReason` tag that is not in it.

When a PR is reviewed in parts (consensus passes, diff chunks, or an incremental re-review merged with the previous one), the bot takes the worst answer per axis and the union of the reason tags, then evaluates the rules once on that result.

#### Actions per level

`risk.onLevel` maps a level to actions. The bot runs the entry for the higher of the author's `risk:` label and its own level, and only that entry: a reviewer who should see medium and high PRs must be listed under both. The only action today is `requiredReviewers`, a list of emails or unique names.

```json
"onLevel": {
  "medium": { "requiredReviewers": ["tech-lead@example.com"] },
  "high": { "requiredReviewers": ["tech-lead@example.com", "security@example.com"] }
}
```

On Azure DevOps each address is resolved to an identity with the [Identities API](https://learn.microsoft.com/en-us/rest/api/azure/devops/ims/identities/read-identities) and added to the PR as a required reviewer with no vote. The bot never removes a reviewer and never changes a vote. A reviewer who is already required, or who has already voted, is left as they are, so a re-run adds nothing. The PR author is skipped. The actions also run when the bot skips an already-reviewed revision, using the author's label and the level stored with the previous review.

This is a gate, so it fails closed: when an address matches no active identity or more than one, or Azure DevOps refuses a call, the run fails and the error names the address. Other platforms log a warning and continue.

Permissions: the pipeline's build identity (`<Project> Build Service (<org>)`, or `Project Collection Build Service (<org>)` when the job authorization scope is the collection) needs **Contribute to pull requests** on the repository to add reviewers. The bot already needs this permission to post comments. It also reads the organization's identities to turn each address into an identity id. If that lookup fails with 401 or 403, the error says so; check that the build identity is allowed to read the organization's users.

### Repository skills

A convention file is injected whole into every pass. Skills cover the detailed, area-specific rules a team has ("how we write migrations", "our auth invariants") without paying for them on every review: the prompt lists only each skill's name and description, and the deep-review agent loads the full text with the `loadSkill` tool when the diff touches that area.

A skill is a folder holding a `SKILL.md` in the [Agent Skills](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview) format Claude Code uses:

```markdown
---
name: database-migrations
description: Rules for SQL migrations — reversibility, locking, backfills. Use when the diff touches migrations/ or schema files.
---

# Migrations

...
```

- `name`: lowercase letters, digits and single hyphens, at most 64 characters. `description`: at most 1024 characters, and it should say when to use the skill. Other frontmatter keys are ignored.
- Other files in the folder are resources the body can point to by relative path; `loadSkill` reads them on request. Nothing in a skill is ever executed.
- **Folders:** `.rusty-bot/skills/<skill>/SKILL.md` and `.skills/<skill>/SKILL.md` by default, one level deep. Change the list with `skills.paths` in [`.rusty-bot.json`](#repo-config-file); to share skills with Claude Code, add `.claude/skills`:

  ```json
  { "skills": { "paths": [".rusty-bot/skills", ".claude/skills"] } }
  ```

- **Target branch only:** skills are listed and read from the target branch through the platform API, never from the PR's checkout, so a PR cannot rewrite the rules that review it.
- **Caps:** at most 40 skills; a duplicate name keeps the first folder's skill. Invalid skills (no frontmatter, bad name, missing or over-long description, empty body) are skipped with a warning and never fail the run. The listing in the prompt is held to 3,000 tokens: descriptions are shortened to their first sentence (at most 200 characters) when the full set does not fit, and skills past the budget are left out of the listing.
- Only the deep-review tier sees skills; triage, skim, the judge, and the title and description generators do not. Turn discovery off with `"skills": { "enabled": false }` or `RUSTY_SKILLS=false`.
- **GitLab:** listing folders needs `RUSTY_GITLAB_TOKEN`; with only `CI_JOB_TOKEN` discovery is skipped (see [GitLab CI Setup](#gitlab-ci-setup)).

**Checking it worked:** each review logs one `skills` event (`module: "skills"`) with `outcome`, `discovered`, `skipped` (path and reason), `truncated`, `listing` (`full`, `shortened` or `truncated`), `listingTokens` and `omittedFromListing`. With `RUSTY_LOG_AGENT_STEPS=true`, a `loadSkill` entry in a step's `toolNames` shows the model actually loaded one.

### Convention Files

Check in a markdown file to your repo root to provide review instructions:

| File            | Priority |
| --------------- | -------- |
| `.rusty-bot.md` | Highest  |
| `REVIEW-BOT.md` | Medium   |
| `AGENTS.md`     | Lowest   |

The bot picks up the first file found (winner-takes-all) and injects its content into the system prompt. The file is fetched from the **target branch** so PR authors cannot tamper with review rules.

Example `.rusty-bot.md`:

```markdown
- We use Effect-TS, don't flag `.pipe()` chains as complexity issues
- All API endpoints must have Zod validation — flag missing schemas as warnings
- Ignore `generated/` and `__snapshots__/` directories
- Security findings in `scripts/` are low priority, it's internal tooling
- Be lenient on style, strict on security
```

### Review Styles

| Style        | Behavior                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **Strict**   | Flags all potential issues, prioritizes quality and security                                                                    |
| **Balanced** | Focuses on confidence, balances thoroughness with practicality                                                                  |
| **Lenient**  | Only critical bugs and security issues, encouraging tone                                                                        |
| **Roast**    | Technically accurate feedback wrapped in sharp, witty commentary                                                                |
| **Thorough** | Structured reasoning (intent → components → execution paths → invariants → edge cases → blast radius) before producing findings |

### Judge / Filter Pass

By default every finding the LLM produces gets posted directly. The judge pass adds a self-reflection stage: after generating findings, a second agent scores each one for confidence (0–10) and drops anything below a configurable threshold. This catches hallucinated findings, speculative claims, and low-value noise before they reach developers.

Enable it with:

```bash
RUSTY_JUDGE_ENABLED=true
RUSTY_JUDGE_THRESHOLD=6          # 0–10, findings below this are dropped
RUSTY_JUDGE_MODEL=anthropic/claude-3-5-haiku-20241022  # optional, cheaper model
```

**How it works:**

1. The reviewer generates findings as normal
2. The judge agent receives the diff + all findings and scores each one 0–10
3. Findings below the threshold are filtered out and logged at `debug` level
4. The merge recommendation is recalculated based on surviving findings
5. The summary footer shows token usage for review and judge separately, plus how many findings were filtered

**Tuning the threshold:**

| Threshold | Behavior                                                          |
| --------- | ----------------------------------------------------------------- |
| 3–4       | Permissive — only drops clearly hallucinated findings             |
| 5–6       | Balanced — removes speculative and low-confidence noise           |
| 7–8       | Strict — only high-confidence, evidence-backed findings survive   |
| 9–10      | Very strict — likely over-filters, use for low-noise environments |

**Cost:** The judge uses a single LLM call with structured output (no tools). Using a cheap model like Haiku adds ~1–3% to total cost. Using the same model as the reviewer adds ~30–50%.

When the judge is disabled (default), the pipeline behaves exactly as before with zero overhead.

### Design consistency pass

The per-chunk reviewers read a PR file by file, so they miss problems that only show with every file side by side. With `RUSTY_DESIGN_PASS=true`, every whole-PR review (the first review, and the periodic and post-merge ones described under [Incremental Review](#incremental-review)) adds one tool-less call over the whole PR diff that looks for five patterns only:

- the same concern implemented several ways across the PR
- non-trivial logic duplicated across changed files
- helpers that take a scope argument (tenant, organization, user) but do not filter or write by it
- flag parameters whose combinations include meaningless states
- locks that protect nothing shared or are held across network or disk I/O

Each finding has to name a concrete failure mode, and at most five are kept. They never publish on the pass's word alone: the judge rules on them with a rubric for uncorroborated findings, sees the existing findings so it rejects rewordings, and gets the diff excerpt of each location the finding names (up to 3). The pass does not run when the judge is disabled, and if the judge call fails nothing from the pass is published. Published findings start with `Design consistency:` and end with their failure mode, and the summary footer shows how many were raised and confirmed. Incremental runs skip the pass, since a delta hides the other copies. It uses the same model and settings as a single-pass review.

### Incremental Review

When a PR gets new commits after a previous review, the bot only fetches the diff since the last reviewed commit (or PR iteration on Azure DevOps) instead of the full PR. To keep PR-wide context without paying for the full diff, the previous review's **summary**, **recommendation**, and **surfaced findings** are carried forward and shown to the agent as established background.

**How it works:**

1. After every review, the bot embeds two hidden markers in its summary comment:
   - `<!-- rusty-bot:last-sha:... -->` (or `last-iteration` on ADO) — pinpoints what was reviewed
   - `<!-- rusty-bot:context:... -->` — base64-encoded JSON of the prior summary + findings (capped: 4 000-char summary, 50 findings, 250-char message each)
2. On the next push, the bot reads both markers from its previous comment, fetches only the new diff, and injects a `## Prior review context` section into the agent's prompt. The agent is explicitly told its summary must describe the **whole** PR, not just the new diff.
3. The prior-findings list is annotated as "do NOT re-raise unless this commit changes the underlying code", which suppresses duplicate findings across re-reviews.
4. Concerns that did not get published (below the consensus threshold, or rejected by arbitration) are carried too, in a separate **unconfirmed concerns** list (at most 15, 250 chars each). The agent is told they are not established issues: it checks each one it can see and reports it as a finding only if it holds. A concern is retired once a later run publishes it, and after 3 more runs if none does. A full review starts the list over.

**Caps and trade-offs:**

- Only the **most recent** prior review is carried forward — chained re-reviews compound the prior summary at every step (the previous summary already absorbed the one before it).
- Carry-forward state is provider-side: it survives bot-comment cleanup because the markers are read **before** old comments are deleted on each run.
- If a force-push or rebase makes the prior SHA unreachable, the bot transparently falls back to a full review — there is no fragile state.
- Disable with `RUSTY_INCREMENTAL_REVIEW=false`; the bot then re-reviews the full PR every time and posts no carry-forward markers.

**When a run reviews the whole PR anyway:**

An incremental run only ever sees code in deltas, so code that arrived across several pushes is never seen side by side, and a merge of the target branch makes the delta full of code the PR never touched. So a run widens to the whole PR, diffed against its merge base, when:

- the target branch was merged into the PR (or the PR rebased onto it) since the last review, seen as the PR's merge base moving. The merge-base diff leaves the target branch's own changes out, so they are never reviewed as PR code.
- 5 incremental reviews ran in a row since the last whole-PR review.

The summary states which scope ran and why (`**Review scope:** whole PR (main was merged in since the last review)`). Azure DevOps diffs the whole PR against the iteration's merge base rather than the target branch tip, so commits that landed on the target after the PR branched do not show up as the PR's deletions.

### LLM Request Timeouts

Node's underlying HTTP client (undici) defaults to a **300-second headers timeout**. On large PRs reviewed with slower upstream routes — particularly Requesty proxying to Fireworks/Kimi or other long-tail providers — the response headers may not arrive within that window even though the model is making forward progress. The default would surface as a `HeadersTimeoutError` (`UND_ERR_HEADERS_TIMEOUT`) on the affected pass.

Each CLI entry point calls `configureGlobalHttp()` at startup, which installs an undici dispatcher with a longer headers + body timeout. Defaults:

- `RUSTY_LLM_HEADERS_TIMEOUT_MS=600000` (10 min)
- `RUSTY_LLM_BODY_TIMEOUT_MS=600000` (resets per response chunk)

These apply to **all** outbound `fetch` calls (LLM routes + GitHub/GitLab/ADO APIs). Raising the timeout never harms a fast request — it only delays the failure mode for slow ones.

If you keep seeing headers-timeout failures on a specific consensus pass, bump `RUSTY_LLM_HEADERS_TIMEOUT_MS` to `900000` or `1200000`. If the failure persists past 15 minutes, the upstream model is genuinely stuck (not slow) — the right fix is to drop that model from `RUSTY_REVIEW_MODELS` rather than extend the timeout further.

### Review Time Budgets

The HTTP timeouts above bound a single request, but a review pass is a multi-step trajectory that can be restarted by the retry wrappers, so one stuck model could otherwise hold the whole review until the CI job was cancelled and nothing got posted. Two budgets bound that:

- `RUSTY_REVIEW_PASS_TIMEOUT_MS` (default `480000`) caps one review pass, retries included. When it expires the in-flight call is aborted and the pass fails like any other failed pass: consensus lowers its threshold to the surviving passes and the summary footer reports `(N failed)` and `degraded`.
- `RUSTY_REVIEW_DEADLINE_MS` (default unset) caps the whole review. Set it a couple of minutes below your CI job's timeout so the review posts what it has instead of being killed. Passes started late only get the time that remains.
- `RUSTY_MODEL_CONCURRENCY` (default `4`, integers `1`–`32`, invalid falls back to `4`) bounds concurrent in-flight LLM requests per review run. When above `1`, one slot stays reserved for review calls and waiting review calls dispatch ahead of optional title/description calls; at `1`, optional title/description drafting waits until required review model calls finish.

An aborted request is still billed for the tokens it already generated.

### Diagnostic Logging

Three opt-in flags surface internal state for debugging slow consensus runs, tuning ensemble behavior, and calibrating the judge pass. All default off so production cost is zero.

**`RUSTY_LOG_AGENT_STEPS=true`** — one log line per agent step inside every `runReview` call:

```jsonc
{ "stepNumber": 0, "finishReason": "tool-calls", "toolCallCount": 3, "toolNames": ["searchCode", "searchCode", "getFileContext"], "totalTokens": 12450, ... }
{ "stepNumber": 1, "finishReason": "tool-calls", "toolCallCount": 1, "toolNames": ["findSymbol"], "totalTokens": 8200, ... }
{ "stepNumber": 2, "finishReason": "stop", "toolCallCount": 0, "toolNames": [], "totalTokens": 6100, ... }
```

Useful when a pass takes minutes and you can't tell whether the model is making forward progress (decreasing tool calls, reasonable token counts per step) or spinning in a tool-call loop (constant or growing tool calls, no `"stop"` ever). Particularly diagnostic for the `finishReason: "tool-calls"` failure mode where a tool-happy model burns its step budget without emitting a final answer — the per-step trace tells you whether `RUSTY_LLM_MAX_STEPS` saved the day or got hit.

**`RUSTY_LOG_RAW_FINDINGS=true`** — emits each consensus pass's findings list **before clustering**, at debug level:

```jsonc
{ "passIndex": 0, "model": "ollama/deepseek-v4-pro:cloud", "findingCount": 4, "findings": [ ... ], ... }
{ "passIndex": 1, "model": "requesty/xai/grok-4.3", "findingCount": 6, "findings": [ ... ], ... }
{ "passIndex": 2, "model": "ollama/kimi-k2.6:cloud", "findingCount": 3, "findings": [ ... ], ... }
```

Lets you tell whether the models are actually disagreeing (different findings → clustering's job is hard, threshold may be too strict) vs. saying the same thing in different words (overlap exists but Jaccard threshold may be missing it). Prerequisite for tuning `cluster.ts` — see `CONSENSUS-QUALITY-WRITEUP.md` for proposed experiments.

The pino logger has to be at `debug` level for this one — set `LOG_LEVEL=debug` alongside the flag if you're not seeing the output.

With the flag on, one more record per review is emitted after clustering: every cluster with its `voteCount`, whether it survived, and the `variants` (line, severity, category, message) that joined it. Those are the cross-model paraphrases you need to tune the Jaccard threshold. Records never include code snippets or suggested fixes.

Set **`RUSTY_LOG_RAW_FINDINGS_FILE=<path>`** to also append the per-pass and cluster records to that file as NDJSON (one object per line, tagged `kind: "pass"` or `kind: "clusters"`). The file sink ignores `LOG_LEVEL`, and a write failure only logs a warning. The self-review workflow uploads it as a build artifact. Each consensus run also logs one `consensus run manifest` line (seed, passes, threshold, models, temperatures, cluster settings) so two runs can be compared. To A/B the clustering without rebuilding, override `RUSTY_CLUSTER_LINE_WINDOW`, `RUSTY_CLUSTER_JACCARD`, `RUSTY_CLUSTER_CATEGORY_JACCARD`, `RUSTY_CONSENSUS_PASSES` or `RUSTY_CONSENSUS_THRESHOLD` (defaults are unchanged; explicit repo config beats the consensus env vars).

#### Analyzing the raw-findings artifact

Every record carries a `runId` shared by the pass and cluster records of one consensus run (a PR split into chunks produces several runs). The cluster record also carries `passModels`, the run's `agreementRate`, and per cluster the `passIndices` (original pass slots) that contributed to it. Download the artifact from the self-review workflow run (`gh run download <run-id> -n <artifact-name>`, or from the Actions UI) and run:

```bash
rusty-bot analyze-findings raw-findings.ndjson [more-files...]
rusty-bot analyze-findings raw-findings.ndjson --sweep 0.1,0.2,0.3,0.4
rusty-bot analyze-findings raw-findings.ndjson --json
```

- **runs** — consensus runs found in the files. Records from before `runId` existed are grouped by PR id.
- **mean agreement** — mean of each run's `agreementRate`, which is the mean pairwise Jaccard overlap between the sets of clusters each pair of passes contributed to. It is `null` (excluded from the mean, counted separately) when fewer than 2 passes succeeded or there were no findings.
- **findings / singletons per model** — findings a model raised, and clusters only that model's pass contributed to. A model with many singletons raises findings nobody else confirms.
- **votes** — histogram of clusters by number of agreeing passes.
- **jaccard sweep** — re-clusters the recorded pass findings at each `--sweep` threshold (setting `RUSTY_CLUSTER_JACCARD` and `RUSTY_CLUSTER_CATEGORY_JACCARD` to it) and reports clusters, clusters that still meet each run's recorded effective threshold, and mean agreement. Runs without a cluster record are skipped.

Malformed lines are skipped with a warning count; the command exits non-zero only when no file could be read.

**`RUSTY_LOG_JUDGE_SCORES=true`** — emits one info-level record per judge pass with every finding's evaluation, not just the rejected ones:

```jsonc
{
  "model": "anthropic/claude-3-5-haiku-20241022",
  "threshold": 6,
  "evaluations": [
    {
      "file": "src/auth.ts",
      "line": 42,
      "severity": "critical",
      "category": "security",
      "confidence": 9,
      "accepted": true,
      "defaulted": false,
      "reasoning": "...",
    },
    {
      "file": "src/utils.ts",
      "line": 10,
      "severity": "warning",
      "category": "style",
      "confidence": 3,
      "accepted": false,
      "defaulted": false,
      "reasoning": "...",
    },
  ],
}
```

Per-finding scores are otherwise thrown away — only rejections are logged (at `debug`), which makes `RUSTY_JUDGE_THRESHOLD` impossible to calibrate from data. This flag is the prerequisite for that calibration. `defaulted: true` marks findings the judge returned no evaluation for (kept via fail-open, not a real score) — exclude these from any threshold analysis. Unlike the other two flags, this one logs at `info` so it doesn't require `LOG_LEVEL=debug`.

### OpenGrep Pre-scan

Rusty Bot can run [OpenGrep](https://opengrep.dev/) (LGPL-2.1 fork of Semgrep) on changed files before the LLM review. OpenGrep findings are fed to the LLM as structured context so the model can **confirm** true positives (emitting them as findings) or **dismiss** false positives (explaining why in the summary). This combines deterministic SAST coverage with LLM-powered triage — catching patterns LLMs inconsistently detect (hardcoded secrets, SQL injection, XSS) while filtering out false positive noise.

**Requirements:** `opengrep` must be available in `PATH`. The Docker image includes it by default. If it's not installed, the review continues LLM-only with a logged notice — no action required.

**Installation (outside Docker):**

```bash
curl -fsSL https://raw.githubusercontent.com/opengrep/opengrep/main/install.sh | bash
```

**Configuration:**

```bash
# use curated ruleset (default)
RUSTY_OPENGREP_RULES=auto

# use a custom config file from the repo
RUSTY_OPENGREP_RULES=.semgrep.yml

# use a specific registry ruleset
RUSTY_OPENGREP_RULES=p/security-audit
```

**How it works:**

1. Changed file paths (excluding binaries) are written to a temp file
2. `opengrep scan --config <rules> --json --quiet --target-list <file>` runs with a 2-minute timeout
3. JSON output is parsed into structured findings (rule ID, file, line range, message, severity, snippet)
4. Findings are injected into the LLM user prompt before the diff, with instructions to confirm or dismiss each one
5. When the diff is split into token-aware chunks, OpenGrep findings are filtered to only files in each chunk
6. The summary comment shows OpenGrep stats (finding count, availability, errors)

**Summary comment:** When OpenGrep runs, the PR comment includes a line like:

> **OpenGrep pre-scan:** 5 finding(s) fed to LLM for triage

**Cost:** OpenGrep runs locally in seconds with zero LLM cost. The only added token cost is the findings injected into the prompt (~50–200 tokens per finding).

### Consensus Voting

By default, each review runs 3 independent passes with shuffled diff ordering (file and hunk order randomized per pass). Findings are clustered across passes using file match, line proximity (±5 lines), and message similarity (Jaccard ≥ 0.3). Only findings that appear in a majority of passes survive — the rest are dropped as likely false positives.

Configure via env vars:

```bash
RUSTY_CONSENSUS_PASSES=5
RUSTY_CONSENSUS_THRESHOLD=3
```

| Variable                                  | Description                                                                                                                                                                                            | Default          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `RUSTY_CONSENSUS_PASSES`                  | Number of independent review passes (1 = disabled)                                                                                                                                                     | `3`              |
| `RUSTY_CONSENSUS_THRESHOLD`               | Minimum votes to keep a finding (unset = simple majority)                                                                                                                                              | `ceil(passes/2)` |
| `RUSTY_CONSENSUS_SINGLE_VOTE_ARBITRATION` | When `true`, the judge rules on findings below the threshold instead of them being dropped outright. Needs `RUSTY_JUDGE_ENABLED=true`. See [below-threshold arbitration](#below-threshold-arbitration) | `false`          |

**How it works:**

1. The diff is shuffled N times (seeded PRNG for reproducibility) to produce N different orderings
2. Each ordering is reviewed independently in parallel
3. Findings from all passes are clustered by file + line proximity + message similarity
4. Clusters with votes below the threshold are dropped
5. Surviving findings include a `voteCount` showing how many passes flagged them

**Pass-level fault tolerance:**

Consensus uses `Promise.allSettled` rather than `Promise.all`, so a single flaky pass no longer fails the whole review:

- Each pass retries once on `STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED` (common with models that have inconsistent structured-output support, e.g. Kimi K2 via aggregators). Other errors are not retried.
- If at least `consensusThreshold` passes succeed, consensus is formed from the surviving passes and `consensusMetadata.failedPasses` records how many threw.
- If fewer than `consensusThreshold` passes succeed, the review throws an `AggregateError` containing every pass failure.

**Cost:** With the default 3 passes, LLM cost per review triples. Combine with the judge pass (using a cheaper model) to offset costs.

#### Below-threshold arbitration

Strict consensus loses real bugs that only one model catches: with two passes, the threshold requires both to report the same issue in similar words. With `RUSTY_CONSENSUS_SINGLE_VOTE_ARBITRATION=true` and the judge enabled, findings below the threshold go to the judge in a separate call with a stricter rubric. The judge decides on each finding's merits and also sees the findings already being published, so a reworded duplicate is rejected.

- **Accepted** findings are published like any other, keep their real `voteCount`, and count towards the recommendation. That includes `RUSTY_FAIL_ON_CRITICAL`: a confirmed single-vote critical finding fails the job.
- **Rejected** findings stay listed under "Filtered findings". If the recommendation was only elevated because of them, the elevation is cleared, since the judge has now evaluated them.
- **Failure publishes nothing new.** If the arbitration call fails, or skips a finding, those findings are not published and the elevation stays, since they were never judged. Findings the judge did evaluate in the same call still count. This is deliberately the opposite of the main judge pass, which keeps findings when it fails: these findings have already lost the vote.
- **Cost:** one extra judge call per review that has below-threshold findings. The call is logged as `judge pass complete` with `arbitration: true`; set `RUSTY_LOG_JUDGE_SCORES=true` to see each score.

Set `consensusPasses` to `1` to disable consensus voting and get the original single-pass behavior with zero overhead.

### Cascading Review (Triage)

By default every file gets the same deep review treatment. When cascading is enabled, a cheap triage model first classifies each file as `skip`, `skim`, or `deep-review`. Each tier then gets an appropriate level of scrutiny:

| Tier            | What happens                                                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **skip**        | File is excluded entirely (lock files, auto-generated code, vendored deps)                                                                                                                                                                                    |
| **skim**        | Lightweight single-pass review — diff-only context, no tools, reduced output schema (no ticket compliance, no missing-tests list). The system prompt is tier-aware, so a skim pass is never told about tools it doesn't have or fields its schema can't hold. |
| **deep-review** | Full review pipeline — tree-sitter context expansion, code search tools, consensus voting, ticket compliance                                                                                                                                                  |

**Tier failures degrade instead of aborting.** A tier runs on a single model (skim always; deep when consensus is off), so a dead upstream there used to take the whole action down. Now:

- If the **skim** tier fails, its files are promoted into the deep-review tier rather than dropped. Deep review runs consensus, so it survives a bad seat — at deep-review cost for those files.
- If the **deep-review** tier fails, the surviving skim results are still posted and the summary names how many files went unreviewed.
- If every tier with files fails, the run throws. It never reports "No files required review after triage", which would read as an all-clear.

A response with no text, no tool calls and _no token usage at all_ is treated as a dead upstream rather than a parse failure, so the pass fails immediately instead of paying for a full retry trajectory. The raw provider body is logged once on that path.

Enable by setting a triage model:

```bash
RUSTY_LLM_TRIAGE_MODEL=anthropic/claude-3-5-haiku-20241022
```

Or toggle explicitly:

```bash
RUSTY_CASCADE_ENABLED=true   # force on (requires RUSTY_LLM_TRIAGE_MODEL)
RUSTY_CASCADE_ENABLED=false  # force off even if triage model is set
```

**How it works:**

1. The triage agent receives a truncated version of each file's diff (≤200 tokens per file, 30k token budget total) and classifies it
2. Files that overflow the triage budget default to `deep-review`
3. Files the triage model misses also default to `deep-review`
4. Safety net: if triage classifies _all_ files as `skip`, the top 20% by additions are force-promoted to `deep-review`
5. Skim-tier and deep-tier files are reviewed in parallel via `runCascadeReview`
6. Results from both tiers are merged, then passed through the judge (if enabled)
7. If triage fails entirely, the bot falls back to the standard full-review pipeline

**Summary comment:** When cascading is active, the PR comment includes a collapsible **Triage Summary** showing how many files were skipped, skimmed, and deep-reviewed, plus the triage model and token usage.

**Dashboard:** The reviews table shows a triage column with the breakdown (e.g. `3s / 5k / 8d` for 3 skipped, 5 skimmed, 8 deep-reviewed).

**Cost:** The triage call itself is cheap (truncated diffs, small output schema). The savings come from skipping context expansion and tool calls for skim-tier files. For a typical PR where ~40% of files are config/docs/tests, expect roughly 30–50% token reduction on the review calls.

### PR Description Generation

When a PR has an empty or placeholder description, Rusty Bot can write a short reviewer briefing in its place. Generated descriptions are decoupled from the review: bot-written prose is not fed into the review prompt or ticket extraction on the same run or on subsequent runs, so machine-generated text cannot masquerade as author intent.

Off by default. Enable via:

```bash
RUSTY_GENERATE_DESCRIPTION=true
```

**How it works:**

1. At the start of the run, the bot snapshots the original PR metadata
2. If the description is empty, whitespace-only, a short placeholder (e.g. "TODO", "WIP"), or an untouched generated description (see **Ownership** below), it drafts an update once ticket resolution finishes (or after required model work finishes when `RUSTY_MODEL_CONCURRENCY=1`). Every other description is left alone, and no tokens are spent on it. A run that cannot name the revision it reviews (no head commit, or no revision id) skips the update before any model call
3. The writer gets one complete view of the PR, chosen apart from the review's scope. A full review hands it the same diff. On an incremental review the earlier generated briefing is extended with only the new changes when it is untouched, complete (not marked partial) and was written for exactly the revision the last review covered; otherwise the whole PR is read once more, with a 15-second limit on that read, and the update is skipped if that read fails, times out, comes back empty or cannot be tied to the revision under review. The review itself always keeps its own delta
4. A dedicated agent writes a reviewer briefing rather than a file inventory (see below). Besides the diff it sees a bounded list of every changed path (with which ones were cut short or left out of the diff), the changed tests in their own section, the linked tickets' titles and acceptance criteria, and, on an exact full-history checkout, the subjects of up to ten commits reachable from the PR head but not from the checkout's copy of the target branch. Files withheld from the writer, by ignore patterns or because their names are ambiguous, are counted but never listed or shown; binary files are listed without a diff
5. For larger changes the agent may investigate before writing, read-only and on a budget picked from the diff (see below). Trivial changes, and models that reject tools, keep a single call
6. Right before the write, after any title update, the bot reads the description and head commit again and writes only when both still match what it captured at the start (and, on Azure DevOps, the reviewed iteration is still the latest). Otherwise, or when that read fails, it skips the update and logs a reason code. The write is tried once and never retried
7. The review and description-based ticket extraction use only author-written text — generated descriptions and any body that opens with a bot marker (even with generation disabled) are excluded, while ordinary human descriptions and source branch matching remain intact. Independent provider-linked tickets are also retained as reported by the hosting platform API and may still reflect links the provider itself inferred (such as closing references).

**What the description contains:**

The description opens with what behavior changes, then adds only the sections that apply: **Before and after**, **How it works**, **Blast radius** (at most three downstream effects), **What must hold** (the one assumption to check, marked unproven unless the cited evidence shows it), **Risks** (at most three, each with a check), **Cleared concerns**, **Breaking changes**, **Migration notes**, and **How to verify** (at most three suggested checks). A one-sentence answer is preferred to filler sections.

Every diff hunk, linked ticket and lookup result the writer is shown gets an evidence id, and every impact, risk, cleared concern, assumption and diagram edge has to cite one. Ids are checked against what that run actually supplied: claims citing anything else are dropped, a risk without a real source is left out, and an assumption only a ticket backs is shown as unproven, since a ticket says what was asked for, not what was built. A lookup gets an id only when it found something: an error, an unavailable or empty search, a missing file or an empty history gets none, and its pointer comes from the answer (the file and line found, the file read, or the commit), never from search text the model wrote. A search or history answer with several hits is kept as context without an id, since no one hit is the location a claim rests on, and an answer the output cap cut short never gets one. When a model rejects tools partway and the draft is retried without them, every lookup id is dropped, while hunk and ticket ids stay. Hunk ids are printed by the diff compressor and count against the diff budget, blank lines between files included; a hunk's labelled marker is printed only together with at least one of its lines. A ticket is cut short only when its full id and some of its own text still fit, and the coverage note counts tickets left out and tickets cut short. Each kept claim shows a pointer a reviewer can open, code before tickets, such as `src/review-pipeline.ts:712-720`, `changed test ...`, `ticket ...` or `lookup ...`. Nothing is run while writing, so a changed test is never reported as a passing one. A sentence stating how a test, build or check came out (it ran, passed or failed) is removed from the summary, any other field or item that states one is dropped, and a diagram with such a label is left out entirely. Instructions such as "Verify that the build passes" and behavior such as "The build now passes flags to Vite" or "The migration check fails when the schema is missing" are kept, while "Tests passed when run locally" is removed. This detection is a word-pattern heuristic, not a proof: unusual phrasing can slip through, and a sentence that only reads like a result can be dropped. If no opening summary is left, the draft fails and the current description is left unchanged, on incremental runs too. A full rewrite never sees the old generated text. When an incremental run extends an earlier briefing, that briefing is sent as history only: its claims have to be supported again or reported as unverified, and claims about changes the new commits revert are removed. When some changed files were cut short or left out, or some linked tickets did not fit, a one-line coverage note says so.

Generated text is rendered as plain text: HTML and markdown delimiters are escaped, and @-mentions, issue references, URLs and closing keywords such as `Fixes #12` are shown inert in code spans, so a generated description can neither notify anyone nor close an issue. The header and all section markup come from the renderer, never from the model. Each section is a separate block, so a size limit drops whole sections rather than cutting text mid-way.

**Length limits:** Azure DevOps caps a description at 4,000 characters. The final description, header included, is fitted to that before it is posted, by dropping whole sections in this order: **How it works**, **Cleared concerns**, **How to verify**, **Blast radius**, **Before and after**, **What must hold**, **Risks**. A closing note names what was left out. The summary, **Breaking changes**, **Migration notes** and the coverage note are never dropped; if they alone do not fit, nothing is posted. A fitted description is marked partial, and so is one written from a partial view of the change.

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

**Investigation budget:** the first matching rule sets how many model rounds the writer gets and one deadline that covers waiting for a model slot, reading evidence, and every round. A model round can make several lookups at once.

| Change                                                            | Rounds       | Deadline |
| ----------------------------------------------------------------- | ------------ | -------- |
| touches a migration path, or more than 30 files                   | 12           | 180s     |
| more than 10 files, or files in more than one top-level directory | 10           | 120s     |
| one file with at most 5 changed lines                             | 1 (no tools) | 15s      |
| at most 3 files and 60 changed lines                              | 3            | 30s      |
| anything else                                                     | 6            | 60s      |

`RUSTY_DESCRIPTION_MAX_STEPS` (a whole number from `1` to `12`) can only lower the round count; `1` turns the tools off. Other values are ignored. The last round offers no tools, so the writer has to finish with a description there. The writer can search code, read files, and search target-branch history; file reads are offered only from an exact checkout of the PR head commit. It is never offered CodeGraph lookups, even without ignore patterns: their answers are opaque text that cannot be checked for ignored or ambiguous names. The review's own CodeGraph tools are unchanged. A read returns a regular file at exactly the path named, or nothing: never a directory listing, a symbolic link's target, or another file reached through an alias such as `./a`, `a//b` or a different letter case. Across the whole run it may make at most 12 lookups, 3 at a time, and everything handed back to it, notices and refusals included, adds up to at most 48,000 characters; lookups past those limits are refused without running.

**Limitations:** with a hosted-platform search (no checkout), `searchCode` sees the default branch, not the PR head, so code the PR adds will not be found; GitHub results from any other repository are dropped. Until the review is done, hosted searches only answer from what the review already searched, so the writer never spends search quota the review needs; anything else is reported as unavailable. When ignore patterns are set, the writer's lookups never read ignored paths or return them in search and history answers. A checkout that is only the merge commit is not searched at all. Without a checkout the writer reads no files, since a hosted platform's contents API can follow a link to another file. The writer searches history by content only, never by path, since a lookup scoped to one path cannot see the other side of a rename; a history list cut short by its limit is marked incomplete. Paths containing a line break or a character that stands in for undecodable bytes are left out of everything the writer sees, and a GitHub binary whose quoted name is not valid UTF-8 is dropped from the diff. The commit subjects come from the checkout's copy of the target branch, which can lag, so they may include commits already merged. An answer that does not finish on its own (a pending tool call, or output cut off by length), a malformed answer, or the deadline leaves the description unchanged. A model that rejects tools outright gets one retry without them, inside the same deadline. No other failed model call is retried, and a lookup the model asks for with arguments that do not fit the tool ends the draft rather than going back to the model.

**Ownership:** A generated description opens with one header line that records the format version, the revision it was written for (`rev`, a commit sha, or the iteration id on Azure DevOps), the head commit, whether it is partial, and a SHA-256 checksum of those fields and the exact text below the header. Only a description whose header parses and whose checksum still matches is treated as the bot's own and may be replaced. Any edit makes it a protected description: a rollout note added below the briefing, a changed word, added or removed whitespace (Windows line endings are the one exception), a second marker, or a header in any other format. The checksum detects edits; it is not a signature and does not prove who wrote the text. Descriptions written before this header existed (a bare `<!-- rusty-bot-description -->` first line) are protected too and are never migrated. To have the bot write one again, clear the description by hand. A human description, including one that quotes the marker further down, is never replaced.

**Safety:** The bot never replaces a description it cannot show to be its own, untouched output, and it never drops a person's text to recover a briefing. The recheck right before the write narrows the window for a race but does not close it: none of the three platforms offers a conditional description update, so an edit saved between that recheck and the write is still overwritten. The write is tried once, so such a race costs at most that one edit, and a failed write leaves the current description in place.

### Scope Creep Detection

When enabled, the deep-review tier is asked to compare every change in the diff against the PR's stated intent — its title, description, and any linked tickets — and list the changes that do not serve it: unrelated refactors or renames, drive-by fixes in code the change did not need to touch, features or options the intent never called for, unrelated dependency or CI bumps, and formatting sweeps in otherwise untouched files.

Off by default. Enable via:

```bash
RUSTY_FLAG_SCOPE_CREEP=true
```

**How it works:**

1. The review output schema gains a `scopeCreep` list (file + one-sentence description), and the system prompt gains the flag/do-not-flag rules
2. Mechanical edits the main change requires (call-site updates, imports, tests for the new behavior) and anything the title or description explicitly mentions are not flagged; when the title and description give no usable intent the list stays empty
3. Entries are merged across review chunks and consensus passes, one entry per file (first pass wins)
4. The summary comment renders a visible **Scope Creep** section (not collapsed) below the issue details

Scope creep is informational only: it is not posted as inline comments, does not count toward the severity totals, and does not affect the merge recommendation or `RUSTY_FAIL_ON_CRITICAL`. The skim tier of a cascading review never produces scope creep entries, so files triaged as "skim" are not checked. A PR description that actually describes the extra work is the cheapest way to keep a change off the list.

### Conventional Commit Title Rewriting

When a PR title does not already follow the [Conventional Commits](https://www.conventionalcommits.org/) spec (e.g. `feat: add login`, `fix(auth): handle expired tokens`), Rusty Bot can rewrite it concurrently alongside the review (deferred until required model calls finish when `RUSTY_MODEL_CONCURRENCY=1`). Useful when squash-merging into a repo that derives changelog/release notes from PR titles.

Off by default. Enable via:

```bash
RUSTY_RENAME_TITLE_TO_CONVENTIONAL=true
```

**How it works:**

1. At the start of the run, the bot snapshots and inspects the current PR title
2. If the title already matches the Conventional Commits regex (`type(scope)?!?: subject`), it is left untouched
3. Otherwise, a dedicated agent picks a `type` (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`), an optional `scope`, a cleaned subject line, and a breaking-change flag based on the diff and metadata
4. The new title is written back to the PR via the platform API independently of review publication, while the review continues using the original PR title captured at the start of the run (on later runs, the incoming title is retained as-is since titles have no bot marker)

**Safety:** Already-conventional titles are never modified. The agent reuses wording from the original title and only adjusts the prefix, scope, and casing. The rewrite is wrapped in a try/catch — failures are logged and the review continues with the original title.

### Tree-sitter Context Expansion

By default, when the LLM reviews a diff hunk, the surrounding context is expanded to the enclosing function, method, or class boundary using [tree-sitter](https://tree-sitter.github.io/tree-sitter/) AST parsing. This means the model sees complete semantic units — full functions instead of fragments cut mid-logic — which improves review accuracy and eliminates wasted tokens on unrelated adjacent code.

**Supported languages:** TypeScript, TSX, JavaScript, Python, Go, Java, Rust

**How it works:**

1. Each changed file is parsed with a WASM-based tree-sitter grammar (no native compilation needed)
2. For each changed line range, the smallest enclosing scope (function, method, class) is found in the AST
3. The hunk expands to include the full enclosing scope
4. Collapsed signatures of sibling functions/methods are prepended for orientation (e.g. `// ... export function otherFn()`)
5. If the enclosing scope exceeds 200 lines, or if the language is unsupported, it falls back to the previous ±10 fixed-line expansion

The feature is automatic and requires no configuration. Unsupported languages (CSS, JSON, YAML, etc.) gracefully fall back to fixed-line expansion with zero overhead.

### CodeGraph Tools (experimental)

With `RUSTY_CODEGRAPH=true`, deep-review passes get two more tools backed by a [CodeGraph](https://www.npmjs.com/package/@colbymchenry/codegraph) symbol and call graph:

- `findSymbol`: one symbol's source with its callers and callees
- `exploreCode`: the symbols most relevant to a query, their source, and how they call each other

The aim is to answer "where is this defined, who calls it, what breaks if it changes" in one call instead of a chain of `searchCode` and `getFileContext` round trips. Whether that makes reviews cheaper or better is being measured; the flag may become the default or the tools may be removed.

How it works:

- The index is built once per review from the PR head commit, in a temporary `git worktree` (the CI working tree is the merge commit, which the other tools deliberately do not read). The worktree is deleted when the review ends.
- On a repository of ~230 files and ~34k lines of TypeScript, indexing takes about 3 seconds and 12 MB of temp disk.
- It needs the `codegraph` binary on `PATH`. The Docker image ships it, which costs about +370 MB unpacked and +66 MB compressed (its Linux package bundles its own Node runtime); the size was accepted for the experiment by the maintainer on 2026-10-30. For the local CLI, install it with `npm install -g @colbymchenry/codegraph@1.6.2`. CodeGraph runs with `DO_NOT_TRACK=1`, so its telemetry and update check stay off.
- Every failure degrades to today's tools: the flag is off, the binary is missing, the PR head could not be fetched, or indexing fails or exceeds `RUSTY_CODEGRAPH_INDEX_TIMEOUT_MS`. The skim tier never gets the tools.
- Each review logs one event with `module: "codegraph"` and an `outcome` (`disabled`, `no-binary`, `approximate-checkout`, `index-failed`, `index-timeout`, `ready`), plus index time and file, symbol and edge counts.

The tools stay off unless `RUSTY_CODEGRAPH=true`, even in the image that ships the binary; unset it or set it to anything else to turn them off.

### Git History Tool

Some problems are only visible in history: a migration that reuses the revision id of one that shipped and was reverted looks like a brand new file in the diff. When the CI checkout holds the target branch's full history, deep-review passes get a read-only `gitHistory` tool that runs `git log` on the target branch, by path or by an exact string (`git log -S`), including reverted commits and the reverts. It returns at most 20 commits with up to 10 changed files each, and never sees the PR's own commits.

The default checkouts are shallow, and a shallow history would answer "no commits" for anything older than its boundary, so the tool is only offered when the checkout is not shallow and has `origin/<target>` (or a local `<target>` branch). Turn it on with `fetch-depth: 0` on `actions/checkout` (GitHub) or `fetchDepth: 0` on the `checkout` step (Azure Pipelines). There is no API fallback yet.

When a chunk changes migration files (`migrations/`, `migrate/`, `alembic/versions/`, `prisma/migrations/`, Flyway `V<n>__*.sql`), its prompt also gets a short checklist: revision ids never reused or previously reverted, downgrades that still work after runtime seeding, nullability and backfill assumptions, external resources such as blobs left behind by cascading deletes, and merge migrations that only join heads.

### Ticket Integration

Rusty Bot discovers linked tickets through three mechanisms:

**1. Regex extraction** — scans PR descriptions and branch names for ticket patterns:

- **GitHub Issues**: `#123`, `owner/repo#123`, full URL
- **GitLab Issues**: `https://gitlab.example.com/group/project/-/issues/123` (in GitLab CI mode, bare `#123` is treated as a GitLab issue)
- **Jira**: `PROJ-123`, Jira browse URL
- **Linear**: Linear issue URL
- **Azure DevOps**: `AB#123`, ADO work item URL
- **Branch names**: `feature/123-desc`, `fix/PROJ-123-title`

**2. GitHub linked issues** — queries the `closingIssuesReferences` GraphQL field to find issues linked via closing keywords (`Closes #123`, `Fixes #456`) or the PR Development sidebar.

**3. Azure DevOps linked work items** — calls the PR work items API endpoint to find work items formally linked through the ADO UI, even when they aren't mentioned in the description or branch name.

**4. GitLab linked closing issues** — calls the MR `closes_issues` API endpoint to find issues closed by the MR via closing keywords (`Closes #123`, `Fixes group/project#456`).

All sources are merged and deduplicated before resolution. When tickets are found and the corresponding provider is configured, the review summary includes a compliance assessment.

## Development

```bash
# install
pnpm install

# build all packages
pnpm -r build

# run tests

pnpm test
```

## Claude Code skills

This repo publishes agent skills under `skills/`. They're indexed by [skills.sh](https://skills.sh) and installable with the `skills` CLI:

```bash
# install every skill in this repo
npx skills add jegork/rusty-bot

# or just one
npx skills add jegork/rusty-bot/pr-comment-monitor
```

Available skills:

- **pr-comment-monitor** — detects the remote git provider (GitHub / Azure DevOps / GitLab / Bitbucket), finds the current branch's open PR, handles each new review comment (code edit + push, or reply) and resolves the thread. Runs as a one-shot sweep, as an iterative live-watch loop, or on a schedule via the built-in `loop` skill.

## License

MIT
