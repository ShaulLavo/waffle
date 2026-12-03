# The native relay candidate image: a static musl binary on a distroless nonroot base.
#
#   docker build -t waffle-relay:candidate --build-arg SOURCE_COMMIT=$(git rev-parse HEAD) \
#     packages/waffle-relay/server
#
# The builder runs on the build host and cross-links the target architecture with rust-lld, so a
# multi-platform build compiles natively for each architecture. Both bases are pinned by index
# digest. Cargo runs with --locked against the checked-in lockfile and toolchain file.
FROM --platform=$BUILDPLATFORM docker.io/library/rust:1.98.1-slim-trixie@sha256:4cd829461bd5c4d511c32e269da9cb8929223b666519d8004e35fc8d1d771ab7 AS build
ARG TARGETARCH
WORKDIR /src
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY vendor ./vendor
COPY src ./src
ENV CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target,id=waffle-relay-target-$TARGETARCH \
    set -eu; \
    case "$TARGETARCH" in \
      amd64) target=x86_64-unknown-linux-musl ;; \
      arm64) target=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported architecture $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    cargo build --release --locked --target "$target"; \
    install -D -m 0755 "target/$target/release/waffle-relay" /out/waffle-relay

FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.source="https://github.com/ShaulLavo/waffle" \
      org.opencontainers.image.revision="$SOURCE_COMMIT" \
      org.opencontainers.image.title="waffle-relay" \
      org.opencontainers.image.licenses="MIT"
COPY --from=build /out/waffle-relay /usr/local/bin/waffle-relay
USER 65532:65532
EXPOSE 8787/tcp
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/waffle-relay"]
CMD ["serve", "--config", "/etc/waffle-relay/relay.json"]
