# Authenticated streaming prototype

This isolated TypeScript codec runs against Web Crypto and uses a sized, exact-read source and an awaited sink. The demo uses OPFS on localhost and keeps its decrypt-only key in the current tab. Use the delete button to clean up the demo directory before closing the tab. Archive files left after a tab closes cannot be opened with the lost in-memory key.

## Local setup with Node 24

```sh
cd benchmarks/authenticated-streaming
npm ci
npm run check
npm run build
npm test
npm run coverage
npm run test:http
node native-baseline.mjs ../.. 10
node native-baseline.mjs ../.. 100
```

Run the baseline commands from the benchmark directory. They load the legacy implementation from the supplied checkout's HEAD and write `native-results.jsonl`. For the comparison here, use checkout revision `d10a950a30fecd7830bb32adb3ed9a05ef7acc31`.

For browser verification, install Chromium with `npx playwright install chromium`, then serve this directory with `python3 -m http.server 8000 --bind 127.0.0.1`. Open `http://127.0.0.1:8000/demo.html` or run the matrix in a second terminal from the same directory:

```sh
mkdir -p temporary
export TMPDIR="$PWD/temporary"
for size in 10 100 1024 2048 5120; do
  BIO_SIZE_MIB="$size" BIO_CHUNK_KIB=1024 npm run browser || break
done
python3 browser-memory.py browser-results.jsonl
```

Use a disk-backed profile filesystem with at least 11 GiB of free space for the 5 GiB run. The harness creates and removes a disposable regular Chromium profile for each case and checks the browser's estimated OPFS quota. It appends results to `browser-results.jsonl`.

To check browser compatibility, install the target with `npx playwright install firefox` or `npx playwright install webkit`, then run `BIO_BROWSER=firefox npm run browser` or `BIO_BROWSER=webkit npm run browser` against the same local server. The harness verifies that a tampered archive leaves an existing OPFS destination intact after abort. If the browser lacks OPFS writable support, the harness runs an in-memory codec and range smoke test and exits with an OPFS failure. Process and JavaScript heap profiling use Chromium.

## Build and test with Electron when Node is unavailable

Run from the workspace root.

```sh
export ELECTRON_RUN_AS_NODE=1
export BIO_TYPESCRIPT=/usr/share/code/resources/app/extensions/node_modules/typescript
/usr/lib/electron43/electron benchmarks/authenticated-streaming/build.cjs
/usr/lib/electron43/electron --test --test-isolation=none --experimental-test-coverage --test-coverage-include='**/build/nextjs-frontend/lib/authenticated-streaming/*.js' benchmarks/authenticated-streaming/core.test.mjs
/usr/lib/electron43/electron benchmarks/authenticated-streaming/file-benchmark.mjs 10 1024 /tmp/bio-smoke.jsonl
python3 benchmarks/authenticated-streaming/analyze.py benchmarks/authenticated-streaming/results.jsonl
```

Use the same benchmark command with size 5120 and `TMPDIR` pointing to a directory on disk for a 5 GiB run. The Node runner uses temporary files and removes them in its cleanup path. It also runs three authenticated range scenarios when the input is large enough. The plotting command is `python3 plots.py results.jsonl ../../docs/authenticated-streaming/plots` from this directory, with Matplotlib installed. The core tests cover unit, integration, tamper, failure injection and seeded boundaries in one file. Node's `--test-name-pattern` selects individual scenarios.

For the controlled accumulation variant, run
`BIO_VARIANT=B1 node file-benchmark.mjs 100 1024 controlled-results.jsonl`.
Repeat with `BIO_VARIANT=B2` for the streaming control. B1 is capped at 100 MiB and is intended for benchmarking. Summarize with `python3 compare.py controlled-results.jsonl`. Pass the controlled JSONL as the third argument to `plots.py` to generate the comparison plot. The optional live transport test runs via `npm run test:http` and requires permission to start a loopback listener.

The sequential adapter in `byte-stream.ts` accepts a readable byte stream and an exact declared size. Its BYOB reader requests at most the current frame, verifies end-of-stream before publishing and releases the reader on success or failure. Use a sized Blob or random-access source for selective reads. Producers remain responsible for bounding their own queued data.

To resume a matrix, run `python3 matrix.py smoke /tmp/bio-smoke-matrix.jsonl` from this directory. The `control` profile targets five repetitions per B1/B2 and size. The `disk` profile runs 1, 2 and 5 GiB across 256 KiB, 1 MiB, 4 MiB and 8 MiB chunks. Set `TMPDIR` to an existing disk-backed directory with at least 11 GiB available and keep its results separate from tmpfs measurements. The runner counts successful records for each selected configuration, appends missing results and stops at the first failure.

On GitHub Actions, the workflow can be dispatched with a Chromium synthetic size of 10, 100, 1024, 2048, or 5120 MiB. Pull requests matching the workflow's path filters and pushes to the research branch use the 10 MiB smoke case. The job uploads JSONL observations when available. Run `python3 browser-memory.py browser-results.jsonl` to summarize process tree, renderer and heap samples. The analyzer reports unavailable or incomplete samples explicitly.

## Reproduce the comparative research

From this benchmark directory on Linux with Node 24 and Python 3, install
dependencies with `npm ci` and run:

```sh
npx playwright install chromium
npm run check
npm run build
npm run coverage
npm run test:http
node prepare-comparison.mjs
mkdir -p temporary
python3 browser-matrix.py comparison-smoke.jsonl --smoke
python3 browser-matrix.py browser-research-reproduced.jsonl
TMPDIR="$PWD/temporary" node range-workload.mjs range-research-reproduced.jsonl
python3 -m venv temporary/research-venv
temporary/research-venv/bin/pip install matplotlib==3.11.2
MPLCONFIGDIR="$PWD/temporary/mpl" temporary/research-venv/bin/python research-report.py \
  browser-research-reproduced.jsonl range-research-reproduced.jsonl temporary/report
```

The browser matrix opens a local server and resumes from the same JSONL file
without repeating a recorded variant, size, chunk and trial. A fresh file
re-runs failures. The default is three streaming trials per configured size
and chunk intersection. Use `--repeats 5` for five trials. Allow at least
16 GiB of free disk space on the filesystem that holds `temporary/`.
The comparative baseline needs the pinned upstream commit in local Git
history. The browser report and range CSV can be regenerated from the checked-in
raw research JSONL files by substituting their paths in the report command.
