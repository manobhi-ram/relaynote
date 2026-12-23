FROM postgres:16-alpine@sha256:1d5b02d3a9941fbd52437db4107f8c52d6297dac553ca1e5c299ebb3756b4857

# Preserve the official entrypoint. Starting as postgres bypasses its root-only
# privilege transition and lets the final filesystem omit the helper.
RUN apk add --no-cache \
        busybox=1.37.0-r35 busybox-binsh=1.37.0-r35 ssl_client=1.37.0-r35 \
        libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 libxml2=2.13.9-r5 krb5-libs=1.22.4-r0 \
    && rm /usr/local/bin/gosu \
    && install -d -o postgres -g postgres -m 0700 "$PGDATA"

USER postgres
