"""Checks the reasons on the old-vs-new page.  Run:  python -m unittest discover tests"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
import comparison as c

DAY = "2026-12-28"


def new(line, train, cost, kind="train_delay", time="16:00"):
    return {"Date": DAY, "Time": time, "Line": line, "Train #": train, "Kind": kind,
            "Dollar Estimate": str(cost), "Is Cancellation": "Yes" if kind == "train_cancel" else "No"}


def old(line, train, cost, cancelled="No", time="16:00", cause=""):
    return {"Date": DAY, "Time": time, "Line": line, "Train #": train, "Cause": cause,
            "Dollar Estimate": str(cost), "Is Cancellation": cancelled}


class Reasons(unittest.TestCase):
    def reasons(self, n, o, original=None):
        total = lambda rows: sum(float(r["Dollar Estimate"]) for r in rows)
        out = c.explain(DAY, total(o) if original is None else original, total(n), n, o)
        self.assertAlmostEqual(sum(r["dollars"] for r in out),
                               total(n) - (total(o) if original is None else original), delta=2)
        return {r["reason"]: r["dollars"] for r in out}

    def test_each_reason(self):
        n = [new("Raritan Valley", "5179", 13200), new("Morris & Essex", "423", 17600, "train_cancel"),
             new("Morris & Essex", "", 13200, "line_delay"), new("Northeast Corridor", "3705", 35200, "train_cancel")]
        o = [old("Morris & Essex", "423", 13200), old("Morris & Essex Line", "", 13200),
             old("Morris & Essex", "", 10000, time="17:53"), old("Montclair-Boonton", "267", 15400, "Yes")]
        self.assertEqual(self.reasons(n, o), {
            c.NOT_READ["Raritan Valley"]: 13200, c.UNLOGGED: 35200, c.CANCELLED: 4400,
            c.REPEATS: -10000, c.MISSED: -15400})

    def test_day_logged_twice_is_not_a_difference(self):
        row = old("Morris & Essex", "423", 13200)
        self.assertEqual(self.reasons([new("Morris & Essex", "423", 13200)], [row, dict(row)], original=13200), {})

    def test_unexplained_money_is_shown(self):
        self.assertEqual(self.reasons([new("Morris & Essex", "423", 13200)],
                                      [old("Morris & Essex", "423", 13200)], original=10000), {c.OTHER: 3200})

    def test_blank_is_not_zero_and_unreported_days_wait(self):
        row = lambda d, o, n: {"Report Date": d, "Original Tracker Cost (same day)": o, "Total Cost": n}
        days = c.compare([row("2026-12-17", "$0.00", ""), row("2026-12-29", "", "5000")], [], [])
        self.assertEqual(days, [{"date": "2026-12-17", "original": 0, "new": None, "reasons": []}])


if __name__ == "__main__":
    unittest.main()
