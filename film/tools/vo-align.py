#!/usr/bin/env python3
"""Find the start and end of each of the 21 voiceover lines in a Clipchamp export.

Usage: python3 tools/vo-align.py assets/audio/vo.mp3 [--noise -35] [--min-gap 0.45]

The script reads speech/silence boundaries with ffmpeg's silencedetect, merges
pauses shorter than --min-gap (breaths inside a line), and prints one row per
line. If it finds more or fewer than 21 lines it says so; adjust --noise or
--min-gap until it reports 21.
"""
import json
import re
import subprocess
import sys

args = sys.argv[1:]
if not args:
    print(__doc__)
    sys.exit(1)
path = args[0]
noise = -35.0
min_gap = 0.45
if "--noise" in args:
    noise = float(args[args.index("--noise") + 1])
if "--min-gap" in args:
    min_gap = float(args[args.index("--min-gap") + 1])

probe = subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
    capture_output=True, text=True, check=True,
)
total = float(probe.stdout.strip())

run = subprocess.run(
    ["ffmpeg", "-hide_banner", "-i", path, "-af", f"silencedetect=noise={noise}dB:d=0.25", "-f", "null", "-"],
    capture_output=True, text=True,
)
starts = [float(m) for m in re.findall(r"silence_start: ([0-9.]+)", run.stderr)]
ends = [float(m) for m in re.findall(r"silence_end: ([0-9.]+)", run.stderr)]

# Speech segments are the gaps between silences.
segs = []
cursor = 0.0
for s, e in zip(starts, ends + [total] * (len(starts) - len(ends))):
    if s - cursor > 0.05:
        segs.append([cursor, s])
    cursor = e
if total - cursor > 0.05:
    segs.append([cursor, total])

# Merge breaths: pauses shorter than min_gap stay inside one line.
lines = []
for seg in segs:
    if lines and seg[0] - lines[-1][1] < min_gap:
        lines[-1][1] = seg[1]
    else:
        lines.append(list(seg))

print(f"file {path}: {total:.2f} s, {len(lines)} lines (noise {noise} dB, min gap {min_gap} s)")
for i, (a, b) in enumerate(lines, 1):
    gap = (a - lines[i - 2][1]) if i > 1 else a
    print(f"{i:02d}  start {a:7.2f}  end {b:7.2f}  len {b - a:5.2f}  gap before {gap:4.2f}")
if len(lines) != 21:
    print(f"expected 21 lines, found {len(lines)}: adjust --noise or --min-gap")
json.dump([[round(a, 3), round(b, 3)] for a, b in lines], open("vo-lines.json", "w"))
print("wrote vo-lines.json")
