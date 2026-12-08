FROM oven/bun:1.4.5-debian
RUN apt-get update \
 && apt-get install -y --no-install-recommends git chromium fonts-liberation xvfb \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_BIN=/usr/bin/chromium \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
