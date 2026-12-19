"""Download 5 years of daily market data (Yahoo Finance chart API) and FRED series,
then write markets.json and fred.json (one record per line) for the terminal page.

usage: python3 fetch_data.py [--asof YYYY-MM-DD] [--out DIR] [--raw DIR]

By default the data stops at the last weekday before today (UTC), a day on which
every market in the list has closed. If any download fails, no file is written.
"""
import argparse, csv, io, json, math, os, sys, time, urllib.parse, urllib.request
from datetime import datetime, date, timedelta, timezone
from zoneinfo import ZoneInfo


def last_weekday_before(d):
    d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def utc_ts(d, hour=0, minute=0):
    return int(datetime(d.year, d.month, d.day, hour, minute, tzinfo=timezone.utc).timestamp())


def month_start(d, back):
    """First day of the month that is `back` months before the month of d."""
    m = d.year * 12 + d.month - 1 - back
    return date(m // 12, m % 12 + 1, 1)


ap = argparse.ArgumentParser(description="Download the market data of the terminal.")
ap.add_argument("--asof", type=date.fromisoformat,
                default=last_weekday_before(datetime.now(timezone.utc).date()),
                help="last session to keep, YYYY-MM-DD (default: last weekday before today, "
                     "UTC, i.e. %(default)s)")
ap.add_argument("--out", default=os.path.dirname(os.path.abspath(__file__)),
                help="folder for markets.json and fred.json (default: next to this script)")
ap.add_argument("--raw", help="also save the raw API responses in this folder")
ARGS = ap.parse_args()

ASOF = ARGS.asof
# five years of history plus a margin, so that a 5-year return has a starting close
START_DAY = date(ASOF.year - 5, ASOF.month, min(ASOF.day, 28)) - timedelta(days=18)
START = utc_ts(START_DAY)
END = utc_ts(ASOF + timedelta(days=1), 23, 59)
UA = {"User-Agent": "Mozilla/5.0"}

# id, yahoo symbol, display name, group
UNIVERSE = [
    ("SPX", "^GSPC", "S&P 500", "Indices"),
    ("NDX", "^NDX", "Nasdaq 100", "Indices"),
    ("DJI", "^DJI", "Dow Jones", "Indices"),
    ("SX5E", "^STOXX50E", "Euro Stoxx 50", "Indices"),
    ("CAC", "^FCHI", "CAC 40", "Indices"),
    ("DAX", "^GDAXI", "DAX", "Indices"),
    ("FTSE", "^FTSE", "FTSE 100", "Indices"),
    ("N225", "^N225", "Nikkei 225", "Indices"),
    ("HSI", "^HSI", "Hang Seng", "Indices"),
    ("VIX", "^VIX", "VIX", "Indices"),
    ("AAPL", "AAPL", "Apple", "Actions US"),
    ("MSFT", "MSFT", "Microsoft", "Actions US"),
    ("NVDA", "NVDA", "Nvidia", "Actions US"),
    ("AMZN", "AMZN", "Amazon", "Actions US"),
    ("GOOGL", "GOOGL", "Alphabet", "Actions US"),
    ("META", "META", "Meta Platforms", "Actions US"),
    ("TSLA", "TSLA", "Tesla", "Actions US"),
    ("JPM", "JPM", "JPMorgan Chase", "Actions US"),
    ("GS", "GS", "Goldman Sachs", "Actions US"),
    ("MC.PA", "MC.PA", "LVMH", "Actions Europe"),
    ("TTE.PA", "TTE.PA", "TotalEnergies", "Actions Europe"),
    ("AIR.PA", "AIR.PA", "Airbus", "Actions Europe"),
    ("BNP.PA", "BNP.PA", "BNP Paribas", "Actions Europe"),
    ("SAN.PA", "SAN.PA", "Sanofi", "Actions Europe"),
    ("OR.PA", "OR.PA", "L'Oréal", "Actions Europe"),
    ("ASML.AS", "ASML.AS", "ASML", "Actions Europe"),
    ("SAP.DE", "SAP.DE", "SAP", "Actions Europe"),
    ("EURUSD", "EURUSD=X", "Euro / dollar", "Changes"),
    ("GBPUSD", "GBPUSD=X", "Livre / dollar", "Changes"),
    ("USDJPY", "JPY=X", "Dollar / yen", "Changes"),
    ("EURCHF", "EURCHF=X", "Euro / franc suisse", "Changes"),
    ("DXY", "DX-Y.NYB", "Indice dollar", "Changes"),
    ("GOLD", "GC=F", "Or", "Matières premières"),
    ("SILVER", "SI=F", "Argent", "Matières premières"),
    ("WTI", "CL=F", "Pétrole WTI", "Matières premières"),
    ("BRENT", "BZ=F", "Pétrole Brent", "Matières premières"),
    ("COPPER", "HG=F", "Cuivre", "Matières premières"),
    ("NATGAS", "NG=F", "Gaz naturel US", "Matières premières"),
    ("BTC", "BTC-USD", "Bitcoin", "Crypto"),
    ("ETH", "ETH-USD", "Ether", "Crypto"),
]

# id, name, unit, months of extra history before the market window (None: same window).
# Monthly series need 12 more months for year-on-year changes; a margin is added.
FRED = [
    ("DGS1MO", "Treasury 1 mois", "%", None),
    ("DGS3MO", "Treasury 3 mois", "%", None),
    ("DGS6MO", "Treasury 6 mois", "%", None),
    ("DGS1", "Treasury 1 an", "%", None),
    ("DGS2", "Treasury 2 ans", "%", None),
    ("DGS3", "Treasury 3 ans", "%", None),
    ("DGS5", "Treasury 5 ans", "%", None),
    ("DGS7", "Treasury 7 ans", "%", None),
    ("DGS10", "Treasury 10 ans", "%", None),
    ("DGS20", "Treasury 20 ans", "%", None),
    ("DGS30", "Treasury 30 ans", "%", None),
    ("DFF", "Fed funds effectif", "%", None),
    ("ECBDFR", "Taux de dépôt BCE", "%", None),
    ("CPIAUCSL", "IPC États-Unis (indice)", "indice", 17),
    ("CP0000EZ19M086NEST", "IPCH zone euro (indice)", "indice", 17),
    ("UNRATE", "Chômage États-Unis", "%", 17),
    ("PAYEMS", "Emplois non agricoles US (milliers)", "milliers", 17),
    ("A191RL1Q225SBEA", "PIB réel US, t/t annualisé", "%", 34),
    ("T10YIE", "Point mort d'inflation 10 ans US", "%", None),
    ("BAMLH0A0HYM2", "Spread high yield US (OAS)", "%", None),
    ("IRLTLT01FRM156N", "Taux 10 ans France (mensuel)", "%", 34),
    ("IRLTLT01DEM156N", "Taux 10 ans Allemagne (mensuel)", "%", 34),
]


def get(url, raw_name):
    # FRED refuses browser-like user agents; Yahoo wants one.
    headers = {"User-Agent": "market-data-fetch/1.0"} if "stlouisfed" in url else UA
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=40) as r:
                body = r.read()
            if ARGS.raw:
                with open(os.path.join(ARGS.raw, raw_name), "wb") as f:
                    f.write(body)
            return body
        except Exception as e:  # noqa: BLE001
            print(f"  retry {attempt + 1} {raw_name}: {e}", file=sys.stderr)
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"failed: {url}")


