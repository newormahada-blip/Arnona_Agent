"""Shared helpers for the agent's upload path (the GitHub workflow
.github/workflows/upload-arnona.yml and scripts/upload_to_supabase*.py).

Mirrors the website's logic so an agent upload ends up the same as a browser
upload:
  * links: up to 5 columns "קישור 1".."קישור 5" -> link1..link5 (older reports
    with a single "מקור המידע (URL)" column -> link1). The site never read the
    old `link` column, which is why agent rows showed no links.
  * neighborhood: decided by the street (data/street_neighborhoods.json plus the
    employees' corrections in street_neighborhood_overrides), the report's
    column only as a fallback — same as src/lib/streetNeighborhoods.ts.
"""
import json
import re
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"

# ---------------------------------------------------------------- neighborhoods
_REG = json.loads((DATA / "jerusalem_neighborhoods.json").read_text(encoding="utf-8"))
_CANON = set(_REG["neighborhoods"])
_ALIASES = _REG["aliases"]
_CLEAR = set(_REG["clearValues"])


def normalize_neighborhood(raw):
    v = (raw or "").strip()
    if not v or v in _CLEAR:
        return None
    if v in _CANON:
        return v
    return _ALIASES.get(v)


# Same as streetKey() in src/lib/streetNeighborhoods.ts.
_KEY_PREFIXES = ["שכ ", "שכונת ", "דרך ", "רחוב ", "שדרות ", "שד ", "הרבנית ", "הרב ", "האדמור ", "רבי ", "ר "]
# Same as cleanAddress() in src/lib/geocode.ts.
_ADDR_PREFIXES = ["רחוב ", "רח' ", "שדרות ", "שד' ", "שד ", "סמטת ", "כיכר ", "גן ", "מעלה ", "מורד "]


def street_key(street):
    s = re.sub(r"[\"'`׳״’]", "", street or "").replace("-", " ")
    s = re.sub(r"\s+", " ", s).strip()
    s = re.sub(r"\s+סמ\s*\d+$", "", s).strip()
    for p in _KEY_PREFIXES:
        if s.startswith(p):
            s = s[len(p):]
    return " ".join(sorted(w for w in s.split(" ") if w))


def parse_address(address):
    """(street, house number or None) — same as cleanAddress + parseAddress in geocode.ts."""
    base = (address or "").split(",")[0].strip()
    for p in _ADDR_PREFIXES:
        if base.startswith(p):
            base = base[len(p):]
            break
    base = re.sub(r"\s+", " ", base).strip()
    base = re.sub(r"\s+(דירה|דיר|דר|יח'|יחידה|קומה)\s+\d+.*", "", base).strip()
    m = re.match(r"^(.*?\D)\s*(\d+)(?:\s*[א-ת]|\s*/\s*[\dא-ת]+)?(?:\s+.*)?$", base)
    if not m:
        return base.strip(), None
    return m.group(1).strip(), (None if m.group(2) == "0" else m.group(2))


class StreetTable:
    def __init__(self, overrides=None):
        t = json.loads((DATA / "street_neighborhoods.json").read_text(encoding="utf-8"))
        self.streets = t["streets"]
        self.houses = t.get("houses", {})
        for o in overrides or []:
            self.streets[o["street_key"]] = [o["neighborhood"]]
            self.houses.pop(o["street_key"], None)

    def _resolve(self, key):
        if key in self.streets:
            return key
        if len(key) < 3:
            return None
        words = key.split(" ")
        partial = [k for k in self.streets if all(w in k.split(" ") for w in words)]
        return partial[0] if len(partial) == 1 else None

    def neighborhood(self, address, file_value=None):
        """Neighborhood for an address: by street (and house number) first,
        the report's own value when it is one of the street's neighborhoods or
        the street is unknown. Returns (neighborhood or None, changed: bool)."""
        file_n = normalize_neighborhood(file_value)
        street, number = parse_address(address)
        key = self._resolve(street_key(street)) if street else None
        if not key:
            return file_n, False
        if number and self.houses.get(key, {}).get(number):
            chosen = self.houses[key][number]
        else:
            options = self.streets[key]
            chosen = file_n if file_n in options else options[0]
        return chosen, bool(file_n and file_n != chosen)


