# Part 1 baseline

- Baseline commit `60315b3a4adec542b90735c685889ff24b8cf501`, extension version `1.3.2`.
- Local environment Linux x86_64, Node `v24.14.0`, VSCE `4.0.0`.
- `npm test` passed all five baseline test files before Part 1 changes.
- `npm run benchmark:retrieval -- --output=out/retrieval-benchmark.json` ran all eight synthetic cases and the four full timing workloads. The raw report is a local build artifact.

| Metric | Lexical | Hybrid |
| --- | ---: | ---: |
| Supporting facts retrieved | 10/15 | 14/15 |
| Labeled hits per returned record | 10/17 | 14/17 |
| Context across the eight cases | 1,966 bytes | 2,295 bytes |
| Linked 10,000-note vault, warm p95 | 1.62 ms | 2.14 ms |
| Linked 10,000-note vault, first query median | 8.95 ms | 36.50 ms |

Hybrid improved four cases and regressed on the noisy-link case. The synthetic run measures retrieval and payload size. It does not measure answer accuracy or team sync latency. See [benchmark methodology](retrieval-benchmarks.md).

## Packaged and live checks

The default `npm run package` invocation with an output override reported a missing entrypoint even though the compile emitted it. `npm run package -- --no-dependencies --out /tmp/context-sync-part1-baseline.vsix` succeeded and included the compiled entrypoint and webview. The baseline has no runtime dependency declarations.

The VS Code launcher failed its local Snap capability check. No second installation, real shared test folder, or live provider session was available for this run. Installation, provider calls, cross-machine delivery, and the timings below remain pending.

| Check | What to record | Baseline |
| --- | --- | --- |
| Open both installed extensions | VSIX version and hash, OS and VS Code version on each machine, provider and model | Pending |
| Publish from the first machine | UTC timestamps for **Force Save** and the file appearing on the sender | Pending |
| Observe on the second machine | UTC timestamp for the same file becoming visible on the receiver | Pending |
| Query from the second machine | UTC timestamp for first retrieval, each chat surface's answer, and cited source | Pending |

Use a fresh shared folder and an invented engineering decision with a distinctive query. Synchronize the two clocks and record the receiver polling interval. Run the same walkthrough with the reviewed-publishing build during the pilot. Keep provider keys and chat transcripts out of the evidence log.
