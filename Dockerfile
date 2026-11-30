# webterm as a container image: the executable, the browser it drives and the
# shared libraries the browser needs.
#
#   docker run -it --rm ghcr.io/prashanshan6/webterm https://example.com
#
# linux/amd64 only: Chrome for Testing publishes no Linux ARM build.

FROM oven/bun:1.4.5 AS build
WORKDIR /src
# The program has no dependencies to install: only its own sources are compiled.
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
# Compiles the executable and downloads the current stable chrome-headless-shell.
RUN bun scripts/bundle.ts linux-x64 \
 && mkdir /out \
 && tar xzf dist/webterm-linux-x64.tar.gz -C /out

FROM ubuntu:24.04
# What chrome-headless-shell links against, as listed in the README.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
      libgbm1 libnspr4 libnss3 libx11-6 libxcb1 libxcomposite1 libxdamage1 \
      libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /out/webterm /opt/webterm
RUN ln -s /opt/webterm/webterm /usr/local/bin/webterm \
 && mkdir /data /work \
 && chown 1000:1000 /data /work

# An unprivileged user (the base image's "ubuntu", uid 1000).
USER 1000:1000
# Chromium's sandbox cannot start inside an ordinary container, so it runs
# without it here; the container is the boundary instead. See "Security" in
# the README.
ENV WEBTERM_NO_SANDBOX=1 \
    WEBTERM_HOME=/data \
    HOME=/data
# /data holds the browser profile (sign-ins); mount a volume to keep it.
# /work is where downloads go and where upload paths are looked up.
VOLUME /data
WORKDIR /work

LABEL org.opencontainers.image.title="webterm" \
      org.opencontainers.image.description="Use web pages from a terminal" \
      org.opencontainers.image.source="https://github.com/prashanshan6/webterm" \
      org.opencontainers.image.licenses="MIT"

ENTRYPOINT ["webterm"]
CMD ["--help"]
