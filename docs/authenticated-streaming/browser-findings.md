# Chromium OPFS measurements

Headless Chromium 145.0.7632.6 ran the demo on Linux with a fresh disk-backed
regular profile per case. The input was deterministic synthetic data with seed
2027, using 1 MiB chunks and one in-flight frame. The demo verified plaintext
against the generated input during decryption and wrote the encrypted archive
and verified output to OPFS. Each browser run also rejected a tampered final
frame and aborted the destination. The 5 GiB run overlapped local dependency
installation and a frontend type check near the end of decryption.

| Input   |   Encrypt | Decrypt and verify | Peak Chromium tree PSS | Above idle |
| ------- | --------: | -----------------: | ---------------------: | ---------: |
| 10 MiB  |   0.253 s |            0.339 s |             276.27 MiB |  66.48 MiB |
| 100 MiB |   2.400 s |            3.275 s |             301.08 MiB |  96.97 MiB |
| 1 GiB   |  24.868 s |           36.917 s |             301.44 MiB |  98.57 MiB |
| 2 GiB   |  48.626 s |           73.484 s |             306.98 MiB | 103.66 MiB |
| 5 GiB   | 121.256 s |          178.805 s |             305.38 MiB | 100.99 MiB |

The 5 GiB run sampled 544.21 MiB peak absolute Chromium tree RSS and 103.07 MiB
above idle. Peak renderer PSS was 145.48 MiB absolute and 93.73 MiB above idle.
Peak page-target JS heap was 2.87 MiB. The codec tracked 2,097,168 bytes for its
plaintext and ciphertext frame pair. Whole-browser and renderer absolute PSS
exceeded 150 MB decimal (143.05 MiB). The measured increase above idle was
under 150 MB at both scopes. RSS sums shared pages across processes while PSS
apportions those pages. Browser memory is sampled every 250 ms and excludes
filesystem cache outside the measured processes. Renderer attribution is
unavailable for the initial four records.

The 5 GiB archive occupied 5,368,791,092 bytes. A verified 4 KiB query inside one
frame read 1,048,644 bytes in two reads. A verified 4 KiB query spanning a frame
boundary read 2,097,236 bytes in three reads. These counts include the fixed
header and frame tags. The browser read from OPFS. The separate live HTTP test
verified conditional byte-range requests against a loopback server.

The first 1 GiB run encountered the temporary browser context's OPFS quota.
The disposable disk-backed regular profile resolved that limit for the matrix.
The `commit` field in the local records identifies the base checkout. The
prototype was an uncommitted working-tree change during measurement.

## Smaller chunks and browser compatibility

A second 2 GiB run with 256 KiB chunks completed in 50.961 s for encryption
and 80.656 s for decryption and verification. It tracked 524,304 bytes in
the frame pair. The aligned and cross-boundary 4 KiB reads transferred
262,212 and 524,372 bytes. Absolute Chromium tree PSS was 278.94 MiB with
107.33 MiB above idle. The original 1 MiB run measured 306.98 MiB absolute
and 103.66 MiB above idle. Both figures are single runs with different idle
baselines.

Chromium 145 and Firefox 146 passed the 10 MiB smoke check, including an
OPFS rollback test. The test authenticated and staged one valid frame, then
rejected the tampered terminal frame and verified that the preexisting file
contents survived the abort.

WebKit 26 ran inside the pinned Playwright Ubuntu container after the host
launch failed on missing shared libraries. It passed in-memory round-trip and
authenticated cross-chunk reads. The build lacked OPFS `createWritable`, so the
disk-backed demo and rollback check were blocked in WebKit.

[Raw Chromium samples](../../benchmarks/authenticated-streaming/browser-local.jsonl) ·
[Compatibility records](../../benchmarks/authenticated-streaming/browser-compatibility.jsonl) ·
[Reproduction](../../benchmarks/authenticated-streaming/README.md) ·
[Legacy Node baseline](baseline-findings.md)
