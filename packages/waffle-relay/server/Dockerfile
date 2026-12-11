# Build the binary and generate its dependency licenses with scripts/stage-server.ts.
# Pass the resulting directory for the target architecture as the build context.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
ARG SOURCE_COMMIT=unknown
LABEL org.opencontainers.image.source="https://github.com/waffle-computer/kernel" \
      org.opencontainers.image.revision="$SOURCE_COMMIT" \
      org.opencontainers.image.title="waffle-relay" \
      org.opencontainers.image.licenses="MIT"
COPY waffle-relay /usr/local/bin/waffle-relay
COPY LICENSE dependency-licenses.txt /usr/share/licenses/waffle-relay/
USER 65532:65532
EXPOSE 8787/tcp
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/waffle-relay"]
CMD ["serve", "--config", "/etc/waffle-relay/relay.json"]
