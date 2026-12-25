# The parallel tracker

A second NJ Transit delay tracker that runs beside the original and **posts nothing**. It lives inside the "NJT Delay Tracker" Google Sheet and writes only to its own four tabs. It never writes to the original's tabs, and the original doesn't know it exists.

It listens to two sources and counts each delayed train once:

1. **NJ Transit's own rail alerts feed**, checked every 5 minutes, because that feed shows only what is active now.
2. **NJ Transit's eight per-line Bluesky accounts**, read each evening. This includes Raritan Valley and Atlantic City, which the original does not read.

## Turning it on (once, about 3 minutes)

1. Open the NJT Delay Tracker Sheet. Choose **Extensions → Apps Script**.
2. If there is already code there that you recognize, stop and ask before going on. Otherwise, delete the few placeholder lines.
3. Paste in everything from `Code.gs`. Click the **Save** icon.
4. In the toolbar, pick **startTracker** from the function menu, then click **Run**.
5. Google asks permission and warns that the app is unverified. That is normal for a script you installed yourself: **Advanced → Go to project → Allow**. The script asks for access to this one Sheet, to outside web pages (the feed and Bluesky), and to run on a timer.

It checks the feed, starts the timers, and fills in the last 10 weekdays from Bluesky. If NJ Transit refuses Google's request, it says **NOT started** and leaves the timers off.

## Reading the tabs

| Tab | What it holds |
|---|---|
| **RSS Results** | One row per weekday, written about 9:30 p.m. Start here. |
| **RSS Events** | Every delay counted, its cost, and which source reported it |
| **RSS Alerts** | Every alert the feed showed, word for word |
| **RSS Heartbeat** | One row per check of the feed, including failures |

In RSS Results, look at **Data Quality** first. A source that failed or went silent is named there, and its figures are left blank rather than shown as zero.

**Is it running?** The bottom row of RSS Heartbeat should be less than about 10 minutes old.

**To stop it:** same screen as above, pick **stopTracker**, click **Run**. Saved data stays.

## How it differs from the original

The dollar and ridership assumptions are identical. These choices are not:

- Reads alerts with fixed rules, not AI, so it costs nothing to run.
- Leaves out Amtrak and River Line trains.
- A train reported late and later cancelled counts as cancelled (60 minutes).
- Repeated line-wide alerts for the same line and rush hour count once.

Known limit, shared with the original: if NJ Transit cancels a train and then says it "will operate today," the cancellation still counts.

## Testing changes

`node rss-tracker/test/rehearsal.js` runs the script through pretend days with a pretend Sheet. It also confirms that the cost assumptions and holiday calendar still match the original's, and that the original's tabs are never touched.
