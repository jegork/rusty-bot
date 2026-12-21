# Changelog

## [1.26.0](https://github.com/jegork/rusty-bot/compare/v1.25.0...v1.26.0) (2026-12-21)


### Features

* **core:** improve diff coverage for large PR descriptions ([#239](https://github.com/jegork/rusty-bot/issues/239)) ([4ee2874](https://github.com/jegork/rusty-bot/commit/4ee2874a47223f166827ec58f6ffa834578d0dc7))

## [1.25.0](https://github.com/jegork/rusty-bot/compare/v1.24.0...v1.25.0) (2026-12-21)


### Features

* **core:** generate evidence-based PR briefings alongside reviews ([#229](https://github.com/jegork/rusty-bot/issues/229)) ([2d97f93](https://github.com/jegork/rusty-bot/commit/2d97f93c8f731f3612cd302a3564dc5e610461dd))


### Bug Fixes

* **core:** apply repository conventions when judging findings ([#231](https://github.com/jegork/rusty-bot/issues/231)) ([1c5fd5a](https://github.com/jegork/rusty-bot/commit/1c5fd5a30413bbda8479c4e4ad66d12b30c9e388))
* **core:** fail a review pass whose final text holds no review ([#237](https://github.com/jegork/rusty-bot/issues/237)) ([2a536f0](https://github.com/jegork/rusty-bot/commit/2a536f02d4cea3ac859a023980fadd36092ae36c))
* **core:** review the full PR when the merge base is unknown ([#232](https://github.com/jegork/rusty-bot/issues/232)) ([a7f9856](https://github.com/jegork/rusty-bot/commit/a7f9856fd93c755c8ec8e244081571e25333f616))

## [1.24.0](https://github.com/jegork/rusty-bot/compare/v1.23.0...v1.24.0) (2026-12-07)


### Features

* repo-defined risk level rules and required reviewers per level ([#227](https://github.com/jegork/rusty-bot/issues/227)) ([cf7d065](https://github.com/jegork/rusty-bot/commit/cf7d06568e8cf71c6cf79fc49f2f8df4a3af65a6))

## [1.23.0](https://github.com/jegork/rusty-bot/compare/v1.22.0...v1.23.0) (2026-11-25)


### Features

* review whole PRs after target merges and carry unconfirmed concerns forward ([#225](https://github.com/jegork/rusty-bot/issues/225)) ([0e2f797](https://github.com/jegork/rusty-bot/commit/0e2f7973968976cdf7fcd05deb320afee352b99d))

## [1.22.0](https://github.com/jegork/rusty-bot/compare/v1.21.0...v1.22.0) (2026-11-25)


### Features

* assess PR risk against the author's label, with the policy in .rusty-bot.json ([#220](https://github.com/jegork/rusty-bot/issues/220)) ([eec76db](https://github.com/jegork/rusty-bot/commit/eec76db8d14fc99520782e49da6ff08975f3be69))
* **core:** let the judge rule on below-threshold consensus findings ([#219](https://github.com/jegork/rusty-bot/issues/219)) ([327f249](https://github.com/jegork/rusty-bot/commit/327f249545174346c80f0db2d3e4980795a5f736))
* **core:** load repository review skills on demand ([#223](https://github.com/jegork/rusty-bot/issues/223)) ([9429835](https://github.com/jegork/rusty-bot/commit/9429835292b6dbe7998b69599d0841699994c8eb))
* **core:** log tool names per agent step ([#218](https://github.com/jegork/rusty-bot/issues/218)) ([db7a376](https://github.com/jegork/rusty-bot/commit/db7a376556c62a94c755ff1d920fc56b5877e5a1))


### Refactor

* run every CI handler through a shared review pipeline ([#222](https://github.com/jegork/rusty-bot/issues/222)) ([42bd9a9](https://github.com/jegork/rusty-bot/commit/42bd9a9eb4063f795d6a638c7d1ae2b7d25dd81e))

## [1.21.0](https://github.com/jegork/rusty-bot/compare/v1.20.0...v1.21.0) (2026-10-30)


### Features

* **core:** add experimental CodeGraph review tools behind RUSTY_CODEGRAPH ([#217](https://github.com/jegork/rusty-bot/issues/217)) ([78a81b3](https://github.com/jegork/rusty-bot/commit/78a81b34a656e4469cf578817a93c0a6145f0020))
* **core:** raise the convention file limit to 15k tokens ([#214](https://github.com/jegork/rusty-bot/issues/214)) ([b2b30b9](https://github.com/jegork/rusty-bot/commit/b2b30b9e0fd7614e6224994ec93b83f328e02f1d))

## [1.20.0](https://github.com/jegork/rusty-bot/compare/v1.19.0...v1.20.0) (2026-10-29)


### Features

* **cli:** analyze-findings command for consensus raw-findings artifacts ([7173e02](https://github.com/jegork/rusty-bot/commit/7173e02277fe547ee884e3645767df9229f44d0a))
* **consensus:** file sink, cluster variants and env knobs for experiments ([ad62261](https://github.com/jegork/rusty-bot/commit/ad6226159dc32f7478bbf99d320e37e3fdcdeded))
* **consensus:** tag raw-findings records with run id and cluster pass membership ([3784abd](https://github.com/jegork/rusty-bot/commit/3784abdfba383f2a1fb0302380e61f4cb1c3f60e))


### Bug Fixes

* **consensus:** bound experiment knobs and attribute pass records to the right model ([3d107ed](https://github.com/jegork/rusty-bot/commit/3d107ed3db18ca214f9841fde09dac477b3b2b6e))
* **consensus:** measure agreement as mean pairwise overlap between passes ([799b3c3](https://github.com/jegork/rusty-bot/commit/799b3c3531e1291b06ba00921908cf88e3e6aac7))
* **consensus:** treat two empty passes as agreeing ([4a4fe66](https://github.com/jegork/rusty-bot/commit/4a4fe669d821a903c7f639002e1fd95e395a2ecd))
* **core:** distinguish unavailable code search from no matches ([4fd0401](https://github.com/jegork/rusty-bot/commit/4fd0401a02f3dc0f4529feddaa360064e5abffdf))
* **diff:** review deletion-only hunks and match ignore patterns at any depth ([97d0ada](https://github.com/jegork/rusty-bot/commit/97d0ada8ebaf0a7d6c18749871bea7edfda23c58))
* **github:** fail fast on code-search rate limits and report unavailable searches ([8735bf3](https://github.com/jegork/rusty-bot/commit/8735bf31bb19e9ace886971b60535281e898aedf))
* **github:** start the webhook server from a dedicated entry module ([e75e229](https://github.com/jegork/rusty-bot/commit/e75e229c3f675fee8be4da2ecdb13e967666fed8))
* **prior-context:** only trust the context marker in the comment header ([3332fa4](https://github.com/jegork/rusty-bot/commit/3332fa4061458fc25bc8b4e7daa3b7988dc3193a))
* **prompts:** delimit untrusted PR content in every agent prompt ([292f8d4](https://github.com/jegork/rusty-bot/commit/292f8d4bcf3c584837723c841c7d0e914f8d09b8))
* **review:** fail fast on tool-loop exhaustion, summarize LLM errors in logs, reset step counter per attempt ([0f12c3e](https://github.com/jegork/rusty-bot/commit/0f12c3e8178f4127915d964c2f9dec9e5320003b))


### Refactor

* **core:** replace Mastra with direct AI SDK calls ([#212](https://github.com/jegork/rusty-bot/issues/212)) ([cce6852](https://github.com/jegork/rusty-bot/commit/cce6852e410c804482a6cbb18394db092a2b0822))

## [1.19.0](https://github.com/jegork/rusty-bot/compare/v1.18.0...v1.19.0) (2026-10-20)


### Features

* **consensus:** warn and flag homogeneous ensembles ([1921a05](https://github.com/jegork/rusty-bot/commit/1921a05fe124a9c90b3022213d25b7f864709826))


### Bug Fixes

* **consensus:** apply token budget to every consensus pass ([e9942fd](https://github.com/jegork/rusty-bot/commit/e9942fd9720d7fd25a91167a8c4c462a525f6543))
* **consensus:** clamp threshold and validate consensus config ([845f8ca](https://github.com/jegork/rusty-bot/commit/845f8ca6c4d6130cc2572cdb613507275e5749ad))
* **consensus:** preserve caller order through compressDiff ([bbf1b0a](https://github.com/jegork/rusty-bot/commit/bbf1b0a3140e950bee1ca3d1fff315ca0d3e27a2))
* **consensus:** warn only on invalid configured thresholds ([0ff5533](https://github.com/jegork/rusty-bot/commit/0ff55332cf5ba917cfcab7f549482489f022400c))
* **review:** bound each review pass with a time budget ([c471e29](https://github.com/jegork/rusty-bot/commit/c471e292c6a8e86fc0fd0ddd5ff917d4dcfc2d45))


### Refactor

* **core:** move normalizePath to a leaf module to break an import cycle ([393e35d](https://github.com/jegork/rusty-bot/commit/393e35dce76cbb9163921fe6ae5324e8315b275e))


### Documentation

* document RUSTY_FLAG_SCOPE_CREEP in .env.example ([05e638c](https://github.com/jegork/rusty-bot/commit/05e638c9c2b87eb45494d9dc33da41b74512e7a0))
* document RUSTY_REVIEW_PASS_TIMEOUT_MS and RUSTY_REVIEW_DEADLINE_MS ([df9a308](https://github.com/jegork/rusty-bot/commit/df9a308571a4a9c70ecd58e3c353d4f99f32626e))

## [1.18.0](https://github.com/jegork/rusty-bot/compare/v1.17.1...v1.18.0) (2026-09-28)


### Features

* **models:** accept :effort suffix for azure-openai models ([#207](https://github.com/jegork/rusty-bot/issues/207)) ([26ad310](https://github.com/jegork/rusty-bot/commit/26ad310dc7a31f968122355e073fbd802b7331b3))

## [1.17.1](https://github.com/jegork/rusty-bot/compare/v1.17.0...v1.17.1) (2026-09-25)


### Bug Fixes

* **review:** force a final answer step when RUSTY_LLM_MAX_STEPS is unset ([#205](https://github.com/jegork/rusty-bot/issues/205)) ([7e72daf](https://github.com/jegork/rusty-bot/commit/7e72dafcbd4d12dcccbc5b03bb5091e8c6ed0ece))

## [1.17.0](https://github.com/jegork/rusty-bot/compare/v1.16.1...v1.17.0) (2026-09-25)


### Features

* **models:** accept model:effort suffix for reasoning effort ([#204](https://github.com/jegork/rusty-bot/issues/204)) ([cf9b4a5](https://github.com/jegork/rusty-bot/commit/cf9b4a5de17a539afc6ab29f5419c603a5f52899))
* **review:** promote skim files to the deep tier when skim fails ([0db6409](https://github.com/jegork/rusty-bot/commit/0db6409048eb5a3c3e289f734d3fafc2896f8054))


### Bug Fixes

* **build:** clear dist/prompts before copying so template edits take effect ([539597e](https://github.com/jegork/rusty-bot/commit/539597e23d53462a866cf15f6e8f356839165d1d))
* **prompts:** make the system prompt tier-aware ([b663838](https://github.com/jegork/rusty-bot/commit/b6638381bb4732b62bfb65928eeba1c7a094cce0))
* **review:** fail fast on empty completions, degrade tier failures ([e9c5c1f](https://github.com/jegork/rusty-bot/commit/e9c5c1f4c3a6f1f52121cb1988b20b5e93f79050))

## [1.16.1](https://github.com/jegork/rusty-bot/compare/v1.16.0...v1.16.1) (2026-05-21)


### Bug Fixes

* **model:** supply placeholder apiKey to createAzure for Entra ID paths so @ai-sdk/azure's pre-flight loadApiKey doesn't throw ([#200](https://github.com/jegork/rusty-bot/issues/200)) ([6853c7f](https://github.com/jegork/rusty-bot/commit/6853c7f640b7674f996b8a2b4273dc6fcb8fa39f))

## [1.16.0](https://github.com/jegork/rusty-bot/compare/v1.15.0...v1.16.0) (2026-05-21)


### Features

* **model:** Entra ID auth for multi-deployment azure-openai/azure-foundry/azure-anthropic setups ([#198](https://github.com/jegork/rusty-bot/issues/198)) ([7a3e1c5](https://github.com/jegork/rusty-bot/commit/7a3e1c5acf92600e694412bf91dd992f3d927b63))

## [1.15.0](https://github.com/jegork/rusty-bot/compare/v1.14.3...v1.15.0) (2026-05-20)


### Features

* **github-server:** webhook delivery dedupe + concurrency semaphore ([#197](https://github.com/jegork/rusty-bot/issues/197)) ([606478e](https://github.com/jegork/rusty-bot/commit/606478e98493d349df28dc0056446b9be102de94))


### Bug Fixes

* bug fixes and API improvements (clean subset) ([#193](https://github.com/jegork/rusty-bot/issues/193)) ([9ca798b](https://github.com/jegork/rusty-bot/commit/9ca798b4c54937453ab0e23ce874dc48d5e903c1))
* **consensus:** honest ticket-compliance fallback when pass 0 fails ([#194](https://github.com/jegork/rusty-bot/issues/194)) ([9d3d4b6](https://github.com/jegork/rusty-bot/commit/9d3d4b61ef72bfd5f881755420fb6a6d03f00964))
* **description:** augment existing description in-place on incremental re-reviews ([#190](https://github.com/jegork/rusty-bot/issues/190)) ([0d7746c](https://github.com/jegork/rusty-bot/commit/0d7746cbbdeac665284e5090023d7728136aeed2))
* **github-storage:** serialize concurrent writes through a promise-chain mutex ([#196](https://github.com/jegork/rusty-bot/issues/196)) ([fdc81a3](https://github.com/jegork/rusty-bot/commit/fdc81a317877405ecd8f16715bd8a4750a94df6c))
* **prompt:** treat linked tickets as context, not a per-PR checklist ([#192](https://github.com/jegork/rusty-bot/issues/192)) ([8100d7e](https://github.com/jegork/rusty-bot/commit/8100d7e415a960689a039453a5683940556678e8))
* **review:** move anti-meta-narrative rules into the base system prompt ([#189](https://github.com/jegork/rusty-bot/issues/189)) ([b64e388](https://github.com/jegork/rusty-bot/commit/b64e38811b72e423ac83751f4af9ed93e6f838de))


### Performance

* **github:** cache PR-comments fetch within a provider instance ([#195](https://github.com/jegork/rusty-bot/issues/195)) ([d0d8ebe](https://github.com/jegork/rusty-bot/commit/d0d8ebe69d936d86a9f7d3c378225db179f0913a))

## [1.14.3](https://github.com/jegork/rusty-bot/compare/v1.14.2...v1.14.3) (2026-05-14)


### Bug Fixes

* **prior-context:** carry forward filesReviewed so incremental re-reviews keep coverage memory ([#187](https://github.com/jegork/rusty-bot/issues/187)) ([7a17a8d](https://github.com/jegork/rusty-bot/commit/7a17a8d03d6277a0b302aabb090f65af195638ce))

## [1.14.2](https://github.com/jegork/rusty-bot/compare/v1.14.1...v1.14.2) (2026-05-14)


### Bug Fixes

* **review:** inject final-step prompt addendum to prevent investigation-state summaries ([#185](https://github.com/jegork/rusty-bot/issues/185)) ([a8df9a7](https://github.com/jegork/rusty-bot/commit/a8df9a7c6b5787be5d3162da293ac67609c9fe93))
* when prepareStep forces tool-free mode on the final step, also override ([a8df9a7](https://github.com/jegork/rusty-bot/commit/a8df9a7c6b5787be5d3162da293ac67609c9fe93))

## [1.14.1](https://github.com/jegork/rusty-bot/compare/v1.14.0...v1.14.1) (2026-05-14)


### Bug Fixes

* **consensus:** degrade gracefully when at least one pass survives ([#180](https://github.com/jegork/rusty-bot/issues/180)) ([4f06647](https://github.com/jegork/rusty-bot/commit/4f066479626d626fcfea1d2bba41b8ca06a5d9ab))
* **formatter:** credit only successful pass models, annotate failures ([#183](https://github.com/jegork/rusty-bot/issues/183)) ([cb9f8be](https://github.com/jegork/rusty-bot/commit/cb9f8be1ee078ad39d6fa926cc2e9c10e0b4eb39))
* **github:** retry per-comment on 422 instead of failing the whole review ([#182](https://github.com/jegork/rusty-bot/issues/182)) ([eccaa76](https://github.com/jegork/rusty-bot/commit/eccaa76eb65e1a3dd5a3e9f8097fe4c1391ba1fd))


### Performance

* **judge:** emit per-finding excerpt context once (port of [#169](https://github.com/jegork/rusty-bot/issues/169)) ([#178](https://github.com/jegork/rusty-bot/issues/178)) ([d34c4e8](https://github.com/jegork/rusty-bot/commit/d34c4e8fb7c100ec28368773e4cf7d67768658ff))
* **review:** retry just the structurer on cached prose before rerolling ([#181](https://github.com/jegork/rusty-bot/issues/181)) ([8d09611](https://github.com/jegork/rusty-bot/commit/8d09611e6003bc0e0d4b2412f395a26ef5b01cf9))

## [1.14.0](https://github.com/jegork/rusty-bot/compare/v1.13.0...v1.14.0) (2026-05-11)


### Features

* instrument per-pass findings + per-step finishReason behind debug flags ([#174](https://github.com/jegork/rusty-bot/issues/174)) ([72926d2](https://github.com/jegork/rusty-bot/commit/72926d2cb79ad412fad76330f9cd42b97c35f341))


### Bug Fixes

* **core:** union joining-finding tokens into cluster comparison vocabulary ([#176](https://github.com/jegork/rusty-bot/issues/176)) ([38c6f97](https://github.com/jegork/rusty-bot/commit/38c6f9796c7d5c4239d85c747c14b040c27858c5))

## [1.13.0](https://github.com/jegork/rusty-bot/compare/v1.12.1...v1.13.0) (2026-05-09)


### Features

* native Ollama (local + Ollama Cloud) provider, mixable in consensus ([#172](https://github.com/jegork/rusty-bot/issues/172)) ([427a058](https://github.com/jegork/rusty-bot/commit/427a058c7cea8a1fdd47fd1770a805405d0422c0))

## [1.12.1](https://github.com/jegork/rusty-bot/compare/v1.12.0...v1.12.1) (2026-05-09)


### Bug Fixes

* **core:** raise undici headers/body timeouts to 10 min for slow LLM routes ([#171](https://github.com/jegork/rusty-bot/issues/171)) ([5615eae](https://github.com/jegork/rusty-bot/commit/5615eae3d17784e96d916b726536c53e5d7164b8))


### Performance

* **core:** emit diff context once instead of duplicating across hunk blocks ([#169](https://github.com/jegork/rusty-bot/issues/169)) ([10477b7](https://github.com/jegork/rusty-bot/commit/10477b7393b66f5755b74dbdc1ac6867299fa9e1))

## [1.12.0](https://github.com/jegork/rusty-bot/compare/v1.11.1...v1.12.0) (2026-05-09)


### Features

* **incremental:** carry prior summary + findings forward across re-reviews ([#168](https://github.com/jegork/rusty-bot/issues/168)) ([5792009](https://github.com/jegork/rusty-bot/commit/5792009cb5ed0066647102b3a583f92f94d91df1))


### Performance

* **judge:** send per-finding diff excerpts instead of the full PR diff ([#166](https://github.com/jegork/rusty-bot/issues/166)) ([21dff1a](https://github.com/jegork/rusty-bot/commit/21dff1a74d37c35e79f307236749c5aad114a2cd))

## [1.11.1](https://github.com/jegork/rusty-bot/compare/v1.11.0...v1.11.1) (2026-05-07)


### Performance

* **core:** cap get-file-context content at 12k chars with truncation hint ([#164](https://github.com/jegork/rusty-bot/issues/164)) ([115de35](https://github.com/jegork/rusty-bot/commit/115de359166d38208436ab5ae3deabf49496de96))

## [1.11.0](https://github.com/jegork/rusty-bot/compare/v1.10.0...v1.11.0) (2026-05-07)


### Features

* **core:** enable adaptive pass planning by default ([#160](https://github.com/jegork/rusty-bot/issues/160)) ([92e71a7](https://github.com/jegork/rusty-bot/commit/92e71a7058706ea0e68ed544111196cfe70b4608))
* **core:** surface structuring model and zero-token responses in review logs ([#162](https://github.com/jegork/rusty-bot/issues/162)) ([ae9ce42](https://github.com/jegork/rusty-bot/commit/ae9ce4275b13763bae588a24548d88b511bb7ffd))


### Performance

* **core:** cache tool calls within a review pass ([#159](https://github.com/jegork/rusty-bot/issues/159)) ([36a4eef](https://github.com/jegork/rusty-bot/commit/36a4eefd2f27f244d8f7c283816989878c016a3b))
* **core:** cap search-code tool results to 5 hits with 300-char fragments ([#163](https://github.com/jegork/rusty-bot/issues/163)) ([1268deb](https://github.com/jegork/rusty-bot/commit/1268deb97e22b6d7ab4c17b812bdc1a15d0a0567))

## [1.10.0](https://github.com/jegork/rusty-bot/compare/v1.9.0...v1.10.0) (2026-05-06)


### Features

* **core:** add RUSTY_LLM_STRUCTURING_MODEL for two-pass review ([#157](https://github.com/jegork/rusty-bot/issues/157)) ([d24cf58](https://github.com/jegork/rusty-bot/commit/d24cf588eca9d933a4c1c0cf8b87bf0ab0466edd))

## [1.9.0](https://github.com/jegork/rusty-bot/compare/v1.8.0...v1.9.0) (2026-05-06)


### Features

* **core:** add RUSTY_LLM_DISABLE_THINKING per-deployment knob for Foundry ([#151](https://github.com/jegork/rusty-bot/issues/151)) ([57396e9](https://github.com/jegork/rusty-bot/commit/57396e9ca0b8d3c36e53cfc428800968ae6c1e5a))
* **core:** add RUSTY_LLM_MAX_STEPS cap on tool-use trajectories ([#152](https://github.com/jegork/rusty-bot/issues/152)) ([6371d93](https://github.com/jegork/rusty-bot/commit/6371d93c7945b8febfe2ed2abe08f3568bd10db5))

## [1.8.0](https://github.com/jegork/rusty-bot/compare/v1.7.0...v1.8.0) (2026-05-06)


### Features

* **core:** include model and token usage in review pass logs ([#149](https://github.com/jegork/rusty-bot/issues/149)) ([f82f719](https://github.com/jegork/rusty-bot/commit/f82f71999e9b8ee78337096578c940817f91f4b0))

## [1.7.0](https://github.com/jegork/rusty-bot/compare/v1.6.0...v1.7.0) (2026-05-06)


### Features

* **core:** route non-OpenAI Azure AI Foundry models via chat completions ([#147](https://github.com/jegork/rusty-bot/issues/147)) ([f56d258](https://github.com/jegork/rusty-bot/commit/f56d258f95ceeb5051cd07216db6609cb27a7df9))

## [1.6.0](https://github.com/jegork/rusty-bot/compare/v1.5.1...v1.6.0) (2026-05-06)


### Features

* **core:** support Anthropic models on Azure AI Foundry (API key + Entra ID) ([#145](https://github.com/jegork/rusty-bot/issues/145)) ([286324a](https://github.com/jegork/rusty-bot/commit/286324a1792eb9a7584b8305b81812e29af722cf))

## [1.5.1](https://github.com/jegork/rusty-bot/compare/v1.5.0...v1.5.1) (2026-05-06)


### Bug Fixes

* **docker:** create /home/rusty so ADO container handler can chdir there ([#143](https://github.com/jegork/rusty-bot/issues/143)) ([b7109a9](https://github.com/jegork/rusty-bot/commit/b7109a9387a841bbc62c9c72fd874f85a99d1a74))

## [1.5.0](https://github.com/jegork/rusty-bot/compare/v1.4.0...v1.5.0) (2026-05-05)


### Features

* **agents:** forward jsonPromptInjection through judge/triage/description/title ([#139](https://github.com/jegork/rusty-bot/issues/139)) ([86c38da](https://github.com/jegork/rusty-bot/commit/86c38da34b6bd4c2118b1bcf521447f07a5d61bd))
* **review:** treat requesty/fireworks/* as native json_schema and switch CI to fireworks v4-pro ([#136](https://github.com/jegork/rusty-bot/issues/136)) ([ac0a4a4](https://github.com/jegork/rusty-bot/commit/ac0a4a40289d91c65b75654aa5a10fd42fde5d34))


### Bug Fixes

* **docker:** default container to root so CI handlers can provision their agent ([#138](https://github.com/jegork/rusty-bot/issues/138)) ([ddab03d](https://github.com/jegork/rusty-bot/commit/ddab03d47de9e3bbd8b8f5dc634cbc034a12ceb4))

## [1.4.0](https://github.com/jegork/rusty-bot/compare/v1.3.1...v1.4.0) (2026-05-05)


### Features

* **review:** auto-fallback to prompt-injected JSON for non-json_schema models ([#133](https://github.com/jegork/rusty-bot/issues/133)) ([32b7a36](https://github.com/jegork/rusty-bot/commit/32b7a36e9986ed3aa129dd8d368c542033c18575))


### Bug Fixes

* **docker:** include packages/cli/package.json in workspace install ([#134](https://github.com/jegork/rusty-bot/issues/134)) ([a151a5d](https://github.com/jegork/rusty-bot/commit/a151a5df9fcbe5283fa37645f531833d1a2f1794))

## [1.3.1](https://github.com/jegork/rusty-bot/compare/v1.3.0...v1.3.1) (2026-05-03)


### Bug Fixes

* **review:** apply per-model temperature constraints across all agent paths ([#131](https://github.com/jegork/rusty-bot/issues/131)) ([d436355](https://github.com/jegork/rusty-bot/commit/d436355c0efe08c18e20fe1466808f2228cc26ae))

## [1.3.0](https://github.com/jegork/rusty-bot/compare/v1.2.0...v1.3.0) (2026-05-03)


### Features

* add @rusty-bot/cli and multi-model review stack ([#111](https://github.com/jegork/rusty-bot/issues/111)) ([2177a01](https://github.com/jegork/rusty-bot/commit/2177a01e8f6bd7134c54b99b75cef45c8f318a3e))
* add GitLab + GitLab CI integration ([#108](https://github.com/jegork/rusty-bot/issues/108)) ([3e1e4fd](https://github.com/jegork/rusty-bot/commit/3e1e4fdf02516a2a3a5c8d32176236aadf7fda00))
* **cli:** add @rusty-bot/cli for local terminal-based reviews ([#106](https://github.com/jegork/rusty-bot/issues/106)) ([f94368e](https://github.com/jegork/rusty-bot/commit/f94368e62524b4d3ecc6ca545ef66388036e3b93))


### Bug Fixes

* **ci:** set kimi-k2.5 review pass temperature to 1 ([#130](https://github.com/jegork/rusty-bot/issues/130)) ([fdca1b6](https://github.com/jegork/rusty-bot/commit/fdca1b639f148012e83fe7d4b922f30d3b8bcfb3))
* **formatter:** show all reviewer models in summary footer ([#128](https://github.com/jegork/rusty-bot/issues/128)) ([00c9366](https://github.com/jegork/rusty-bot/commit/00c9366df2c6ca033309860b8fa605829fee1636))

## [1.2.0](https://github.com/jegork/rusty-bot/compare/v1.1.0...v1.2.0) (2026-05-02)


### Features

* add graph-ranked review context ([8660e55](https://github.com/jegork/rusty-bot/commit/8660e557d5336ca88e1ed59274fd543b026c014d))
* add tiered tree-sitter context expansion ([5caa297](https://github.com/jegork/rusty-bot/commit/5caa2979684086aa08086794229ec54c5a8b9f5c))
* tighten review finding filters ([c10f8ad](https://github.com/jegork/rusty-bot/commit/c10f8ad11cf56f62b6c5e459fd1f8792b66fad4c))

## [1.1.0](https://github.com/jegork/rusty-bot/compare/v1.0.1...v1.1.0) (2026-05-02)


### Features

* incremental review against last-reviewed state ([cd180ef](https://github.com/jegork/rusty-bot/commit/cd180ef34ca47246ce6aa340f0f961f5883e3910))
* incremental review against last-reviewed state ([971482b](https://github.com/jegork/rusty-bot/commit/971482b6db4d53516968ae046dd9086df7066b0d))
* rewrite non-conventional PR titles into conventional commits ([a4014ef](https://github.com/jegork/rusty-bot/commit/a4014ef86abf31915e3122ba52f8e3249a548e87))
* rewrite non-conventional PR titles via RUSTY_RENAME_TITLE_TO_CONVENTIONAL ([26af07d](https://github.com/jegork/rusty-bot/commit/26af07df0570f4498bd557c2665d90982c26ad33))
* support adaptive multi-model consensus ([6baf183](https://github.com/jegork/rusty-bot/commit/6baf183e2f31efdf1d23131e93636229d731be1d))
* support per-pass models and adaptive consensus passes ([5b50200](https://github.com/jegork/rusty-bot/commit/5b50200c934ebc1e267fb96c14137fe49be6727f))


### Bug Fixes

* configure provider cache options dynamically ([a7edd72](https://github.com/jegork/rusty-bot/commit/a7edd72965154f6d5918e5b3794d1bcc41922b1c))
* configure provider cache options dynamically ([3e047a3](https://github.com/jegork/rusty-bot/commit/3e047a351001ac897456315681a56e9b4e4122ba))
* constrain reviewer finding paths to the chunk's file set ([9dc11b7](https://github.com/jegork/rusty-bot/commit/9dc11b72fe171e886b419050bd8fa0d039776047))
* constrain reviewer finding paths to the chunk's file set ([ba4e344](https://github.com/jegork/rusty-bot/commit/ba4e344c35e908d64ec6e9750296abf6b207f03d))
* drop findings that don't anchor to the diff ([9223458](https://github.com/jegork/rusty-bot/commit/92234585e8d21afaa388d192b36994ebdeb7057b))
* drop findings that don't anchor to the diff before posting inline comments ([b44af97](https://github.com/jegork/rusty-bot/commit/b44af97f672a5da82b9a6bb922d4d9bebce895fc))
* harden title rewriting against length limits and empty fields ([d3c5bc2](https://github.com/jegork/rusty-bot/commit/d3c5bc284d69ef25e0aeebdc85da4e3939f3f2a9))
* prefix docs base path on getting-started links ([e894f55](https://github.com/jegork/rusty-bot/commit/e894f55947868e7c5a47733f50d5dba0e1168b25))
* prefix docs base path on getting-started links ([040b9ff](https://github.com/jegork/rusty-bot/commit/040b9ff0715940536d4d49a5a6c520adc37e28af))
* preserve droppedFindings through mergeResults ([9e905f2](https://github.com/jegork/rusty-bot/commit/9e905f27a736649d4875ae9b4ca6cbb5d0f9767e))
* preserve droppedFindings through mergeResults ([8e30fe0](https://github.com/jegork/rusty-bot/commit/8e30fe09c1e7380b4eabf86f14abf346bf25d27b)), closes [#84](https://github.com/jegork/rusty-bot/issues/84)
* retry consensus passes on transient LLM errors ([4bd5c06](https://github.com/jegork/rusty-bot/commit/4bd5c06dfa4364a7e262d22575567042ec762ea6))
* retry consensus passes on transient LLM errors with bounded backoff ([bf950db](https://github.com/jegork/rusty-bot/commit/bf950dbf3b4c253188d1f96cee8ad86bca4f708c))
* truncate generated PR description to ADO 4000-char limit ([432a797](https://github.com/jegork/rusty-bot/commit/432a797f8e6fba32f7383ae2ed890da9d9efa788))
* truncate generated PR description to ADO 4000-char limit ([0083cdd](https://github.com/jegork/rusty-bot/commit/0083cdd3e22b5a11148309422c2c6917d63f7637)), closes [#86](https://github.com/jegork/rusty-bot/issues/86)
* use current agent default options ([59733ea](https://github.com/jegork/rusty-bot/commit/59733ea7256374ff1673cbccdb5899dd01f34b64))


### Documentation

* add MCP tools guide and document missing env vars ([f122739](https://github.com/jegork/rusty-bot/commit/f12273936a79330872671d9291a69e8c9d4d250e))
* add multi-model review preset ([9aebc37](https://github.com/jegork/rusty-bot/commit/9aebc37f0a955c43e2afb654776aa61f11a39cf7))
* add PR title rewriting guide and env-var reference ([dfaf1bc](https://github.com/jegork/rusty-bot/commit/dfaf1bcde48f15a4ba0ac192fcc6b9ce3b7faad2))
* address bot review on mcp-tools guide and env-vars phrasing ([d787756](https://github.com/jegork/rusty-bot/commit/d787756c16d45e10c3385c804788b1c0c528ca92))
* correct mcp env-inheritance — secrets must live in the env block ([62c6f69](https://github.com/jegork/rusty-bot/commit/62c6f69f6eeb14064b2feccda56f8e952657682a))
* document PR title rewriting feature ([577e700](https://github.com/jegork/rusty-bot/commit/577e7002574a08a9bb5331a3522f53e1e4dde7d8))
* link landing-page feature cards and richer getting-started next steps ([a63e920](https://github.com/jegork/rusty-bot/commit/a63e920b5328ce730e9101d20730ac6875b6240e))
* polish landing page, add MCP tools guide, document missing env vars ([4b51886](https://github.com/jegork/rusty-bot/commit/4b518865779793ede5096f1cd450e2cbf2be7f76))

## [1.0.1](https://github.com/jegork/ai-review/compare/v1.0.0...v1.0.1) (2026-04-24)


### Documentation

* full documentation overhaul ([dbf0520](https://github.com/jegork/ai-review/commit/dbf052061cb2bfd88ff26d6650e3b6173a1f9770))
* full documentation overhaul — providers, guides, env-vars ([f2ef26e](https://github.com/jegork/ai-review/commit/f2ef26e49555506d2bca9a0492e3245634e40263))

## 1.0.0 (2026-04-23)


### Features

* consensus voting — multi-pass review with majority filtering ([f43d4da](https://github.com/jegork/ai-review/commit/f43d4dafbc31ea43f9803c7a88dd10afcca33792))
* integrate semgrep as deterministic security pre-pass ([0286243](https://github.com/jegork/ai-review/commit/028624367f568b89fb60eb1d966e12e8e101c396)), closes [#5](https://github.com/jegork/ai-review/issues/5)
* integrate Semgrep as deterministic security pre-pass ([1fcd6cb](https://github.com/jegork/ai-review/commit/1fcd6cb159e557963c5e1d00bf91e349d9e4980f))
* tree-sitter context expansion with function boundaries ([#6](https://github.com/jegork/ai-review/issues/6)) ([8ec7e3f](https://github.com/jegork/ai-review/commit/8ec7e3f3c272950b153c52cdd2cfcdd285195cbb))


### Bug Fixes

* build action image from Dockerfile ([424cf40](https://github.com/jegork/ai-review/commit/424cf409eafad11a2edc893947ca40199088d2e5))
* build action image from Dockerfile instead of resolving github.action_ref ([7763a0e](https://github.com/jegork/ai-review/commit/7763a0e4d626a407ad4da65201ab97a56a4cea34))
* default workDir to process.cwd() in semgrep runner ([12a3313](https://github.com/jegork/ai-review/commit/12a331367120dbd32c039730f84d47be2f19dc17))
* install charset-normalizer for opengrep rule downloads ([0c87c1e](https://github.com/jegork/ai-review/commit/0c87c1ec6e753f758c7868c0d323bac3bf204044))
* install charset-normalizer for opengrep's bundled requests lib ([ad9d1bd](https://github.com/jegork/ai-review/commit/ad9d1bdefbf889fc4c5a15e32924f9fcf979f04b))
* pass target files as positional args instead of --target-list ([eb137d9](https://github.com/jegork/ai-review/commit/eb137d9a2c4208cd617e981acccfdfdfc92fd647))
* pass target files as positional args to opengrep ([d016d9d](https://github.com/jegork/ai-review/commit/d016d9d3377f023f5de8ca16c389b7a927e1400d))
* pin charset-normalizer and chardet versions in Dockerfile ([193c9fd](https://github.com/jegork/ai-review/commit/193c9fd8658236be362bb4023c5c3d58fbc6605b))
* pin opengrep binary in Dockerfile, add missing tests ([fd6ff27](https://github.com/jegork/ai-review/commit/fd6ff27c8dfa37c9c343947da85ad1a9ac4525d7))
* prevent summary-only findings from being invisible to consensus pipeline ([4ed135a](https://github.com/jegork/ai-review/commit/4ed135aca053ad5bd0f3c0ef4cead528c0ccbb3d))
* show error instead of 'clean' when semgrep scan fails ([f5150c5](https://github.com/jegork/ai-review/commit/f5150c58b61aff1fb89a3d4155926295877171d3))
* show error over generic not-available message in opengrep stats ([923308e](https://github.com/jegork/ai-review/commit/923308ea794e440c0dcd746f209c0ed356330c5c))
* use 4-backtick fences for semgrep snippets and wire workDir through to execFile ([15e47e3](https://github.com/jegork/ai-review/commit/15e47e3bf5c41a210a4ee158b3c9274a25f707f5))


### Refactor

* export filterOpenGrepForFiles and test against real impl ([df8804d](https://github.com/jegork/ai-review/commit/df8804d268478c69c6679e9be0772d8cfddac23a))
* switch from semgrep to opengrep (LGPL-2.1) ([6334e56](https://github.com/jegork/ai-review/commit/6334e56bc59109ca2acb95d2bf159f6e546bc00b)), closes [#5](https://github.com/jegork/ai-review/issues/5)


### Documentation

* add semgrep pre-scan section to README ([668ecbd](https://github.com/jegork/ai-review/commit/668ecbd94620315f3710576271a4bb4e91737c60))
* document consensus voting in README ([a633579](https://github.com/jegork/ai-review/commit/a633579b7616e2cc60b9d88d5b56f23c14f5b342))
* document tree-sitter context expansion in README ([4d0573e](https://github.com/jegork/ai-review/commit/4d0573e0645894ad1ed73fa2063a870d31e0feed))
* scaffold Starlight site and Pages deploy workflow ([851d48d](https://github.com/jegork/ai-review/commit/851d48dc893fc3d0e956f317c986aaea70c64b06))
* scaffold Starlight site and Pages deploy workflow ([79f1b90](https://github.com/jegork/ai-review/commit/79f1b9072cddcbb2f0247775da7266866926367e))
