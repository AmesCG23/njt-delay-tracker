"""
report_days.py — Which days still need reporting?
--------------------------------------------------
GitHub's timer is a suggestion. A run set for 7:30am has started after
midnight, by which time "yesterday" was a different day. In November and
December 2026 that skipped three weekdays and reported two others twice.

So we no longer ask the clock which day to report. We ask our own records
(the Report Date column of Tweet_log) which recent weekdays are missing, and
report those, oldest first. A late run changes nothing, a second run finds
nothing to do, and a missed run is made up by the next one.
"""

from datetime import timedelta

from federal_holidays import federal_holiday_name

# How far back to look for gaps, in calendar days. Long enough to bridge a
# bad week at GitHub; short enough that we never post month-old news.
LOOKBACK_DAYS = 7


def pending_days(today_et, already_reported):
    """
    Weekdays before `today_et` that are neither federal holidays nor in
    `already_reported` (a set of dates), oldest first.
    """
    days = (today_et - timedelta(days=n) for n in range(LOOKBACK_DAYS, 0, -1))
    return [
        d for d in days
        if d.weekday() < 5 and not federal_holiday_name(d) and d not in already_reported
    ]
