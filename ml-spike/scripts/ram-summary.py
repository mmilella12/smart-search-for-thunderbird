"""RAM per driver phase: reads tb.log ([TEST] MARK <label> <epoch ms>) and ram.log
(<epoch ms> <pid> <rss kB> <kind>), prints for each phase the max RSS of the process
that grew the most over the run (the extension process) and the total of all processes."""
import re
import sys
from collections import defaultdict

log, ram = sys.argv[1], sys.argv[2]
marks = []
for line in open(log, errors="replace"):
    m = re.search(r"\[TEST\] MARK (\S+) (\d+)", line)
    if m:
        marks.append((int(m.group(2)), m.group(1)))
samples = defaultdict(list)  # time -> [(pid, rss, kind)]
for line in open(ram):
    parts = line.split()
    if len(parts) == 4:
        samples[int(parts[0])].append((parts[1], int(parts[2]), parts[3]))
if not marks or not samples:
    sys.exit("ram-summary: no marks or samples")
by_pid = defaultdict(list)
for t, rows in samples.items():
    for pid, rss, kind in rows:
        by_pid[pid].append((t, rss, kind))
grow = max(by_pid, key=lambda p: max(r for _, r, _ in by_pid[p]) - min(r for _, r, _ in by_pid[p]))
kind = by_pid[grow][0][2]
print(f"[RAM] process that grew the most: pid {grow} ({kind}); RSS in MB")
times = sorted(samples)


def at(t):
    best = min(times, key=lambda x: abs(x - t))
    return best


def rss_of(t, pid):
    return next((r for p, r, _ in samples[t] if p == pid), 0) / 1024


def total(t):
    return sum(r for _, r, _ in samples[t]) / 1024


marks.sort()
for i, (t, label) in enumerate(marks):
    end = marks[i + 1][0] if i + 1 < len(marks) else times[-1]
    window = [x for x in times if t <= x <= end] or [at(t)]
    peak = max(rss_of(x, grow) for x in window)
    print(f"[RAM] {label:32s} at mark {rss_of(at(t), grow):7.0f}  peak until next mark {peak:7.0f}  all processes {total(at(t)):7.0f}")
