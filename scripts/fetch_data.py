#!/usr/bin/env python3
"""
Fetch and trim the data behind the Live Dashboards on interactive-center.html.

The site has no backend and must load fast on school Chromebooks, so the page
never calls these sources itself. Run this script by hand (or on a schedule)
and commit the small JSON files it writes to data/:

    python3 scripts/fetch_data.py

Standard library only: nothing to pip install.

Theme: West Nile virus in Illinois, seen through all three One Health lenses.

  data/wnv-human.json        People: CDC NNDSS Weekly Data (data.cdc.gov, x9gk-5huc)
  data/wnv-animal.json       Animals: Illinois Dept. of Public Health (IDPH)
                             West Nile surveillance: positive horses and birds
  data/wnv-environment.json  Environment: IDPH positive mosquito batches from
                             outdoor traps

Rules this script follows (see README > Live Dashboards data):
  * Every number written comes straight from the source. Nothing is estimated,
    interpolated or carried forward. The one translation: CDC's "-" flag,
    which CDC defines as "No reported cases", is written as 0.
  * If a source changes shape, the script stops with an error instead of
    writing partial or guessed data. The old JSON files stay in place.
"""

import datetime as dt
import html
import json
import re
import ssl
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"

# Generic client name: no personal details are sent to the data providers.
USER_AGENT = "OneHealthLandingPage-data-fetch/1.0 (static educational site)"
TIMEOUT = 90

STATE = "Illinois"

# ---- CDC NNDSS ----
NNDSS_ID = "x9gk-5huc"
NNDSS_API = f"https://data.cdc.gov/resource/{NNDSS_ID}.json"
NNDSS_META = f"https://data.cdc.gov/api/views/{NNDSS_ID}.json"
NNDSS_PAGE = f"https://data.cdc.gov/Public-Health-Surveillance/NNDSS-Weekly-Data/{NNDSS_ID}"
NNDSS_LABEL = "Arboviral diseases, West Nile virus disease"
NNDSS_US = "U.S. Residents"

# ---- IDPH West Nile surveillance ----
IDPH_BASE = "https://idph.illinois.gov/wnvpublic/"
IDPH_TABLE = IDPH_BASE + "wnvsurveillance_data.aspx?year={year}"
IDPH_RSS = IDPH_BASE + "xml/WNVPositiveAnimalsByCounty.xml"
IDPH_HOME = "https://dph.illinois.gov/topics-services/diseases-and-conditions/west-nile-virus.html"
IDPH_COLUMNS = [
    "County", "American Crow", "Blue Jay", "Other Birds",
    "Mosquito Batches", "Horse", "Other Mammals",
]
IDPH_FIRST_YEAR = 2018  # earliest year IDPH's public table offers

# IDPH lists counties in capitals; .title() gets most right, these it doesn't.
COUNTY_NAMES = {
    "DEKALB": "DeKalb", "DEWITT": "De Witt", "DUPAGE": "DuPage",
    "JODAVIESS": "Jo Daviess", "JO DAVIESS": "Jo Daviess", "LASALLE": "LaSalle",
    "MCDONOUGH": "McDonough", "MCHENRY": "McHenry", "MCLEAN": "McLean",
    "SAINT CLAIR": "St. Clair", "ST CLAIR": "St. Clair", "ST. CLAIR": "St. Clair",
}


def county_name(raw):
    raw = " ".join(raw.split()).upper()
    return COUNTY_NAMES.get(raw, raw.title())


class SourceChanged(Exception):
    """The source no longer looks the way this script expects."""


# ------------------------------------------------------------------ helpers

def _ssl_context():
    """Verified TLS everywhere. The python.org macOS installer ships without a
    CA bundle until "Install Certificates.command" is run; in that case fall
    back to the operating system's bundle instead of disabling verification."""
    paths = ssl.get_default_verify_paths()
    if not (paths.cafile or paths.capath) and Path("/etc/ssl/cert.pem").exists():
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


