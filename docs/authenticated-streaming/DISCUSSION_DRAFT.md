# Discussion #283 notes for applicant review

- Existing path to cite: Blob slices feed CryptoJS, but serialized encrypted chunks and reconstructed plaintext accumulate before return.
- Evidence to discuss: The recorded suite passed 53 core tests and one separate live HTTP test. The isolated file-backed Node codec completed a verified 5 GiB round trip with 1 MiB chunks. See the [browser measurements](browser-findings.md) and [B0 baseline](baseline-findings.md).
- Controlled Node comparison: With 100 MiB input, median first encrypted disk write was 454.5 ms when accumulating output and 2.8 ms when streaming it. Both B1 and B2 use the same authenticated codec and disk adapter.
- Range trade-off: One 4 KiB request read 1,048,644 archive bytes. A similarly sized cross-boundary request read 2,097,236 bytes. Each read authenticated only the requested frames and header.
- Questions for maintainers: What browser process boundary should the RAM target use? Do expected IPFS gateways provide exact, version-pinned byte ranges? Which range sizes represent real DICOM and WSI access?
- Applicant check: Reproduce the Chromium OPFS smoke case and review the saved process-memory samples before referring to these results.
