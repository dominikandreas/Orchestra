# Orchestra sandbox image

`oven/bun:1.4.5-debian` plus Git, Chromium, fonts and Xvfb so jobs can run repository and browser tests
inside the isolated sandbox. `CHROME_BIN` and `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`
point at the system Chromium (no browser download needed).

Build:

    docker build -t orchestra-sandbox:bun-chrome docker/sandbox

Use it as the default sandbox image (images are never pulled automatically by the
availability probe, so build it first):

    ORCHESTRA_SANDBOX_IMAGE=orchestra-sandbox:bun-chrome

`RELAY_SANDBOX_IMAGE` is accepted as a legacy alias. Without either variable the
default stays `oven/bun:1.4.5-debian`. Repositories that require Node/npm can set
per-repository container image to `node:24-bookworm` in Repository Settings.
Chromium inside a `--cap-drop=ALL` container generally needs `--no-sandbox`
(the container is the sandbox).
