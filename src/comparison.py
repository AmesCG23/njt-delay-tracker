"""
comparison.py: Old Tracker vs. New
----------------------------------
Writes docs/data/comparison.json, which docs/portal-bridge.html reads to show
each day's two totals and the reasons they differ.

It only READS the Google Sheet:
  RSS Results  one row per day, with the new tracker's total and the original's
  RSS Events   the delays the new tracker counted
  Event Log    the delays the original counted

A day appears once both trackers have reported it. If anything goes wrong, the
last good file stays put and the daily run carries on without us.

Runs as its own step in daily.yml.  By hand:  python src/comparison.py
To retire: delete that step, this file, its test and docs/portal-bridge.html.
"""
import json
import os
from collections import defaultdict
from datetime import datetime, timezone

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "data", "comparison.json")

NOT_READ = {  # lines only the new tracker reads
    "Raritan Valley": "Raritan Valley delays, which the original doesn’t see",
    "Atlantic City": "Atlantic City delays, which the original doesn’t see",
}
UNLOGGED = "Delays the original didn’t log"
MISSED = "Delays the new tracker missed"
CANCELLED = "Late trains later cancelled, which the original left as late"
REPEATS = "Repeated line-wide notices the original counted more than once"
OTHER = "Other differences"

# The original's line names vary ("Bergen County Line"). First match wins.
LINES = [("Penn Station", "Penn"), ("Morris", "Morris & Essex"), ("Gladstone", "Gladstone Branch"),
         ("Bergen", "Main/Bergen County"), ("Raritan", "Raritan Valley"), ("Atlantic City", "Atlantic City")]


def money(cell):
    """'$1,234.50' -> 1234.5; blank -> None. (Blank means no data, not zero.)"""
    text = str(cell).replace("$", "").replace(",", "").strip()
    return float(text) if text else None


def line_name(raw):
    return next((name for word, name in LINES if word in raw), raw.replace(" Line", ""))


def tidy(rows, day, original):
    """One day's delays, in the same shape whichever tracker they came from."""
    trains, notices = {}, []
    for r in rows:
        if r["Date"] != day:
            continue
        cost = money(r["Dollar Estimate"]) or 0
        event = {
            "line": line_name(r["Line"]), "cost": cost, "cancelled": r["Is Cancellation"] == "Yes",
            "suspended": r["Cause"] == "full line suspension" if original else r["Kind"] == "line_suspended",
        }
        window = "AM" if int(r["Time"].split(":")[0]) < 12 else "PM"
        if r["Train #"]:
            # Keep one row per train: a rerun can log the same day twice.
            key = (window, r["Train #"])
            if key not in trains or cost > trains[key]["cost"]:
                trains[key] = event
        elif (r["Time"], event) not in notices:
            notices.append((r["Time"], event))
    return trains, [event for _, event in notices]


def explain(day, original_total, new_total, new_rows, original_rows):
    """Reasons for the gap, largest first. They always add up to the gap."""
    new, new_notices = tidy(new_rows, day, original=False)
    old, old_notices = tidy(original_rows, day, original=True)
    why = defaultdict(float)

    for key in set(new) | set(old):
        n, o = new.get(key), old.get(key)
        if not o:
            why[NOT_READ.get(n["line"], UNLOGGED)] += n["cost"]
        elif not n:
            why[MISSED] -= o["cost"]
        elif n["cancelled"] and not o["cancelled"]:
            why[CANCELLED] += n["cost"] - o["cost"]
        else:
            why[OTHER] += n["cost"] - o["cost"]

    # Line-wide notices carry no train number, so compare them line by line.
    kind = lambda e: (e["line"], e["suspended"])
    for k in {kind(e) for e in new_notices + old_notices}:
        n = [e["cost"] for e in new_notices if kind(e) == k]
        o = [e["cost"] for e in old_notices if kind(e) == k]
        gap = sum(n) - sum(o)
        if not o:
            why[NOT_READ.get(k[0], UNLOGGED)] += gap
        elif not n:
            why[MISSED] += gap
        else:
            why[REPEATS if len(o) > len(n) and gap < 0 else OTHER] += gap

    # Whatever the logs can't explain is said out loud rather than dropped.
    why[OTHER] += (new_total - original_total) - sum(why.values())
    reasons = [{"reason": r, "dollars": round(v)} for r, v in why.items() if abs(v) >= 2]
    return sorted(reasons, key=lambda r: -abs(r["dollars"]))


def compare(results, new_rows, original_rows):
    days = []
    for r in results:
        original, new = money(r["Original Tracker Cost (same day)"]), money(r["Total Cost"])
        if original is None:
            continue  # the original reports a day later
        day = r["Report Date"]
        days.append({
            "date": day, "original": round(original), "new": None if new is None else round(new),
            "reasons": [] if new is None else explain(day, original, new, new_rows, original_rows),
        })
    return sorted(days, key=lambda d: d["date"], reverse=True)


def as_dicts(values):
    width = len(values[0])
    return [dict(zip(values[0], row + [""] * (width - len(row)))) for row in values[1:]]


def write(days, path=OUT):
    if not days:
        raise ValueError("no days to compare")
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"updated_utc": stamp, "days": days}, f, indent=1, ensure_ascii=False)
        f.write("\n")


def main():
    try:
        from logger import get_sheet_client
        book = get_sheet_client().open_by_key(os.environ["GOOGLE_SHEET_ID"])
        read = lambda tab: as_dicts(book.worksheet(tab).get_all_values())
        days = compare(read("RSS Results"), read("RSS Events"), read("Event Log"))
        write(days)
        print(f"[COMPARISON] Wrote {len(days)} days, latest {days[0]['date']}.")
    except Exception as e:
        print(f"[COMPARISON] Failed; the page keeps its last figures: {e}")


if __name__ == "__main__":
    main()
