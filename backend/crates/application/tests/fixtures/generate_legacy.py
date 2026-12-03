"""Generate the synthetic oracle using the unchanged v0.2.3 parser."""

import hashlib
import json
import pathlib
import subprocess
import sys

LEGACY_COMMIT = "e982be3d3a59739e1592fc2bca038ec8c792910c"
legacy = pathlib.Path(sys.argv[1]).resolve()
demo = pathlib.Path(sys.argv[2]).resolve()
head = subprocess.check_output(
    ["git", "-c", f"safe.directory={legacy.as_posix()}", "-C", str(legacy), "rev-parse", "HEAD"],
    text=True,
).strip()
assert head == LEGACY_COMMIT
sys.dont_write_bytecode = True
sys.path.insert(0, str(legacy))
from src.bank_import import read_tbank_csv  # noqa: E402
import pandas as pd  # noqa: E402

parsed = read_tbank_csv(demo)
rows = []
for record in parsed.transactions.to_dict(orient="records"):
    values = [
        None if pd.isna(value) else value.isoformat() if isinstance(value, pd.Timestamp) else str(value)
        for value in record.values()
    ]
    payload = json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    rows.append([record["source_hash"], hashlib.sha256(payload).hexdigest()])

positive = int(parsed.transactions.loc[parsed.transactions.signed_amount_kopecks > 0, "signed_amount_kopecks"].sum())
negative = -int(parsed.transactions.loc[parsed.transactions.signed_amount_kopecks < 0, "signed_amount_kopecks"].sum())
result = {
    "legacy_commit": head,
    "file_sha256": hashlib.sha256(demo.read_bytes()).hexdigest(),
    "warnings": list(parsed.warnings),
    "received": len(rows),
    "positive_count": int((parsed.transactions.signed_amount_kopecks > 0).sum()),
    "negative_count": int((parsed.transactions.signed_amount_kopecks < 0).sum()),
    "income": str(positive),
    "expense": str(negative),
    "net": str(positive - negative),
    "first_posted_at": parsed.transactions.posted_at.min().isoformat(),
    "last_posted_at": parsed.transactions.posted_at.max().isoformat(),
    "rows": rows,
}
destination = pathlib.Path(__file__).with_name("tbank-legacy.json")
destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
