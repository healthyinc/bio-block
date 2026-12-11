# Authenticated streaming implementation status

The prototype bundle was recovered locally and integrated on
`research/authenticated-streaming-prototype` at fetched upstream revision
`d10a950a30fecd7830bb32adb3ed9a05ef7acc31`. Its implementation status, integration
plan, and security test matrix supplied the work plan for this checkout.
The upstream `dev` ref matched that commit at the time of the baseline check.

- AES-256-GCM archive encryption, decryption and selective reads are available
  in the Next.js utility tree. Adapters cover sequential BYOB input, exact
  HTTP range retrieval, Blob reads and backpressured WritableStream output.
- Strict TypeScript compilation passed. The refreshed suite passed 53 core tests
  and one separate live HTTP loopback test. V8 reported 100% line and 96.08%
  branch coverage across the emitted codec and adapters. The Next.js project
  TypeScript check passed in the earlier checkout review.
- The legacy CryptoJS baseline verified 10 and 100 MiB fixtures. The transferred
  disk-backed Node matrix verified 1, 2 and 5 GiB with four chunk sizes. The
  controlled Node experiments compare staged output with incremental writes.
- Chromium verified OPFS round trips through 5 GiB and selective reads.
  Chromium and Firefox verified rollback of a staged OPFS destination after
  tampering. The measured Chromium memory increase met 150 MB decimal at the
  process-tree scope. Absolute browser memory exceeded that threshold.
- The GitHub Actions workflow pins dependencies via the lockfile and runs
  Node, HTTP, native baseline, and Chromium smoke cases. It supports a larger
  browser run by manual dispatch and runs on pushes to the research branch.
  The workflow passed actionlint in the earlier checkout review.

WebKit 26 passed in-memory codec and authenticated range checks in the pinned
Playwright container. Its OPFS writable API is unavailable in that build.
Independent review of the custom framing, GitHub Actions execution, and
production key delivery and storage integration remain open. Production upload
and retrieval continue to use the existing marketplace format.

[Reproduction](benchmarks/authenticated-streaming/README.md) ·
[Chromium results](docs/authenticated-streaming/browser-findings.md) ·
[Legacy baseline](docs/authenticated-streaming/baseline-findings.md) ·
[Repository audit](docs/authenticated-streaming/repository-audit.md)

The follow-up research review records the expanded suite, controlled Chromium
comparison and seeded local and HTTP range workload.
[Research review](docs/authenticated-streaming/RESEARCH_REVIEW.md)
