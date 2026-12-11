# Experimental findings

[Generated observations](observations.md) summarize the 19 successful B2 matrix runs and one disk-space guard failure. Raw samples are in the benchmark directory. The archived 5 GiB payload occupied 5,368,791,092 bytes with 1 MiB chunks. Its encryption and decryption times were 25.102 s and 14.432 s. Peak sampled process RSS was 153.68 MiB versus 75.86 MiB at idle, and sampled heap used across the run's measured phases reached 4.44 MiB. The codec tracked 2,097,168 bytes in the busiest plaintext/ciphertext pair. The first encrypted output was the header at 2.78 ms. First authenticated plaintext output was at 12.19 ms.

For 1 MiB chunks, a 4 KiB window inside one chunk fetched 1,048,644 bytes in two reads. A window spanning a boundary fetched 2,097,236 bytes in three reads. These correspond to approximately 256× and 512× amplification. The figures include the 52-byte header and one 16-byte tag per fetched chunk and exclude transport overhead. This demonstrates selective reads and the trade-off for small requests. Complete retrieval of the 10 MiB comparison archive read 10,485,972 bytes.

Node sampled memory, JavaScript heap and frame instrumentation measure different things. The run cannot resolve Alaska's browser memory objective. See the [legacy baseline](baseline-findings.md) and [Chromium results](browser-findings.md) for checkout measurements.

[Node memory](plots/node-memory.png) · [Node throughput](plots/node-throughput.png) · [Range reads](plots/node-range.png)

## Controlled accumulation comparison

Five fresh process runs per variant at 10 and 100 MiB used the same 1 MiB chunks, generator, AES-GCM framing, digest check and temporary filesystem. At 100 MiB, B1 retained approximately 100 MiB of output per operation before writing to disk. Median peak encryption RSS was 196.7 MiB for B1 and 145.0 MiB for B2. Median first encrypted disk output was 454.5 ms for B1 and 2.8 ms for B2. During decryption, median peak RSS was 205.9 MiB for B1 and 147.9 MiB for B2. Results at 10 MiB were closer in RSS. These observations isolate the output collection policy within this Node harness. They do not measure the legacy CryptoJS code or browser performance.

[Controlled measurements](controlled-observations.md) · [Controlled RSS plot](plots/node-controlled.png)

## Disk-backed multi-gigabyte sweep

All 12 combinations of 1, 2 and 5 GiB with 256 KiB, 1 MiB, 4 MiB and 8 MiB chunks completed. The 2 GiB trials with 4 and 8 MiB chunks also passed repeat runs. Each result includes incremental digest verification. These runs used the workspace Btrfs filesystem. The earlier small matrix mostly used tmpfs.

At 5 GiB, tracked frame buffers ranged from 0.50 MiB at 256 KiB to 16.00 MiB at 8 MiB. Peak sampled Node RSS ranged from 150.4 MiB to 413.9 MiB. For 2 GiB, the 4 MiB runs measured 420.4 and 420.6 MiB peak RSS, and the 8 MiB runs measured 339.2 and 339.1 MiB. Larger external-memory samples accompanied those observations. The measurements do not isolate runtime allocation or collection mechanisms. They establish why the frame bound must be reported separately from process memory.

At 5 GiB, an aligned 4 KiB query fetched 262,212 bytes with 256 KiB chunks and 8,388,676 bytes with 8 MiB chunks. Cross-chunk queries fetched 524,372 and 16,777,300 bytes at those chunk sizes, respectively. These include header and tag bytes. The measurements exhibit a chunk-size and query-granularity trade-off.

[Disk measurements](disk-observations.md) · [Disk memory plot](plots/node-disk-memory.png)
