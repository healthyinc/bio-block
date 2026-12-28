# Controlled Chromium and random-access measurements

Grouped values are medians of successful trials. Throughput includes OPFS commit. Memory covers encryption and decryption. Above-idle values subtract the highest idle sample from each run's operation peak. PSS apportions shared pages.

<!-- prettier-ignore -->
| Variant | Input MiB | Chunk KiB | Runs | Encrypt MiB/s | Decrypt MiB/s | Tree RSS MiB | Tree PSS MiB | Tree PSS above idle MiB | Renderer PSS MiB | Page heap MiB | Internal frame bytes | Ciphertext overhead bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| legacy | 10 | 1024 | 1 | 13.97 | 19.82 | 622.46 | 362.49 | 173.41 | 239.62 | 84.44 | — | 3,495,932 |
| legacy | 50 | 1024 | 1 | 13.78 | 21.07 | 1,099.69 | 841.22 | 610.71 | 718.17 | 517.79 | — | 17,479,332 |
| legacy | 100 | 2048 | 1 | 14.34 | 22.54 | 1,054.39 | 797.07 | 573.37 | 675.18 | 495.27 | — | 34,955,733 |
| legacy | 250 | 2048 | 1 | 13.15 | 23.72 | 2,991.13 | 2,734.53 | 2,488.15 | 2,606.95 | 1,019.44 | — | 87,389,209 |
| streaming | 10 | 1024 | 3 | 43.92 | 45.39 | 489.29 | 232.79 | 42.83 | 108.04 | 1.60 | 2,097,168 | 212 |
| streaming | 50 | 1024 | 1 | 44.66 | 44.84 | 506.12 | 248.83 | 19.23 | 122.13 | 1.56 | 2,097,168 | 852 |
| streaming | 100 | 1024 | 3 | 44.42 | 43.49 | 512.08 | 252.16 | 30.70 | 127.76 | 1.20 | 2,097,168 | 1,652 |
| streaming | 250 | 1024 | 1 | 42.44 | 40.33 | 515.41 | 258.26 | 14.44 | 130.97 | 1.16 | 2,097,168 | 4,052 |
| streaming | 500 | 256 | 3 | 39.22 | 40.69 | 521.09 | 260.80 | 37.16 | 127.26 | 1.37 | 524,304 | 32,052 |
| streaming | 500 | 1024 | 3 | 42.99 | 43.82 | 523.59 | 265.38 | 38.77 | 132.03 | 1.14 | 2,097,168 | 8,052 |
| streaming | 500 | 4096 | 3 | 49.04 | 49.92 | 528.98 | 270.99 | 45.08 | 138.13 | 1.08 | 8,388,624 | 2,052 |
| streaming | 500 | 8192 | 3 | 49.33 | 50.92 | 545.68 | 283.53 | 57.03 | 150.46 | 1.07 | 16,777,232 | 1,060 |
| streaming | 1024 | 1024 | 3 | 46.67 | 45.19 | 524.25 | 267.67 | 57.30 | 131.90 | 1.15 | 2,097,168 | 16,436 |
| streaming | 2048 | 1024 | 3 | 43.94 | 44.46 | 524.36 | 265.58 | 54.16 | 131.90 | 1.16 | 2,097,168 | 32,820 |
| streaming | 5120 | 1024 | 3 | 41.46 | 44.51 | 524.01 | 268.67 | 41.76 | 130.77 | 1.17 | 2,097,168 | 81,972 |

## Failed trials

- legacy, 500 MiB, 1024 KiB, trial 1 — Error: page.evaluate: RangeError: Invalid string length

## Chromium OPFS queries on the 500 MiB archive

<!-- prettier-ignore -->
| Chunk KiB | 4 KiB query | Count | p50 ms | p95 ms | Source reads | Payload bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 256 | aligned | 30 | 5.65 | 6.80 | 2 | 262,212 |
| 256 | cross-frame | 30 | 10.00 | 12.50 | 3 | 524,372 |
| 1024 | aligned | 30 | 20.40 | 22.20 | 2 | 1,048,644 |
| 1024 | cross-frame | 30 | 38.75 | 44.90 | 3 | 2,097,236 |
| 4096 | aligned | 30 | 63.35 | 75.40 | 2 | 4,194,372 |
| 4096 | cross-frame | 30 | 132.35 | 157.80 | 3 | 8,388,692 |
| 8192 | aligned | 30 | 119.70 | 144.80 | 2 | 8,388,676 |
| 8192 | cross-frame | 30 | 243.95 | 287.70 | 3 | 16,777,300 |

## Seeded 4 KiB random query subset

<!-- prettier-ignore -->
| Chunk KiB | Adapter | Queries | p50 ms | p95 ms | Median payload amplification |
| ---: | --- | ---: | ---: | ---: | ---: |
| 256 | http | 16 | 1.63 | 4.59 | 64.02× |
| 256 | local | 16 | 0.55 | 2.13 | 64.02× |
| 1024 | http | 16 | 5.23 | 16.35 | 256.02× |
| 1024 | local | 16 | 2.61 | 4.18 | 256.02× |
| 4096 | http | 16 | 21.83 | 31.38 | 1,024.02× |
| 4096 | local | 16 | 9.79 | 13.94 | 1,024.02× |
| 8192 | http | 16 | 31.76 | 42.22 | 2,048.02× |
| 8192 | local | 16 | 17.78 | 31.09 | 2,048.02× |

See [the full range summary](research-ranges.csv) for all sizes and distributions. The nearest-rank p95 with 16 observations is the largest observation.