SSL_CONTEXT = _ssl_context()


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=TIMEOUT, context=SSL_CONTEXT) as resp:
        return resp.read().decode("utf-8-sig", errors="replace")


def get_json(url, params=None):
    if params:
        url = url + "?" + urllib.parse.urlencode(params)
    return json.loads(get(url))


def mmwr_week1_start(year):
    """Sunday that starts MMWR week 1: the first week with 4+ days in `year`."""
    jan1 = dt.date(year, 1, 1)
    # Python: Monday=0 .. Sunday=6. Shift to Sunday=0 .. Saturday=6.
    dow = (jan1.weekday() + 1) % 7
    start = jan1 - dt.timedelta(days=dow)
    if dow > 3:  # Jan 1 falls Thu-Sat, so that week belongs to the old year
        start += dt.timedelta(days=7)
    return start


def mmwr_week_ending(year, week):
    """Saturday that ends the given MMWR week."""
    return mmwr_week1_start(year) + dt.timedelta(days=7 * (week - 1) + 6)


def to_int(value):
    return int(round(float(value)))


def write_json(name, payload):
    DATA_DIR.mkdir(exist_ok=True)
    path = DATA_DIR / name
    path.write_text(json.dumps(payload, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"  wrote {path.relative_to(ROOT)} ({path.stat().st_size:,} bytes)")


# ------------------------------------------------------------- CDC NNDSS

def nndss_value(row, field):
    """Return (value, flag). CDC's '-' flag means 'No reported cases' -> 0.
    Any other flag (U = unavailable, N = not reportable, ...) -> None."""
    raw = row.get(field)
    flag = row.get(field + "_flag")
    if raw not in (None, ""):
        return to_int(raw), flag
    if flag == "-":
        return 0, flag
    return None, flag


def fetch_human():
    print("CDC NNDSS: West Nile virus disease ...")
    meta = get_json(NNDSS_META)
    updated = dt.datetime.fromtimestamp(meta["rowsUpdatedAt"], dt.timezone.utc).date()

    latest = get_json(NNDSS_API, {
        "$select": "max(year) AS y",
        "$where": f"label='{NNDSS_LABEL}'",
    })
    year = int(latest[0]["y"])

    rows = get_json(NNDSS_API, {
        "$where": f"label='{NNDSS_LABEL}' AND year='{year}' "
                  f"AND states in('{STATE}','{NNDSS_US}')",
        "$order": "week",
        "$limit": "500",
    })
    if not rows:
        raise SourceChanged("NNDSS returned no West Nile rows")

    by_area = {STATE: [], NNDSS_US: []}
    for r in rows:
        by_area[r["states"]].append(r)

    def series(area_rows):
        weeks = []
        for r in sorted(area_rows, key=lambda r: int(r["week"])):
            wk = int(r["week"])
            ytd, ytd_flag = nndss_value(r, "m3")
            prev, prev_flag = nndss_value(r, "m4")
            weeks.append({
                "week": wk,
                "week_ending": mmwr_week_ending(year, wk).isoformat(),
                "ytd": ytd,
                "prev_ytd": prev,
                "flags": [f for f in (ytd_flag, prev_flag) if f] or None,
            })
        return weeks

    il = series(by_area[STATE])
    us = series(by_area[NNDSS_US])
    if not il or not us:
        raise SourceChanged("NNDSS is missing the Illinois or U.S. rows")

    payload = {
        "theme": "West Nile virus",
        "measure": "Cumulative human West Nile virus disease cases reported so far this year (provisional)",
        "year": year,
        "latest_week": il[-1]["week"],
        "latest_week_ending": il[-1]["week_ending"],
        "illinois": {"weeks": [{k: v for k, v in w.items() if v is not None} for w in il]},
        "us": {
            "ytd": us[-1]["ytd"],
            "prev_ytd": us[-1]["prev_ytd"],
            "week": us[-1]["week"],
        },
        "source": {
            "name": "NNDSS Weekly Data",
            "publisher": "Centers for Disease Control and Prevention (CDC)",
            "url": NNDSS_PAGE,
            "license": "Public domain (U.S. Government work)",
            "updates": "Weekly",
            "updated": updated.isoformat(),
        },
        "notes": [
            "Counts are provisional and can go up or down as states review cases.",
            "Weeks CDC marks with '-' (no reported cases) are shown as 0.",
        ],
        "fetched": dt.date.today().isoformat(),
    }
    print(f"  {STATE} {year} through week {payload['latest_week']}: "
          f"{il[-1]['ytd']} cases (same week last year: {il[-1]['prev_ytd']})")
    return payload


# ------------------------------------------------------------------ IDPH

class GridParser(HTMLParser):
    """Collects the rows of IDPH's <table id="gridView">."""

    def __init__(self):
        super().__init__()
        self.in_grid = False
        self.depth = 0
        self.rows, self.row, self.cell = [], None, None

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            if self.in_grid:
                self.depth += 1
            elif dict(attrs).get("id") == "gridView":
                self.in_grid, self.depth = True, 1
        elif self.in_grid and tag == "tr":
            self.row = []
        elif self.in_grid and tag in ("td", "th"):
            self.cell = []

    def handle_endtag(self, tag):
        if not self.in_grid:
            return
        if tag == "table":
            self.depth -= 1
            if self.depth == 0:
                self.in_grid = False
        elif tag in ("td", "th") and self.cell is not None:
            self.row.append(" ".join("".join(self.cell).split()))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.rows.append(self.row)
            self.row = None

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def idph_year(year):
    page = get(IDPH_TABLE.format(year=year))
    parser = GridParser()
    parser.feed(page)
    rows = parser.rows
    if not rows or rows[0] != IDPH_COLUMNS:
        raise SourceChanged(f"IDPH {year}: table columns changed: {rows[:1]}")

    counties, total = [], None
    for r in rows[1:]:
        if len(r) != len(IDPH_COLUMNS):
            raise SourceChanged(f"IDPH {year}: unexpected row {r}")
        rec = dict(zip(IDPH_COLUMNS, [county_name(r[0])] + [int(x) for x in r[1:]]))
        if r[0].upper() == "TOTAL":
            total = rec
        else:
            counties.append(rec)
    if total is None:
        raise SourceChanged(f"IDPH {year}: no TOTAL row")

    # Guard against a half-loaded table: county rows must add up to TOTAL
    for col in IDPH_COLUMNS[1:]:
        if sum(c[col] for c in counties) != total[col]:
            raise SourceChanged(f"IDPH {year}: '{col}' rows do not sum to TOTAL")

    text = html.unescape(re.sub(r"<[^>]+>", " ", page))
    m = re.search(r"Last Updated\s+(\d{1,2})/(\d{1,2})/(\d{4})", text)
    updated = dt.date(int(m.group(3)), int(m.group(1)), int(m.group(2))) if m else None
    return counties, total, updated


def idph_rss_mosquito_weeks(year):
    """Positive mosquito batches per week (Sunday start) by collection date."""
    root = ET.fromstring(get(IDPH_RSS))
    title = root.findtext("channel/title") or ""
    if not title.startswith(str(year)):
        raise SourceChanged(f"IDPH RSS is for a different year: {title!r}")

    counts = {}
    for item in root.iter("item"):
        if (item.findtext("description") or "").strip().upper() != "MOSQUITO":
            continue
        # e.g. "18 Jun 2026 00:00:00 CDT": the date part is all we need
        day = dt.datetime.strptime(" ".join(item.findtext("pubDate").split()[:3]), "%d %b %Y").date()
        if day.year != year:
            continue
        start = day - dt.timedelta(days=(day.weekday() + 1) % 7)
        counts[start] = counts.get(start, 0) + 1

    if not counts:
        return []
    weeks, d = [], min(counts)
    while d <= max(counts):  # include zero weeks so the timeline is honest
        weeks.append({"week_start": d.isoformat(), "batches": counts.get(d, 0)})
        d += dt.timedelta(days=7)
    return weeks


def fetch_idph():
    print("IDPH: West Nile surveillance ...")
    this_year = dt.date.today().year
    years, latest_counties, updated = [], None, None

    for year in range(IDPH_FIRST_YEAR, this_year + 1):
        counties, total, upd = idph_year(year)
        years.append({
            "year": year,
            "horses": total["Horse"],
            "birds": total["American Crow"] + total["Blue Jay"] + total["Other Birds"],
            "other_mammals": total["Other Mammals"],
            "mosquito_batches": total["Mosquito Batches"],
        })
        latest_counties, updated = counties, upd or updated
        print(f"  {year}: {total['Mosquito Batches']} mosquito batches, "
              f"{total['Horse']} horses, {years[-1]['birds']} birds")

    year = years[-1]["year"]
    weekly = idph_rss_mosquito_weeks(year)
    rss_total = sum(w["batches"] for w in weekly)
    table_total = years[-1]["mosquito_batches"]
    if rss_total != table_total:
        # The weekly view only means something if it matches the official table.
        print(f"  ! RSS mosquito total {rss_total} != table total {table_total}; "
              "dropping the weekly timeline", file=sys.stderr)
        weekly = []

    source = {
        "name": "West Nile Virus Surveillance",
        "publisher": "Illinois Department of Public Health (IDPH)",
        "url": IDPH_TABLE.format(year=year),
        "home": IDPH_HOME,
        "license": "No license stated by IDPH; credit IDPH as the source",
        "updates": "As results come in during mosquito season",
        "updated": updated.isoformat() if updated else None,
    }
    fetched = dt.date.today().isoformat()
    first, last = years[0]["year"], year

    animal = {
        "theme": "West Nile virus",
        "measure": "Horses and wild birds that tested positive for West Nile virus in Illinois",
        "year": year,
        "years": [{k: y[k] for k in ("year", "horses", "birds", "other_mammals")} for y in years],
        "horse_counties": sorted(
            ({"county": c["County"], "horses": c["Horse"]} for c in latest_counties if c["Horse"]),
            key=lambda c: (-c["horses"], c["county"]),
        ),
        "source": source,
        "notes": [f"Years {first}-{last}. The current year may still change as late results come in."],
        "fetched": fetched,
    }

    environment = {
        "theme": "West Nile virus",
        "measure": "Batches of trapped mosquitoes that tested positive for West Nile virus in Illinois",
        "year": year,
        "years": [{"year": y["year"], "batches": y["mosquito_batches"]} for y in years],
        "weekly": weekly,
        "top_counties": [
            {"county": c["County"], "batches": c["Mosquito Batches"]}
            for c in sorted(latest_counties, key=lambda c: (-c["Mosquito Batches"], c["County"]))[:5]
            if c["Mosquito Batches"]
        ],
        "counties_with_positives": sum(1 for c in latest_counties if c["Mosquito Batches"]),
        "source": source,
        "notes": ["Weekly counts use the date each batch was collected, grouped into weeks starting Sunday."],
        "fetched": fetched,
    }
    return animal, environment


# -------------------------------------------------------------------- main

def main():
    try:
        human = fetch_human()
        animal, environment = fetch_idph()
    except (SourceChanged, OSError, ValueError, KeyError) as err:
        print(f"\nERROR: {err}\nNo files were changed.", file=sys.stderr)
        return 1

    # Write only after every source succeeded, so the three panels never
    # end up showing data from different runs.
    write_json("wnv-human.json", human)
    write_json("wnv-animal.json", animal)
    write_json("wnv-environment.json", environment)
    return 0


if __name__ == "__main__":
    sys.exit(main())
