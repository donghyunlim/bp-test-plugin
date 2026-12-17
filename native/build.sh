#!/bin/sh
# Builds bin/bpvi (macOS, Xcode command line tools required).
set -e
cd "$(dirname "$0")/.."
mkdir -p bin
swiftc -O -swift-version 5 native/bpvi/main.swift -o bin/bpvi
echo "built bin/bpvi"
bin/bpvi doctor
