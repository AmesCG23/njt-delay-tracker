"""
Checks that each weekday is reported exactly once, however late GitHub runs.
No network, no Sheet, no posting.  Run:  python -m unittest discover tests
"""
import os
import sys
import unittest
from datetime import date, datetime, timezone
from unittest.mock import patch, MagicMock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
import daily
import logger


def through(day):
    """A log with no gaps, up to December `day`, 2026."""
    return [date(2026, 12, d) for d in range(14, day + 1) if date(2026, 12, d).weekday() < 5]


class FakeWorld:
    """Stands in for Tweet_log and Bluesky, and remembers what was done."""

    def __init__(self, reported):
        self.rows = [(d, None) for d in reported]
        self.posts, self.website, self.log_failures = [], [], 0

    def log_tweet(self, report_date, uri=None, update_website=True, **_):
        if self.log_failures:
            self.log_failures -= 1
            raise IOError("Google is having a moment")
        self.rows.append((date.fromisoformat(report_date), uri))
        if update_website:
            self.website.append(report_date)

    def post(self, text, card_path=None):
        self.posts.append(text)
        return "at://post"

    def run_at(self, utc, **settings):
        now = datetime.fromisoformat(utc).replace(tzinfo=timezone.utc)

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return now.astimezone(tz)

        fakes = dict(
            datetime=Clock, DRY_RUN=False, OVERRIDE_DATE="", SKIP_POST=False,
            reported_dates=lambda: {d for d, _ in self.rows},
            log_tweet=self.log_tweet, post_to_bluesky=self.post,
            process_window=lambda *a: ([], 0), time=MagicMock(),
            log_delay_batch=MagicMock(), log_run=MagicMock(), log_run_summary=MagicMock(),
            clear_run_log=MagicMock(), clear_alert_log=MagicMock(),
        )
        fakes.update(settings)
        with patch.multiple(daily, **fakes), patch.dict(sys.modules, og_card=MagicMock(
                fetch_cumulative_total=lambda: 1.0, generate_card=lambda total: None), web_stats=MagicMock()):
            daily.run()

    @property
    def days(self):
        return [d.isoformat() for d, _ in self.rows]


class Schedule(unittest.TestCase):
    def test_the_real_late_starts_of_november_and_december(self):
        # When GitHub actually started each run, in UTC. The old code skipped
        # Nov 30, Dec 9 and Dec 14, and reported Dec 11 and Dec 15 twice.
        world = FakeWorld([date(2026, 11, 25), date(2026, 11, 27)])
        for start in ["2026-12-02 11:07", "2026-12-03 15:14", "2026-12-04 21:05", "2026-12-05 20:48",
                      "2026-12-08 23:42", "2026-12-10 03:28", "2026-12-11 06:03", "2026-12-12 06:01",
                      "2026-12-13 04:48", "2026-12-16 06:03", "2026-12-16 21:19", "2026-12-17 17:59",
                      "2026-12-18 17:47", "2026-12-19 17:13"]:
            world.run_at(start)
        self.assertEqual(world.days[2:], [f"2026-{d}" for d in (
            "11-30 12-01 12-02 12-03 12-04 12-07 12-08 12-09 12-10 12-11 12-14 12-15 12-16 12-17 12-18").split()])
        self.assertEqual(len(world.posts), 15)

    def test_holidays_and_weekends_are_not_gaps(self):
        world = FakeWorld(through(23))
        world.run_at("2026-12-25 19:00")            # Christmas: reports the 24th
        world.run_at("2026-12-26 19:00")            # nothing due
        self.assertEqual(world.days[-2:], ["2026-12-23", "2026-12-24"])
        self.assertEqual(len(world.posts), 1)

    def test_filling_in_an_old_day(self):
        world = FakeWorld([date(2026, 12, 23)])
        for _ in range(2):                          # the second time is a no-op
            world.run_at("2026-12-24 23:00", OVERRIDE_DATE="2026-12-09", SKIP_POST=True)
        self.assertEqual(world.days, ["2026-12-23", "2026-12-09"])
        self.assertEqual((world.posts, world.website), ([], []))

    def test_unreadable_records_stop_the_run_before_posting(self):
        world = FakeWorld([])
        with self.assertRaises(RuntimeError):       # empty log
            world.run_at("2026-12-24 13:00")
        with self.assertRaises(IOError):            # Google down
            world.run_at("2026-12-24 13:00", reported_dates=MagicMock(side_effect=IOError))
        self.assertEqual(world.posts, [])

    def test_failed_record_is_retried_then_reported_loudly(self):
        world = FakeWorld(through(22))
        world.log_failures = 2
        world.run_at("2026-12-24 13:00")
        self.assertEqual((world.days[7:], len(world.posts)), (["2026-12-23"], 1))
        world = FakeWorld(through(22))
        world.log_failures = 9
        with self.assertRaises(RuntimeError):
            world.run_at("2026-12-24 13:00")

    def test_dry_run_writes_nothing(self):
        world = FakeWorld([date(2026, 12, 22)])
        world.run_at("2026-12-24 13:00", DRY_RUN=True, reported_dates=MagicMock(side_effect=IOError))
        self.assertEqual((len(world.rows), world.posts), (1, []))

    def test_late_good_news_does_not_say_yesterday(self):
        nothing = {"event_count": 0}
        self.assertIn("On Monday,", daily.format_tweet(date(2020, 3, 2), nothing))

    def test_reading_report_dates_from_the_sheet(self):
        def read(cells):
            with patch.dict(os.environ, GOOGLE_SHEET_ID="x"), patch.object(logger, "get_sheet_client") as c:
                c().open_by_key().worksheet().col_values.return_value = cells
                return logger.reported_dates()
        self.assertEqual(read(["Actual Date", "12/9/2026", "", "2026-12-10"]), {date(2026, 12, 9), date(2026, 12, 10)})
        with self.assertRaises(ValueError):
            read(["Actual Date", "Tuesday-ish"])


if __name__ == "__main__":
    unittest.main()
