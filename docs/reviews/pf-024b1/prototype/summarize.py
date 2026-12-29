"""Turn generator and native-player output into a portable review artifact."""

import argparse
import hashlib
import json
import math
import platform
import statistics
from collections import defaultdict
from pathlib import Path


def observations(path):
    with path.open() as source:
        return [json.loads(line) for line in source if line.strip()]


def rounded(number):
    return round(number, 3) if isinstance(number, float) else number


def series(samples):
    values = sorted(samples)
    return {
        "count": len(values),
        "minimum": rounded(values[0]),
        "median": rounded(statistics.median(values)),
        "p95NearestRank": rounded(values[math.ceil(0.95 * len(values)) - 1]),
        "maximum": rounded(values[-1]),
    }


def summarize(group):
    transitions = [transition for row in group for transition in row["transitions"]]
    result = {
        "launches": len(group),
        "controlsMs": series(row["interactiveMs"] for row in group),
        "firstSceneDecodedMs": series(row["illustratedMs"] for row in group),
        "choiceToGameplayMs": series(row["gameplayMs"] for row in transitions),
        "choiceToDecodedArtworkMs": series(row["artMs"] for row in transitions),
        "peakBrowserTreeKiB": series(row["peakBrowserTreeKiB"] for row in group),
        "firstSceneUsedJsHeapBytes": series(row["usedSize"] for row in group),
        "startupDeferredRequests": sorted(set(row["startupDeferredRequests"] for row in group)),
        "totalDeferredRequests": series(row["deferredRequests"] for row in group),
        "externalRequests": sum(row["externalRequests"] for row in group),
    }
    pick = [row["directorySelectionMs"] for row in group if row.get("directorySelectionMs") is not None]
    if pick:
        result["automatedDirectorySelectionMs"] = series(pick)
    return result


def sanitize(value):
    if isinstance(value, dict):
        return {key: sanitize(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize(item) for item in value]
    return rounded(value)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=Path, required=True)
    parser.add_argument("--play", type=Path, required=True)
    parser.add_argument("--slow", type=Path)
    parser.add_argument("--extended", type=Path)
    parser.add_argument("--browser-memory", type=Path)
    parser.add_argument("--bitmap-memory", type=Path)
    parser.add_argument("--directory", type=Path)
    parser.add_argument("--directory-package", type=Path)
    parser.add_argument("--bitmap-package", type=Path)
    parser.add_argument("--capabilities", type=Path, required=True)
    args = parser.parse_args()

    fixture, = observations(args.seed)
    root = Path(fixture.pop("root"))
    fixture["deferredPlayerSha256ByCarrier"] = {
        variant["name"]: hashlib.sha256((root / variant["name"] / "player.js").read_bytes()).hexdigest()
        for variant in fixture["formats"]
    }
    rows = observations(args.play)
    runs = [row for row in rows if row["kind"] == "play"]
    faults = [row for row in rows if row["kind"] != "play"]
    profiles = defaultdict(list)
    for row in runs:
        profiles[(row["name"], row["viewport"])].append(row)
        assert row["playedStateVerified"] and row["externalRequests"] == 0
    assert len(profiles) == 14 and all(len(rows) == 3 for rows in profiles.values())
    assert {row["kind"] for row in faults} == {"fault", "rapid"}

    profiles = {name + "/" + viewport: summarize(group) for (name, viewport), group in profiles.items()}
    cpu_max = Path("/sys/fs/cgroup/cpu.max")
    memory_max = Path("/sys/fs/cgroup/memory.max")
    data = {
        "codeBase": "d15b7baa8794cbf56449e0c88aaa7074b71ea35e",
        "environment": {
            "platform": platform.system(),
            "kernel": platform.release(),
            "architecture": platform.machine(),
            "chromium": sorted({row["browserVersion"] for row in runs}),
            "linuxCgroupCpuMax": cpu_max.read_text().strip() if cpu_max.is_file() else None,
            "linuxCgroupMemoryMax": memory_max.read_text().strip() if memory_max.is_file() else None,
            "browserTreeRssSampleIntervalMs": 125,
            "desktopViewport": [1280, 900],
            "mobileEmulatedViewport": [390, 844],
        },
        "fixture": fixture,
        "profileSummaries": profiles,
        "pairedRawRuns": runs,
        "artworkFaults": faults,
        "offlineFileCapabilities": observations(args.capabilities),
    }
    for name, path in [("slow", args.slow), ("extended", args.extended), ("directory", args.directory), ("browserMemory", args.browser_memory), ("bitmapMemory", args.bitmap_memory)]:
        if path:
            extra = observations(path)
            assert extra and all(row["kind"] == "play" and row["playedStateVerified"] for row in extra)
            for row in extra:
                for sample in row.get("memoryProfile", {}).values():
                    if isinstance(sample, dict):
                        safe = defaultdict(int)
                        for process, rss in sample["browserRssKiBByType"].items():
                            safe[process.split()[0]] += rss
                        sample["browserRssKiBByType"] = dict(safe)
            data[name] = {"summary": summarize(extra), "rawRuns": extra}
    for profile, package_file in [("directory", args.directory_package), ("bitmapMemory", args.bitmap_package)]:
        if package_file:
            package, = observations(package_file)
            package["playerSha256"] = hashlib.sha256((root / package["name"] / "player.js").read_bytes()).hexdigest()
            data[profile]["package"] = package
    print(json.dumps(sanitize(data), indent=2))


if __name__ == "__main__":
    main()
