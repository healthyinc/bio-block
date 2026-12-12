# Integration plan

The automated Chromium checks are recorded alongside the pinned development baseline. Independently reproduce a browser smoke run and confirm the integration base before changing the marketplace. Trace buyer and seller paths before changing stored formats. Review the custom framing independently, then decide between this format and a reviewed streaming construction. Version the storage and client integration, keep legacy decoding behind explicit format selection, and design per-dataset key wrapping and trusted archive identity lookup before adopting it. The prototype deliberately keeps its key session-local.

| Concern     | Single encrypted archive                                   | Segments and authenticated manifest                                 |
| ----------- | ---------------------------------------------------------- | ------------------------------------------------------------------- |
| Lookup      | Authenticate one fixed header and calculate offsets        | Authenticate the manifest then resolve requested segment IDs        |
| Retrieval   | Depends on exact version-pinned byte ranges                | Direct whole-segment fetches, including by CID                      |
| Metadata    | Fixed header and one tag per chunk                         | Authenticated lengths, order and IDs add manifest bytes             |
| Retry       | A failed range can be requested again                      | Retry individual segment objects                                    |
| Publication | One object with a stable version                           | Upload segments then publish the manifest after successful storage  |
| Memory      | One bounded frame and sink write                           | Bounded frame plus manifest parsing, which requires explicit limits |
| IPFS        | Validate actual gateway range behavior and object identity | Check pinning, availability and overhead of many objects            |

An IPFS CID commits to the addressed content. Gateway response handling and access control remain application concerns. Compare the two layouts with measured requests, total transferred bytes and failure recovery before selecting a production representation. No IPFS, blockchain or authorization experiment ran in this workspace.
