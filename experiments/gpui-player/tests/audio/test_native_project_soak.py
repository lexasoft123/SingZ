#!/usr/bin/env python3
"""macOS-only long-run measurements using the exact lifecycle switch checks.

Requires malloc_zone_statistics in the fake helper and macOS vmmap.

Usage: test_native_project_soak.py HELPER OUT [--no-stream-lanes] [--switches 200]
Runs only generated marker tones on the fake host. The original 20-switch RSS
assertions stay in test_native_project_lifecycle.py and are run separately.
"""
import argparse
import csv
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time

from test_native_project_lifecycle import Helper, assert_live_heap_constant, project_switch, tone


def kib(value):
    unit = value[-1]
    scale = {'B': Decimal(1) / 1024, 'K': Decimal(1), 'M': Decimal(1024),
             'G': Decimal(1024 * 1024)}
    return float(Decimal(value[:-1]) * scale[unit]) if unit in scale else float(Decimal(value) / 1024)


def malloc_zone(pid, output):
    result = subprocess.run(['/usr/bin/vmmap', '-summary', str(pid)],
                            capture_output=True, text=True, timeout=10, check=True)
    output.write_text(result.stdout)
    line = next(line for line in result.stdout.splitlines() if line.startswith('DefaultMallocZone_'))
    fields = line.split()
    # vmmap's fragmentation column includes dirty and swapped pages. Compression
    # is normal even in empty malloc regions; record it instead of treating it
    # as a playback failure or confusing compressed pages with resident growth.
    return dict(defaultMallocDirtyKiB=kib(fields[3]), defaultMallocFragKiB=kib(fields[7]),
                defaultMallocSwapKiB=kib(fields[4]), defaultMallocLiveKiB=kib(fields[6]),
                defaultMallocBlocks=int(fields[5]))


def changes(rows):
    metrics = ['rssKiB', 'testHeapBytes', 'testHeapBlocks', 'defaultMallocFragKiB']
    return {
        'growth': {f'{start}-{end}': {key: rows[end - 1][key] - rows[start - 1][key]
                                    for key in metrics}
                   for start, end in [(2, 50), (50, 100), (100, 200)]},
        'last50Range': {key: max(row[key] for row in rows[-50:]) - min(row[key] for row in rows[-50:])
                        for key in metrics},
    }


def assert_soak_plateau(rows, switches=200):
    assert switches >= 200 and len(rows) == switches, 'missing soak switch rows'
    assert [row.get('epoch') for row in rows] == list(range(1, switches + 1)), 'missing or reordered soak switch rows'
    for field in ('rssKiB', 'testHeapBytes', 'testHeapBlocks'):
        assert all(field in row for row in rows), f'missing soak field: {field}'
    rss = [row['rssKiB'] for row in rows[-50:]]
    assert max(rss) == min(rss), 'RSS changed over the last 50 switches'
    assert rows[199]['rssKiB'] - rows[1]['rssKiB'] <= 8192, 'RSS grew over 8192 KiB between switches 2 and 200'
    assert_live_heap_constant(rows[2:])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('helper', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--no-stream-lanes', action='store_true')
    parser.add_argument('--switches', type=int, default=200)
    args = parser.parse_args()
    assert args.switches >= 200
    args.out.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    helper = Helper(args.helper.resolve(), decoded=args.no_stream_lanes)
    pid, rows = helper.child.pid, []
    result = dict(pid=pid, mode='decoded' if args.no_stream_lanes else 'streamed',
                  helperSha256=hashlib.sha256(args.helper.read_bytes()).hexdigest())
    try:
        assert helper.startup['loadId'] == 0 and helper.startup['graphGeneration'] == 0
        with tempfile.TemporaryDirectory(prefix='singz-project-soak-') as temporary:
            paths = [Path(temporary) / 'first.wav', Path(temporary) / 'second.wav']
            for path, hz in zip(paths, [440, 880]):
                tone(path, hz)
            with (args.out / 'switches.csv').open('w', newline='') as csv_file:
                writer = None
                for epoch in range(1, args.switches + 1):
                    row = project_switch(helper, epoch, paths, pid)
                    assert row['streamed'] == (not args.no_stream_lanes), 'requested lane mode was not used'
                    row['mode'] = result['mode']
                    row.update(malloc_zone(pid, args.out / f'vmmap-{epoch:03d}.txt'))
                    row['elapsedSeconds'] = time.monotonic() - started
                    if writer is None:
                        writer = csv.DictWriter(csv_file, fieldnames=list(row))
                        writer.writeheader()
                    writer.writerow(row)
                    csv_file.flush()
                    rows.append(row)
                    if epoch % 50 == 0:
                        print(json.dumps(row), flush=True)
        assert_soak_plateau(rows, args.switches)
        helper.command(f'project-unload {args.switches}')
        result.update(changes(rows), switches=len(rows), quitMs=helper.quit())
        result['seconds'] = time.monotonic() - started
        (args.out / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
        print(json.dumps(result, indent=2))
    finally:
        helper.close()
        (args.out / 'partial.json').write_text(json.dumps(dict(result, completed=len(rows),
            seconds=time.monotonic() - started), indent=2) + '\n')


if __name__ == '__main__':
    main()
