# Orchestra sandbox image

`node:24-bookworm` plus Chromium, fonts and Xvfb so jobs can run browser tests
inside the isolated sandbox. `CHROME_BIN` and `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`
point at the system Chromium (no browser download needed).

Build:

    docker build -t orchestra-sandbox:node24-chrome docker/sandbox

Use it as the default sandbox image (images are never pulled automatically by the
availability probe, so build it first):

    ORCHESTRA_SANDBOX_IMAGE=orchestra-sandbox:node24-chrome

`RELAY_SANDBOX_IMAGE` is accepted as a legacy alias. Without either variable the
default stays `node:24-bookworm`. Chromium inside a `--cap-drop=ALL` container
generally needs `--no-sandbox` (the container is the sandbox).
