# Scoped retrieval evaluation

This evaluation compares **no shared context**, **scoped lexical search**, and **scoped lexical plus graph search**. Every arm uses the same question, empty conversation history, context caps, and input budget. The runner uses the extension's actual collection scoping, Markdown loader, decision lifecycle, retriever, and prompt fitter. VS Code host services are stubbed. It compares source IDs and evidence in the fitted prompt, including when the model budget removes the entire context block.

## Starter corpus and retrieval result

The [starter corpus](../scripts/retrieval-evaluation-corpus.cjs) has 32 questions grounded in Context Sync's code, documentation, and development history. The notes are summaries written for this evaluation, and some questions are paraphrases. The three vaults simulate repo, shared, and out-of-scope collections. The development and held-out labels were assigned before running comparisons. This corpus has one set of labels. Independent labeling and pilot question collection are pending.

Run the comparison with no provider calls:

```sh
npm run evaluate:retrieval -- --output=out/retrieval-evaluation.json
```

Use `--split=heldout` to run only the 12 previously designated held-out questions. Use `--corpus=/path/to/approved-corpus.json` to replace the starter corpus. Supply `version`, `origin`, `collections`, `notes`, and `questions` in the same shape as the starter corpus. Each question must select a configured repo and either list its expected source IDs and evidence excerpts or supply an empty `gold` array. Each note should include its supporting code, policy, or review evidence. Collect 30–50 approved real team questions, use a second reviewer to agree on labels, and split related question families before tuning. Keep raw team data in an approved location.

| Sample | No shared context | Scoped lexical | Scoped hybrid |
| --- | ---: | ---: | ---: |
| All 32 questions, source and fact hits | 0/31 | 30/31 | 31/31 |
| Held-out 12 questions, source and fact hits | 0/13 | 13/13 | 13/13 |
| Held-out fitted context bytes | 0 | 17,718 | 21,892 |
| Held-out non-gold sources returned | 0 | 36 | 44 |

The hybrid gain came from one development paraphrase about whether a successful save means a teammate can retrieve the note. There were no supporting-fact regressions on this corpus. Hybrid selected eight additional held-out sources without adding a labeled hit and sent about 24% more context bytes. Keep lexical as the default and hybrid optional. These counts describe retrieval from the starter corpus.

## Model answer runs

Start the desired local model before running the optional Ollama adapter. It defaults to `qwen3:8b`; override with `CONTEXTSYNC_OLLAMA_MODEL`. It uses a loopback endpoint only, with cloud usage controlled by the Ollama server configuration. It records the provider-reported prompt token count when available. Actual input tokens are recorded separately from byte counts and byte-based fitting. See the [Ollama chat API](https://docs.ollama.com/api/chat).

```sh
npm run evaluate:retrieval -- --split=heldout \
  --adapter=scripts/evaluation-adapters/ollama.cjs \
  --output=out/retrieval-answers.json --review-output=out/retrieval-review.json
```

For another provider, the adapter exports a model identifier, optional non-secret `configuration`, and `generate(messages)` returning `{ text, inputTokens?, finishReason? }`. The adapter can supply an async `countTurn(turn)` and a `countUnit` for the fitting budget. Set `--input-budget` explicitly when using a tokenizer. Use a single model snapshot and decoding configuration across arms. The reports contain model responses and excerpts, so store them where the source material is approved to go. The runner saves a checkpoint after all three arms finish for each question. After an interruption, compare completed pairs only and report the smaller sample size.

### Local model smoke result

Qwen3 8B Q4_K_M ran with Ollama 0.16.2 on CPU. The model manifest SHA-256 was `500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41`. The full held-out CPU attempt was interrupted. A separate three-question run completed all nine responses. It used the full starter note vaults and selected `queue-original`, `scope-and-acl`, and `outside-collection`. Codex graded the responses from the mode-hidden review packet. Independent review is pending.

| Three-question smoke | No shared context | Scoped lexical | Scoped hybrid |
| --- | ---: | ---: | ---: |
| Grounded correct answers | 0/2 | 2/2 | 2/2 |
| Correct abstentions | 0/1 | 1/1 | 1/1 |
| Irrelevant citations | 3/3 | 0/3 | 0/3 |
| Observed input tokens across three requests | 190 | 1,229 | 1,415 |

Both retrieval modes recovered the two answerable questions and abstained on the out-of-scope question. Hybrid used about 15% more input tokens than lexical in this smoke. The small sample and single reviewer limit the result to a workflow check. Re-run with a teammate-labeled pilot corpus before making a general answer-quality claim.

## Answer grading

Share the separate review file with reviewers. It includes the question, labeled facts, supplied excerpts, and response. It omits arm names and randomizes review order deterministically by opaque ID; the absence of context can still reveal the control arm. Reviewers should check factual support against the provided evidence and the approved source material, and flag unsupported claims. Use a second reviewer to resolve disagreements before reporting team results.

Create a grades JSON array with one entry per response:

```json
[
  {
    "id": "<opaque review ID>",
    "correctFactIds": ["f1"],
    "unsupportedClaims": 0,
    "citations": [{"source": "context:publication", "supportsFactIds": ["f1"]}],
    "abstained": false
  }
]
```

List all cited source IDs. Use an empty `supportsFactIds` list for an unrelated citation. Mark the required facts the answer got right, even when it omitted citations. For a labeled excerpt that also contains background detail, grade the claims needed to answer the question. Use `abstained` when the answer explicitly says it lacks the information to answer. The scorer requires the exact response IDs from the run and does not make provider requests:

```sh
node scripts/evaluate-retrieval.cjs --report=out/retrieval-answers.json \
  --grades=out/retrieval-grades.json --output=out/retrieval-scored.json
```

- **Source and fact recall** count gold source IDs and supporting excerpts that survive fitting.
- **Answer accuracy** requires every labeled fact, no unsupported claim, and no abstention on answerable questions.
- **Grounded answer accuracy** also requires a relevant fitted citation supporting each correct fact, with zero irrelevant citations.
- **Abstention accuracy** measures clean abstention on questions with no supported answer in the selected scope.
- **Irrelevant citation rate** uses cited sources as its denominator. A citation must support a correct fact with supplied evidence. The separate retrieval metric, non-gold source rate, measures extra notes selected by the retriever.

The output records per-question scores, improvements and regressions, corpus and implementation hashes, model settings, latency, and usage as available. Use paired held-out results to decide whether candidate changes improve outcomes. First inspect common-term false matches and paraphrase misses on the development split. Field weighting is a candidate if common terms dominate; semantic retrieval is a candidate if vocabulary mismatch is persistent. Repeat on a fresh held-out set before changing defaults or making a résumé claim.
