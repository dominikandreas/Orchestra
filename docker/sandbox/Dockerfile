FROM node:24-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation xvfb \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_BIN=/usr/bin/chromium \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
