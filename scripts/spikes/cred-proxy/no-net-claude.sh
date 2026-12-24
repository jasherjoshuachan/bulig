#!/usr/bin/env bash
# Runs the pinned claude under a macOS Seatbelt profile that refuses every outbound connection except to loopback, so a call
# that skips both ANTHROPIC_BASE_URL and HTTPS_PROXY fails and is logged by the kernel's sandbox (read it with `log show`).
exec sandbox-exec -p '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))' "$SPIKE_REAL_CLAUDE" "$@"
