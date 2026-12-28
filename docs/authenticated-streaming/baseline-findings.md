# Legacy CryptoJS baseline

B0 runs the unchanged Next.js streaming implementation from commit
`d10a950a30fecd7830bb32adb3ed9a05ef7acc31`. The harness reads the source from
Git, transpiles it locally, supplies a synthetic passphrase and uses the locked
CryptoJS 4.2.0 package. The input is a deterministic disk-backed Blob. Both
round trips passed SHA-256 verification in Node 24.13.0.

| Input   |  Encrypt | Decrypt | Ciphertext bytes |   Idle RSS | Peak sampled RSS |
| ------- | -------: | ------: | ---------------: | ---------: | ---------------: |
| 10 MiB  |  1.253 s | 0.508 s |       13,981,692 | 121.16 MiB |       366.59 MiB |
| 100 MiB | 12.178 s | 4.897 s |      139,813,333 | 123.35 MiB |       993.89 MiB |

B0 collects its entire result before returning the first caller-visible bytes.
Ciphertext was approximately 33.34% larger than plaintext. One run per size
provides a baseline observation. The benchmark caps the legacy path at 100 MiB
because it retains whole-file results. The 100 MiB run overlapped a Chromium
benchmark. Use the controlled B1/B2 Node trials to compare accumulation and
streaming with the same cipher, framing and disk sink.

The raw observations are in
[native-local.jsonl](../../benchmarks/authenticated-streaming/native-local.jsonl).
The [benchmark README](../../benchmarks/authenticated-streaming/README.md) has
the reproduction commands.
