# Authenticated streaming research review

The research worktree is based on `d10a950a30fecd7830bb32adb3ed9a05ef7acc31`.
The previous milestone was captured as a 52-file archive and a separate
tracked patch in the ignored `benchmarks/authenticated-streaming/temporary/milestone-preserved/`
directory. Their SHA-256 digests are
`6120783280897c6dc76d7833cdda0b74fa5577aca11242419995a2f4143b85a9` and
`173141db1f1fd5dfea9f1880843392c870d7cd7f12e0a53dd3011bc443bb9393`,
respectively. The candidate paths were checked for key and token patterns,
encrypted archive signatures, private key extensions and unexpected generated
archives. The codec, tests, workflows, JSONL records, scripts, documentation and
plots were present. Benchmark dependencies remain CryptoJS, Playwright and
TypeScript, pinned in the existing lockfile.

## Security verification

This is a fresh local code review and regression exercise. The format has no
external cryptographic audit.

- Each encryption draws a fresh random 256-bit key and imports two
  nonextractable Web Crypto handles. The format derives no key from a password
  or archive identity. A failed commit returns no key, and a retry starts with
  independently generated key material and identity. A regression test captures
  a failed attempt and verifies that the retry's key cannot open it.
- Nonces use a 96-bit field with a unique counter per key. Counter zero seals
  the header and counters 1 through 131,072 cover data frames. Header and
  frame AAD bind plaintext size, chunk size, archive ID, index and frame length.
  A trusted expected ID is required for application-level identity checks. The
  format provides no freshness guarantee and does not prevent replay of the
  same valid archive. [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final)
- Full decryption authenticates the header before framing decisions and verifies
  each frame before writing it. Sized sources promise exact size. The sequential
  adapter probes for physical EOF before commit. Selective reads authenticate
  only the intersecting frames, so callers cannot infer completeness of untouched
  regions. A sparse OpenSSL fixture exercises the final frame and offsets beyond
  32 bits at the 8 GiB format limit without allocating an 8 GiB buffer.
- The decoder previously retained the header in memory owned by a source that
  can reuse its buffers. The encoder likewise passed its live header backing
  store to the sink. Both now isolate authenticated metadata from adapter-owned
  buffers, and tests exercise both failure modes.
- Writable sinks now release their writer lock after commit or abort, including
  underlying failures. A cancellation recorded after the last staged frame and
  before commit aborts the transaction. A commit already started can have
  externally visible effects. Adapters must provide real staging and cooperative
  cancellation. The BYOB setup path preserves both setup and abort errors.
- HTTP requests use a strong `If-Match` validator, disallow redirects, and require
  exact status, range, validator and decoded byte count. Malformed or encoded
  responses are cancelled. Failure during cancellation now preserves the original
  error, and an empty quoted strong ETag is accepted. On cross-origin deployments,
  expose ETag, Content-Range and Content-Encoding, and permit If-Match. Network
  buffering and any decoding performed below Fetch are outside the codec's
  buffer accounting. [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3)

The remaining coverage gaps include unreachable sequential offset mismatch
through public codec paths, alternate cleanup fallback branches, and generic
adapter abort/error combinations. The exercised paths cover authentication,
transaction abort, cancelling a pending BYOB read, writer lock release, malformed
HTTP responses and the setup/cleanup error pair. The refreshed suite passed 53
core tests and one live HTTP test. Coverage was 100% line and 96.08% branch for
the emitted codec and adapters.

## Comparative protocol

Each trial uses a fresh persistent Chromium profile, a deterministic OPFS
fixture written before the idle window, and staged OPFS archive and plaintext
destinations. Encryption and decryption are measured from opening the input
file through destination commit. A separate byte-for-byte comparison verifies
the committed plaintext. Profiles run sequentially. The observer samples
Chromium descendants via Linux process RSS/PSS and queries page heap over CDP.
PSS, RSS, JS heap and the codec's tracked input/output frame pair have different
boundaries. The last quantity excludes native buffers, browser backing stores,
storage and runtime overhead. The sampled peak can miss short-lived spikes.
The Chromium research records were collected from the working tree at the
stated base revision. Locally collected rows can have a null `commit` field
because the initial runner only read the environment's GitHub revision.