def fetch_overrides(supabase_url, headers):
    """Employees' street corrections. Missing table (migration not applied) -> none."""
    try:
        r = requests.get(f"{supabase_url}/rest/v1/street_neighborhood_overrides?select=street_key,neighborhood",
                         headers=headers, timeout=10)
        return r.json() if r.ok else []
    except requests.RequestException:
        return []


def has_column(supabase_url, headers, table, column):
    try:
        r = requests.get(f"{supabase_url}/rest/v1/{table}?select={column}&limit=1", headers=headers, timeout=10)
        return r.ok
    except requests.RequestException:
        return False


# ------------------------------------------------------------------------ links
LINK_COLUMNS = ["קישור 1", "קישור 2", "קישור 3", "קישור 4", "קישור 5",
                "קישור מקור 1", "קישור מקור 2", "קישור מקור 3", "קישור מקור 4", "קישור מקור 5"]
LEGACY_LINK_COLUMNS = ["מקור המידע (URL)", "מקור/URL", "מקור המידע", "קישור"]


def extract_links(get):
    """`get(header)` returns a cell's text or None. Returns up to 5 distinct links."""
    links = []
    for h in LINK_COLUMNS + LEGACY_LINK_COLUMNS:
        v = (get(h) or "").strip()
        if v and v not in links:
            links.append(v)
    return links[:5]


# ------------------------------------------------------------ evidence rules
# A row is not uploaded when its evidence can't show a business at the address.
# Checked against the 77 agent indications the surveyor already visited
# (12.2026): these rules drop 18 of them, and none was a real finding.
#   - no link at all
#   - a link that isn't a URL (e.g. spreadsheet XML that leaked into the cell)
#   - only directory list pages (all lawyers in Jerusalem, search results…),
#     which never show this business at this address
#   - the address isn't in the city's data ("לא נמצאה")
_URL = re.compile(r"^(https?://)?([a-z0-9-]+\.)+[a-z]{2,}(/\S*)?(\s+\([^()]*\))?$", re.IGNORECASE)
_LIST_PAGE = re.compile(
    r"d\.co\.il/h-c\d+"                       # d.co.il category listing
    r"|easy\.co\.il/list/"                    # easy search results
    r"|/recommended/?(\s|$)"                  # "recommended" listings
    r"|b144\.co\.il/(?!b144_sip/)[^/\s]+/[^/\s]+/?(\s|$)",  # b144 category/city page
    re.IGNORECASE)


def evidence_rejection(links, matched_address):
    """Why a row's evidence is too weak to upload, or None when it may go up."""
    if not links:
        return "אין קישור"
    if any(not _URL.match(link.strip()) for link in links):
        return "קישור לא תקין"
    if all(_LIST_PAGE.search(link) for link in links):
        return "רק קישור לדף רשימה כללי"
    if (matched_address or "").strip() == "לא נמצאה":
        return "הכתובת לא נמצאה בנתוני העירייה"
    return None


def split_weak_evidence(records):
    """(kept, rejected) — rejected rows carry a 'rejection' reason."""
    kept, rejected = [], []
    for r in records:
        why = evidence_rejection(r.get("links") or [], r.get("matched_address"))
        if why:
            rejected.append({**r, "rejection": why})
        else:
            kept.append(r)
    return kept, rejected


def link_fields(links, allow_extra=True):
    """link1..link5 for the DB row. Without the link4/link5 columns (migration
    not applied yet) only the first three are sent."""
    n = 5 if allow_extra else 3
    padded = (list(links) + [None] * 5)[:n]
    return {f"link{i + 1}": padded[i] for i in range(n)}


# -------------------------------------------------------------- duplicates
# Same as src/lib/businessKey.ts (and business_dedup_key() in the database):
# two businesses are the same when their name and street+house number match
# after dropping quotes, titles, "בע"מ" and ", ירושלים". Keep them in sync.
_CITY = re.compile(r"(^|[\s,])(ירושלים|jerusalem)\s*$", re.IGNORECASE)
_NAME_NOISE = {"בעמ", "בע", "מ", "דר", "עוד", "עו", "פרופ", "פרופסור", "רוח", "מר", "גב", "הרב", "ltd", "inc", "dr"}


