#!/usr/bin/env bash
# Compatibility entry point for the Blood benchmark.
exec bash "$(dirname "$0")/vm.sh" perf "$@"