def decimals(median):
    if median < 2:
        return 4
    if median < 20:
        return 3
    if median < 10000:
        return 2
    return 1


def rnd(x, d):
    return None if x is None or (isinstance(x, float) and math.isnan(x)) else round(float(x), d)


def fetch_yahoo(item):
    ident, sym, name, group = item
    url = ("https://query1.finance.yahoo.com/v8/finance/chart/" + urllib.parse.quote(sym, safe="")
           + f"?period1={START}&period2={END}&interval=1d&includePrePost=false")
    body = json.loads(get(url, "y_" + ident.replace(".", "_") + ".json"))
    res = body["chart"]["result"][0]
    meta = res["meta"]
    tz = ZoneInfo(meta.get("exchangeTimezoneName") or "UTC")
    q = res["indicators"]["quote"][0]
    rows = {}
    for i, ts in enumerate(res.get("timestamp") or []):
        c = q["close"][i]
        if c is None:
            continue
        dloc = datetime.fromtimestamp(ts, tz).date()
        if dloc > ASOF:
            continue
        o, h, l = q["open"][i], q["high"][i], q["low"][i]
        o = c if o is None else o
        h = max(x for x in (h, o, c) if x is not None)
        l = min(x for x in (l, o, c) if x is not None)
        v = q["volume"][i] or 0
        rows[dloc] = (o, h, l, c, v)       # a later duplicate wins
    days = sorted(rows)
    closes = sorted(rows[d][3] for d in days)
    dec = decimals(closes[len(closes) // 2])
    d0 = days[0]
    rec = {
        "id": ident, "sym": sym, "name": name, "group": group,
        "ccy": meta.get("currency") or "", "tz": meta.get("exchangeTimezoneName") or "",
        "dec": dec, "d0": d0.isoformat(),
        "d": [(d - d0).days for d in days],
        "o": [rnd(rows[d][0], dec) for d in days],
        "h": [rnd(rows[d][1], dec) for d in days],
        "l": [rnd(rows[d][2], dec) for d in days],
        "c": [rnd(rows[d][3], dec) for d in days],
        "v": [int(rows[d][4]) for d in days],
    }
    return rec


def fetch_fred(item):
    ident, name, unit, back = item
    start = START_DAY if back is None else month_start(START_DAY, back)
    url = f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={ident}&cosd={start.isoformat()}"
    text = get(url, "f_" + ident + ".csv").decode("utf-8")
    rd = csv.reader(io.StringIO(text))
    next(rd)
    pts = []
    for row in rd:
        if len(row) < 2 or row[1] in (".", ""):
            continue
        d = date.fromisoformat(row[0])
        if d > ASOF:
            continue
        pts.append((d, float(row[1])))
    d0 = pts[0][0]
    return {"id": ident, "name": name, "unit": unit, "d0": d0.isoformat(),
            "d": [(d - d0).days for d, _ in pts], "v": [round(v, 4) for _, v in pts]}


def write_lines(path, records, head):
    with open(path, "w", encoding="utf-8") as f:
        f.write("[\n")
        lines = [json.dumps(head, ensure_ascii=False, separators=(",", ":"))]
        lines += [json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in records]
        f.write(",\n".join(lines))
        f.write("\n]\n")


def main():
    print(f"as of {ASOF}, market window from {START_DAY}")
    if ARGS.raw:
        os.makedirs(ARGS.raw, exist_ok=True)
    markets, fred, failed = [], [], []
    for item in UNIVERSE:
        try:
            rec = fetch_yahoo(item)
            markets.append(rec)
            print(f"{rec['id']:8s} {len(rec['c']):5d} pts  {rec['d0']} -> last {rec['c'][-1]} {rec['ccy']}")
        except Exception as e:  # noqa: BLE001
            failed.append(item[0])
            print(f"FAILED {item[0]}: {e}", file=sys.stderr)
        time.sleep(0.4)
    for item in FRED:
        try:
            rec = fetch_fred(item)
            fred.append(rec)
            print(f"{rec['id']:20s} {len(rec['v']):5d} pts  last {rec['v'][-1]}")
        except Exception as e:  # noqa: BLE001
            failed.append(item[0])
            print(f"FAILED {item[0]}: {e}", file=sys.stderr)
        time.sleep(0.3)
    if failed:
        # the page expects every instrument, so a partial download must not replace the files
        sys.exit(f"failed: {', '.join(failed)}; nothing written")
    os.makedirs(ARGS.out, exist_ok=True)
    head = {"kind": "meta", "asof": ASOF.isoformat(),
            "fetched": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")}
    write_lines(os.path.join(ARGS.out, "markets.json"), markets, head)
    write_lines(os.path.join(ARGS.out, "fred.json"), fred, head)
    print(f"wrote {len(markets)} instruments and {len(fred)} series to {ARGS.out}")


if __name__ == "__main__":
    main()