def tidy_address(address):
    """The address as it should be stored: no ", ירושלים" at the end."""
    a = re.sub(r"\s+", " ", address or "").strip()
    for _ in range(2):
        if not _CITY.search(a):
            break
        a = re.sub(r"[\s,]+$", "", _CITY.sub("", a)).strip()
    return a


def address_key(address):
    street, number = parse_address(tidy_address(address))
    return f"{street_key(street)}|{number or ''}"


def name_words(name):
    s = re.sub(r"[\"'`׳״’]", "", (name or "").lower())
    s = re.sub(r"(?<=[^\W\d_])\.(?=[^\W\d_])", "", s)  # "ד.ר" = "דר"
    s = re.sub(r"[^\w]+|_", " ", s)
    return [w for w in s.split(" ") if w and w not in _NAME_NOISE]


def name_key(name):
    return " ".join(sorted(set(name_words(name))))


def business_key(name, address):
    return f"{name_key(name)}#{address_key(address)}"


def looks_like_same_business(a_name, a_address, b_name, b_address):
    """Same street+number and a very similar name (see businessKey.ts)."""
    ka = address_key(a_address)
    if ka.endswith("|") or ka != address_key(b_address):
        return False
    wa = [w for w in dict.fromkeys(name_words(a_name)) if len(w) > 1]
    wb = [w for w in dict.fromkeys(name_words(b_name)) if len(w) > 1]
    if not wa or not wb:
        return False
    shared = len(set(wa) & set(wb))
    if shared >= 2 or (shared == 1 and min(len(set(wa)), len(set(wb))) == 1):
        return True
    ja, jb = " ".join(wa), " ".join(wb)
    return len(ja) >= 4 and len(jb) >= 4 and (ja in jb or jb in ja)


class DuplicateIndex:
    """Existing businesses, to tell whether a new one is already known.
    `check(name, address)` -> None (new), or ("same"|"similar", existing row)."""

    def __init__(self, rows):
        self.keys = {}
        self.by_address = {}
        for r in rows:
            self.add(r.get("name") or "", r.get("address") or "", r)

    def add(self, name, address, row=None):
        row = row or {"name": name, "address": address}
        self.keys.setdefault(business_key(name, address), row)
        self.by_address.setdefault(address_key(address), []).append(row)

    def check(self, name, address):
        hit = self.keys.get(business_key(name, address))
        if hit:
            return "same", hit
        for r in self.by_address.get(address_key(address), []):
            if looks_like_same_business(name, address, r.get("name") or "", r.get("address") or ""):
                return "similar", r
        return None


def fetch_all(supabase_url, headers, table, select, order="id"):
    """Every row (Supabase returns at most 1,000 per request)."""
    rows, page = [], 1000
    while True:
        h = {k: v for k, v in headers.items() if k.lower() != "prefer"}
        h["Range"] = f"{len(rows)}-{len(rows) + page - 1}"
        r = requests.get(f"{supabase_url}/rest/v1/{table}?select={select}&order={order}", headers=h, timeout=30)
        r.raise_for_status()
        chunk = r.json()
        rows.extend(chunk)
        if len(chunk) < page:
            return rows


def split_duplicates(records, existing_rows):
    """(new records, skipped) — skipped is a list of (record, "same"|"similar", existing row).
    A business repeated inside the report itself is added once."""
    index = DuplicateIndex(existing_rows)
    new, skipped = [], []
    for r in records:
        hit = index.check(r["name"], r["address"] or "")
        if hit:
            skipped.append((r, hit[0], hit[1]))
            continue
        index.add(r["name"], r["address"] or "")
        new.append(r)
    for r, kind, ex in skipped:
        label = "duplicate" if kind == "same" else "probable duplicate"
        print(f"  skipped ({label}): {r['name']} / {r['address']}  ~  existing: {ex.get('name')} / {ex.get('address')}")
    return new, skipped
