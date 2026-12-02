# Part 6 sync and pilot validation

## Packaged extension smoke check

Build the VSIX and test the installed artifact in an isolated desktop VS Code profile. The harness uses a separate extension-development host and installs the VSIX through the command line. It exercises user settings, extension activation and chat-participant contribution, command registration, a vault scan through disconnect and reconnect, and creation of the chat webview tab. It needs a desktop session or virtual display and uses no live model account. See the [VS Code extension testing guide](https://code.visualstudio.com/api/working-with-extensions/testing-extension).

```sh
npm run package -- --out /tmp/context-sync-part6.vsix
npm run smoke:vsix -- /tmp/context-sync-part6.vsix
```

Set `CONTEXTSYNC_CODE` to the CLI path if `code` is unavailable on PATH. Set `CONTEXTSYNC_CODE_EXECUTABLE` separately if launching the desktop requires a different executable.

## Two-machine walkthrough

**Status:** Pending access to two VS Code installations, a shared test folder, and a live model account.

1. Install the same VSIX on both machines. Use separate local paths to the same synced vault. Record the VSIX version and hash, OS, VS Code version, vault sync client, model provider, and model. Synchronize both clocks.
2. Draft and approve a synthetic decision on the sender. Capture UTC timestamps for approval and the local **Saved locally** notification. On the receiver, record the first time the file appears and the first time either chat surface retrieves and cites it. Use a fixed polling interval and record it. Track the local and receiver events separately.
3. Publish a replacement with `supersedes`. Verify that the receiver cites the replacement in both surfaces and that the old note appears in Decision History.
4. Disconnect the receiver while the sender publishes and removes a test note. Reconnect the receiver, run **Sync Now** if needed, and verify the index reflects the new files and the deletion. Record whether manual refresh was needed.
5. Temporarily remove write access to the sender's test vault while keeping it readable. Approve the reviewed draft, verify the queue preserves the destination and approved text, restart, restore write access, and retry the job. Verify one file appears and record the recovery time. If publication cannot reach the original vault, record the failure and leave the queued job available.
6. Configure two repo vaults and shared policy. Link from the shared policy to the other squad's private note. Verify that a question from the active repo includes its own source and the policy, and that source IDs and facts from the other repo stay out of the fitted request and citations. Prefer the mocked request capture when inspecting exact model input.

## Two-squad pilot

Proposed duration is two weeks. Use one repo vault per squad and one shared policy collection. Each squad needs a maintainer who can review notes and resolve conflicts. Use real decisions approved for sharing with the selected provider and team.

- Run the walkthrough before onboarding the squads. Each squad then publishes and retrieves at least one reviewed decision during normal work.
- Exercise at least one superseded decision, interrupted publish and retry, restart, and out-of-scope link. Record the scenario outcome alongside normal use.
- Count a squad only after it both publishes and retrieves. Count successful cross-user retrieval when a different participant finds the intended current source and confirms it answered the question.
- Record publication-to-retrieval elapsed time for each measured case. Report the sample size with the median and mention manual refresh where it was required.
- Block release on cross-scope disclosure or a lost approved publication. Re-run the failing case after a fix.

### Evidence log

Record stable IDs and timestamps. Omit raw chat, keys, and note text.

| Scenario | Build | Squad / repo ID | Note / job ID | Approved UTC | Saved locally UTC | Visible on receiver UTC | First retrieved UTC | Manual refresh | Result / recovery issue |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Two-machine smoke | Pending | | | | | | | | |
| Squad A publish and retrieve | Pending | | | | | | | | |
| Squad B publish and retrieve | Pending | | | | | | | | |
| Replacement | Pending | | | | | | | | |
| Offline / restart / retry | Pending | | | | | | | | |
| Out-of-scope link | Pending | | | | | | | | |

Close the pilot by reporting active squads and repos, approved notes published, confirmed cross-user retrievals, publish-to-retrieval timings, recovery failures, and whether each release blocker was exercised.