Legacy is the exact pinned CryptoJS implementation, transpiled for the browser
with a per-run synthetic passphrase. It uses an accumulated passphrase-based
AES-CBC/Base64 payload and returns a complete array. The harness writes that
array to OPFS after encryption, reads the complete ciphertext before decryption
and writes the returned plaintext array. Its original per-chunk yields and
automatic chunk sizing remain in place. The authenticated implementation reads
and writes one AES-GCM frame at a time. These observations compare two existing
pipelines. The prior B1/B2 Node experiment controls framing and cipher separately.

Legacy is capped at 500 MiB, requires 3 GiB available memory, has a sampled
3 GiB Chromium tree PSS kill guard and a 180-second wall timeout. At 500 MiB the
legacy path failed at Array.join with Chromium's invalid string-length error.
No larger legacy configuration was attempted. A lower chunk size cannot change
the accumulated Base64 string size in the current implementation.

The seeded range workload uses a 32 MiB plus 29 byte disk-backed archive in
Node. For each of four chunk sizes it tests aligned, unaligned, cross-frame
and seeded pseudorandom offsets at 1, 4, 64 and 1,024 KiB. The local and real loopback
HTTP adapters alternate order. Each query verifies returned bytes and asserts
that only the header and intersecting ciphertext frames were read. HTTP body
counts exclude protocol overhead, and loopback latency excludes WAN and TLS
effects. The browser comparison also records twenty 4 KiB local OPFS queries
per streaming trial. The seeded Node workload overlapped part of the browser
matrix, so its latency and the overlapping browser timings may reflect host
contention.

## Findings

At 250 MiB the legacy path peaked at 2,734.53 MiB Chromium tree PSS and
2,488.15 MiB above idle. The streaming run at that size reached 258.26 MiB
absolute and 14.44 MiB above idle. The legacy throughput and memory values
are single observations per size and show runtime variation between sizes.
The 500 MiB failure is included in the raw data and omitted from successful
throughput aggregates.

The 1 MiB streaming sweep completed three independent trials each at 10,
100 and 500 MiB and 1, 2 and 5 GiB. At 5 GiB median throughput was 41.46 MiB/s
for encryption and 44.51 MiB/s for decryption. Median sampled tree PSS was
268.67 MiB absolute and 41.76 MiB above idle. Median peak page heap was
1.17 MiB and the codec tracked 2,097,168 frame-pair bytes. Together with the
smaller runs, this supports bounded-memory scaling for the tested OPFS
pipeline and file sizes. Stimulus size did not proportionally increase
sampled memory. Absolute tree PSS exceeded 150 MB decimal. Above-idle PSS
growth fell below that threshold at the measured scale.

**Recommended default for mixed full-file and selective workloads is
256 KiB.** At 500 MiB it used approximately 0.5 MiB of tracked frame-pair
buffers and added 32,052 archive bytes. Its median sequential throughput
was 39.22 MiB/s for encryption and 40.69 MiB/s for decryption, compared
with 42.99 and 43.82 MiB/s at 1 MiB. Median random 4 KiB payload
amplification fell from 256.02× to 64.02×, and median loopback latency
fell from 5.23 ms to 1.63 ms. The 4 and 8 MiB configurations serve
sequential workloads that can accept increased frame buffers and read
amplification. The benchmark runs expose the chunk size explicitly.

## Boundaries and submission

Chromium and Firefox previously verified disk-backed OPFS and abort rollback.
WebKit 26 verified in-memory encryption, decryption and an authenticated range
read. That build lacks the writable OPFS API. Marketplace delivery still needs
reviewed key wrapping, trusted dataset-to-archive identity and version
mapping, explicit legacy format selection and storage with exact conditional
byte-range support. Hosted CI remains unexecuted until the branch is published.

After approval, run these commands from the repository root:

```sh
git status --short
git add -- .gitignore .github/workflows/authenticated-streaming.yml IMPLEMENTATION_STATUS.md \
  nextjs-frontend/lib/authenticated-streaming benchmarks/authenticated-streaming docs/authenticated-streaming
git diff --cached --check
git diff --cached --stat
git commit -m "Add authenticated browser streaming prototype and comparative research"
git push -u origin research/authenticated-streaming-prototype
```

[Controlled measurement tables](research-tables.md) ·
[Memory plot](plots/browser-research-memory.png) ·
[Throughput plot](plots/browser-research-throughput.png) ·
[Reproduction](../../benchmarks/authenticated-streaming/README.md)
