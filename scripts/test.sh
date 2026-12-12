#!/bin/sh
# Kører testene med egen midlertidig mappe, som fjernes bagefter (mange tests rydder ikke selv op).
# Fil-nøglelager, ingen netværk og ingen rigtig ~/.yromem: testene må aldrig røre brugerens hukommelse eller Nøgleringen.
T="$(mktemp -d "${TMPDIR:-/tmp}/yromem-tests.XXXXXX")"
trap 'rm -rf "$T"' EXIT INT TERM
TMPDIR="$T" YROMEM_KEYSTORE=file YROMEM_SEMANTIC=off YROMEM_UPDATE_CHECK=off YROMEM_SETUP_CHECK=off YROMEM_ARCHIVE=off \
  node --disable-warning=ExperimentalWarning --test test/*.test.js
