# Repository audit

The official challenge asks for a prototype or PR implementing authenticated AES-256-GCM chunked browser streaming or replay-safe EIP-712 verification, with automated tests. The same project listing separately proposes random-access chunk decryption and under 150 MB browser RAM for multi-gigabyte DICOM and WSI archives. It lists TypeScript, React/Next.js, Web Crypto, FastAPI and Solidity among the broader project skills. The listing does not define a browser memory measurement boundary. [Alaska project listing](https://github.com/uaanchorage/GSoC#11-bio-block)

The upstream module reads Blob slices individually. It turns each slice into a CryptoJS WordArray, encrypts with the instance secret and serializes each result to text. It retains those strings, joins them with a delimiter and encodes the metadata plus full ciphertext into a single Uint8Array. Decryption decodes and splits the full input, accumulates plaintext chunks and allocates the final contiguous result. The visible path has no authenticated header or positional tags, random-access API, destination backpressure or AbortSignal. Progress callbacks and timed yields are present. [Upstream module](https://github.com/healthyinc/bio-block/blob/dev/nextjs-frontend/lib/streamingEncryption.ts)

The official listing describes the shared-key access-control concern and keyed pseudonymization as distinct integration areas. Replacing framing alone cannot fix either. [Shared key issue](https://github.com/healthyinc/bio-block/issues/225) [Pseudonymization issue](https://github.com/healthyinc/bio-block/issues/262) [Storage discussion](https://github.com/healthyinc/bio-block/discussions/283)

The local audit is pinned to `d10a950a30fecd7830bb32adb3ed9a05ef7acc31`, the checkout's fetched `upstream/dev`. The Next.js upload component sizes the primary file and any preview, chooses a legacy encryptor, and passes the complete result to the JavaScript backend's multipart IPFS route. The controller stages uploads in temporary files with a 2 GiB request file limit and streams the staged file to Pinata. Search fetches complete encrypted bytes and selects its legacy decoder using text separators. Dashboard preview calls the one-shot decoder directly. The separate React prototype has its own crypto utility. The FastAPI backend owns anonymization and preview generation paths.

The research codec resides alongside the Next.js utilities and the benchmark demo imports its compiled browser modules. The marketplace retains its existing format and key lifecycle. Adopting BBA1 there requires storage capable of incremental writes, stable versioned range retrieval, explicit format selection for existing archives, and a per-dataset key delivery design shared by seller and buyer.

Issue #225 identifies both the Next.js and React prototype encryption utilities and is assigned. Its page displayed no linked branch or PR. The open PR list included #264 for the spreadsheet pseudonymization issue, #251 for local API/IPFS testing, and #280 around multipart upload errors. The prototype avoids those paths. [Issue #225](https://github.com/healthyinc/bio-block/issues/225) [Open pull requests](https://github.com/healthyinc/bio-block/pulls)

```mermaid
flowchart LR
  F[File slices] --> C[CryptoJS per slice]
  C --> A[Accumulated serialized chunks]
  A --> E[Joined metadata and ciphertext]
  E --> D[Decode and split]
  D --> P[Accumulated plaintext chunks]
  P --> R[Contiguous plaintext result]
```
