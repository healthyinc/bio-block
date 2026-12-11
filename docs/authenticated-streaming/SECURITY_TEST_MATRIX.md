# Security test matrix

| Area            | Executed evidence                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crypto          | AES-256-GCM known answer and an independently framed archive generated with Node's OpenSSL cipher                                                        |
| Structure       | Empty through multi-frame round trips, authenticated invalid version and algorithm, reserved bytes, oversized dimensions, truncated and appended records |
| Context binding | Wrong key and identity, changed header and tags, reordering, duplication, missing and cross-archive substituted frames                                   |
| Bounds          | Exact read accounting for 64 seeded windows, unsafe offset rejection, tracked frame growth and stalled sink test                                         |
| Failures        | Short reads, source and destination errors, commit and cleanup failures, cancellation during a waiting write                                             |
| HTTP            | Mocked responses for exact 206 reads, unexpected 200, incorrect ETag/range, truncated and surplus body                                                   |
| Remaining       | Real HTTP and browser execution, open-ended streams, independent format audit, larger property-test corpus                                               |

Node 24.13.0 passed all 44 core tests. V8 coverage of the emitted codec and adapters was 100% lines and 93.43% branches.

The live loopback test passed on the checkout. Chromium also passed its native Blob byte-stream encryption and tampered-frame rejection checks, including sink abort.

Follow-up tests cover fragmented BYOB reads at six payload sizes, physical stream truncation and trailing data, rejection of non-byte streams, and cancellation while awaiting a source read. The updated suite also checks bounded setup at the maximum size and errors during upstream cleanup. It passed 44 tests. Aggregate coverage was 100% lines and 93.43% branches across the three emitted modules.
