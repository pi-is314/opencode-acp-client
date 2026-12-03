#!/usr/bin/env python3
"""Fetch the Kiro CLI release zip over several range requests.

The vendor installer downloads its package with a single `curl` connection. On networks that
throttle or stall one long transfer, that connection stops part-way and the installer waits
forever. `scripts/verify-provision.sh` puts this helper behind a small `curl` wrapper for the Kiro
install only; the installer still verifies the release manifest's SHA-256 before installing
anything, so this changes the transport, not the artifact.

Usage: kiro-fetch.py <url> <output>
"""

import concurrent.futures
import os
import sys
import time
import urllib.request

PARTS = 8
ATTEMPTS = 30
TIMEOUT = 30


def one(url: str, out: str) -> None:
    req = urllib.request.Request(url, headers={"Range": "bytes=0-0"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as response:
        if response.status != 206:
            # No range support: fall back to one stream, which is all the vendor installer does.
            with urllib.request.urlopen(url, timeout=120) as body, open(out, "wb") as handle:
                while chunk := body.read(1 << 20):
                    handle.write(chunk)
            return
        content_range = response.headers.get("Content-Range", "")
    total = int(content_range.rsplit("/", 1)[-1])

    def part(index: int) -> int:
        start = total * index // PARTS
        end = total * (index + 1) // PARTS - 1
        wanted = end - start + 1
        path = f"{out}.part{index}"
        if os.path.exists(path) and os.path.getsize(path) == wanted:
            return index
        for attempt in range(ATTEMPTS):
            try:
                req = urllib.request.Request(url, headers={"Range": f"bytes={start}-{end}"})
                with urllib.request.urlopen(req, timeout=TIMEOUT) as body, open(path, "wb") as handle:
                    while chunk := body.read(1 << 20):
                        handle.write(chunk)
                if os.path.getsize(path) == wanted:
                    return index
            except Exception as error:  # noqa: BLE001 - every failure is retried
                print(f"kiro-fetch: part {index} attempt {attempt + 1}: {error}", file=sys.stderr)
            time.sleep(1)
        raise SystemExit(f"kiro-fetch: part {index} failed")

    with concurrent.futures.ThreadPoolExecutor(max_workers=PARTS) as pool:
        list(pool.map(part, range(PARTS)))
    with open(out, "wb") as handle:
        for index in range(PARTS):
            with open(f"{out}.part{index}", "rb") as chunk:
                handle.write(chunk.read())
    for index in range(PARTS):
        os.remove(f"{out}.part{index}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: kiro-fetch.py <url> <output>")
    one(sys.argv[1], sys.argv[2])
