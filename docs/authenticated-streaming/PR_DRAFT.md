# Local PR outline

- Problem: The current module slices input but assembles complete ciphertext and plaintext in memory.
- Scope: Isolated AES-256-GCM codec, authenticated header and ranges, basic demo, tests and experiment tooling.
- Design: Fresh key per archive, header nonce 0, per-frame counters and AAD, commit after full verification, exact versioned reads.
- Local verification: 44/44 Node tests passed, 100% emitted lines and 93.43% branches. Node 5 GiB digest round trip passed. The guarded accumulation comparison ran five repeats per variant and configuration. Live HTTP passed. See the [browser measurements](browser-findings.md) and [legacy baseline](baseline-findings.md).
- Reproduction: Use the benchmark README. Keep workflow integration and browser measurements under review until verified against upstream dev.
- Deferred: Production integration, key distribution, IPFS and blockchain changes.
- Disclosure: Substantial Codex assistance. Independently review the format, tests and evidence before submission.
