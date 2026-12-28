# Security test matrix

| Area            | Executed evidence                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crypto          | AES-256-GCM known answer and an independently framed archive generated with Node's OpenSSL cipher                                                        |
| Structure       | Empty through multi-frame round trips, authenticated invalid version and algorithm, reserved bytes, oversized dimensions, truncated and appended records |
| Context binding | Wrong key and identity, changed header and tags, reordering, duplication, missing and cross-archive substituted frames                                   |
| Bounds          | Exact read accounting for 64 seeded windows, unsafe offset rejection, tracked frame growth and stalled sink test                                         |
| Failures        | Short reads, source and destination errors, commit and cleanup failures, cancellation during a waiting write                                             |
| HTTP            | Mocked exact and invalid range responses, plus one live HTTP loopback test                                                   |
| Remaining       | Independent applicant reproduction, independent format audit, open-ended streams and broader property tests                                               |

53/53 core tests passed. V8 reported 100% line coverage and 96.08% branch coverage across the three emitted streaming modules. A separate live HTTP loopback test passed in the recorded run.

The live loopback test passed on the checkout. Chromium also passed its native Blob byte-stream encryption and tampered-frame rejection checks, including sink abort.

Follow-up tests cover fragmented BYOB reads at six payload sizes, physical stream truncation and trailing data, rejection of non-byte streams, and cancellation while awaiting a source read. The updated suite also checks bounded setup at the maximum size and errors during upstream cleanup.
