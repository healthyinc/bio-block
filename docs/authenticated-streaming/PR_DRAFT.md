# Local PR outline

- Problem: The current module slices input but assembles complete ciphertext and plaintext in memory.
- Scope: Isolated AES-256-GCM codec, authenticated header and ranges, basic demo, tests and experiment tooling.
- Design: Fresh key per archive, header nonce 0, per-frame counters and AAD, commit after full verification, exact versioned reads.
- Local verification: 53/53 core tests passed. V8 reported 100% line coverage and 96.08% branch coverage across the three emitted streaming modules. A separate live HTTP loopback test passed in the recorded run. Node 5 GiB digest round trip passed. The guarded accumulation comparison ran five repeats per variant and configuration. See the [browser measurements](browser-findings.md) and [legacy baseline](baseline-findings.md).
- Reproduction: Use the [benchmark README](../../benchmarks/authenticated-streaming/README.md). Automated browser results are recorded; independent applicant reproduction and hosted execution of the streaming workflow remain separate checks.
- Deferred: Production integration, key distribution, IPFS and blockchain changes.
- Disclosure: Substantial Codex assistance. Independently review the format, tests and evidence before submission.
