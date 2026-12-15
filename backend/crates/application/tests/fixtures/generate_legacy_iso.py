# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
"""Generate synthetic timestamp acceptance results with Python 3.14."""

import itertools
import json
from datetime import datetime
from pathlib import Path

dates = ["2024-02-29", "2023-02-29", "20240229", "2023-13-01", "2024-W01", "2024-W01-1", "2024W011", "2024-W54-1", "9999-12-31", "0000-01-01"]
times = ["12", "1230", "123045", "12:30", "12:30:45", "12:30:45.1234567", "12.5", "12:30.5", "24:00", "25:00", "12:99", "12:30:99"]
zones = ["", "Z", "+03", "+03:30", "+0330", "+03:30:25.123", "+24:00", "+03:99"]
values = set(dates)
for date, separator, time, zone in itertools.product(dates, ["T", " ", "Ж", "Z"], times, zones):
    values.add(date + separator + time + zone)
rows = []
for value in sorted(values):
    try:
        datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        valid = True
    except ValueError:
        valid = False
    rows.append([value, valid])
Path(__file__).with_name("legacy_iso_timestamps.json").write_text(
    json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8"
)
