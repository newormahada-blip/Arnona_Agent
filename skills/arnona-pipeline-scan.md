---
name: arnona-pipeline-scan
description: >
  סריקת כתובות ארנונה ירושלמיות לאיתור עסקים פעילים — ADDRESS-FIRST pipeline.
  השתמש בסקיל הזה בכל פעם שהמשתמש מבקש להריץ את צינור הארנונה, לסרוק כתובות מקובץ ארנונה,
  לאתר עסקים בכתובות מגורים, להמשיך סריקה מאינדקס קודם, לעדכן את GitHub עם הממצאים,
  או לטעון נתונים ל-Supabase ממקובץ ארנונה. הסקיל מריץ 6+ חיפושי Tavily לכל כתובת,
  בונה קובץ Excel בפורמט arnona-upload, מעלה ל-Supabase, ומעדכן את אינדקס ההמשך ב-GitHub.
  הפעל גם כשהמשתמש אומר "המשך סריקה", "הרץ את הפייפליין", "בדוק כתובות ארנונה".
compatibility:
  tools:
    - tavily_search (Tavily MCP)
    - tavily_extract (Tavily MCP)
    - bash_tool
  python_packages:
    - pandas
    - openpyxl
    - requests
  external:
    - GitHub repo: https://github.com/newormahada-blip/Arnona_Agent.git
    - Supabase (credentials in arnona-upload.md)
---

# Arnona Pipeline Scan — ADDRESS-FIRST

סריקה סדרתית של כתובות ארנונה, איתור עסקים פעילים, העלאה ל-Supabase ועדכון אינדקס ב-GitHub.

---

## עקרונות יסוד

- **סדרתי בלבד**: מעבדים כתובת אחת בכל פעם. לא מתחילים כתובת N+1 לפני שכתובת N הסתיימה עם ✅.
- **Tavily MCP בלבד**: משתמשים ב-`tavily_search` ו-`tavily_extract` מה-MCP connector. אין שימוש ב-Python Tavily client.
- **מינימום 6 חיפושים לכתובת**: לכל כתובת מריצים לפחות 6 שאילתות חיפוש.
- **כתובת מקורית תמיד**: בעמודת `כתובת` — תמיד הכתובת שנלקחה מקובץ הארנונה, לא כתובת מהאינטרנט.
- **עסקים פעילים בלבד**: עסק שנסגר / עבר כתובת / בלי סימן חיים מהשנתיים האחרונות — לא נכנס (ראה ג.3 בסקיל business-address-lookup).
- **לא עסקי שירות בבית הלקוח**: מובילים, מדבירים, ניקיון, אינסטלטורים, חשמלאים, הנדימן וכד' — לא נכנסים, אלא אם הלקוחות מגיעים לכתובת.
- **קישורים אמיתיים בלבד**: עד 5 קישורים לעסק, כל אחד אומת ב-`tavily_extract`. אין חובה למלא 5 — **אסור** להמציא קישור או להכניס קישור "למילוי". לפחות קישור אחד מאומת לכל עסק.
- **מה ההעלאה דוחה**: סקריפט ההעלאה לא מעלה עסק בלי קישור, עם קישור שאינו URL תקין, עם קישורים לדפי רשימה כלליים בלבד (`d.co.il/h-c…`, `easy.co.il/list/…`, דף קטגוריה של b144), או בכתובת שלא נמצאה בנתוני העירייה. דף רשימה לא מוכיח שהעסק נמצא בכתובת — צריך קישור לדף של העסק עצמו. (ב-77 אינדיקציות שנבדקו בשטח, אף אחת מסוג זה לא התבררה כנכונה.)
- **לא מוסיפים עסק שכבר קיים במערכת**: לפני שעסק נכנס לרשימה — בודקים מול `reports/agent_snapshot.json` (STEP 0b). עסק שכבר קיים (אותו שם באותה כתובת, גם אם נכתב אחרת: ", ירושלים", ״/", ד"ר, בע"מ) או עסק עם שם דומה באותו רחוב ומספר — **לא נכנס**.
- **סוג עסק מהרשימה הסגורה**: עוברים על רשימת הסוגים שב-snapshot ובוחרים את המתאים. רק אם אף סוג ברשימה לא מתאים — כותבים סוג חדש (ומדווחים עליו בסיכום).
- **כתובת בלי ", ירושלים"**: בעמודת `כתובת` כותבים רחוב ומספר בלבד, בדיוק כמו בקובץ הארנונה.
- **שכונה**: לא צריך למלא — האתר וסקריפט ההעלאה קובעים אותה לפי הרחוב (כולל תיקוני הרחובות שהעובדים הגדירו).

---

## STEP 0 — Setup

```bash
git clone https://github.com/newormahada-blip/Arnona_Agent.git /tmp/repo
pip install pandas openpyxl requests -q
# The arnona address list is not in the public repo: download it from the
# private bucket (the session's proxy injects the Supabase key — no key here).
python /tmp/repo/scripts/private_data.py pull scripts/data/arnona_data.xlsx
python -c "import zipfile; zipfile.ZipFile('/tmp/repo/skills/business-address-lookup.skill').extractall('/tmp/skill_lookup')"
cat /tmp/skill_lookup/business-address-lookup/SKILL.md
cat /tmp/repo/skills/arnona-upload.md
```

אם ההורדה נכשלת (401/403 — המפתח לא מוזן בסביבה): עצור ודווח. אל תמשיך בלי קובץ הכתובות.

קרא את שני הקבצים לפני שממשיכים.

---

## STEP 0b — מה כבר קיים במערכת (חובה)

הסוכן לא מגיע לבסיס הנתונים, לכן GitHub Actions שומר אחרי כל העלאה את `reports/agent_snapshot.json`:
העסקים שכבר במערכת ורשימת סוגי העסקים.

```python
import json, sys
sys.path.insert(0, "/tmp/repo/scripts")
from arnona_common import DuplicateIndex, tidy_address

snap = json.load(open("/tmp/repo/reports/agent_snapshot.json", encoding="utf-8"))
known = DuplicateIndex(snap["businesses"])      # עסקים שכבר במערכת
BUSINESS_TYPES = snap["business_types"]          # הרשימה הסגורה של סוגי עסקים
print(f"Snapshot {snap['generated_at']}: {len(snap['businesses'])} businesses, {len(BUSINESS_TYPES)} types")
skipped_existing = []   # עסקים שדולגו כי כבר קיימים
new_types = []          # סוגים חדשים שהסוכן הוסיף
```

אם הקובץ חסר — **עצור** ודווח (אל תסרוק בלי בדיקת כפילויות). אפשר ליצור אותו מחדש מ-GitHub: Actions → Upload Arnona Report → Run workflow.

---

## STEP 1 — טעינת אינדקס המשך מ-GitHub

```bash
N_RAW=$(cat /tmp/repo/reports/arnona_next_index.txt 2>/dev/null | tr -d '[:space:]')
if [[ "$N_RAW" =~ ^[0-9]+$ ]]; then
  N=$N_RAW
else
  N=0
  echo "⚠️ Index file missing or invalid — starting from 0"
fi
echo "Starting from index: $N"
```

---

## STEP 1b — אתחול מונה tokens

```python
MAX_TOKENS = 150_000
TOKEN_LIMIT_PCT = 0.70
tokens_used = 0
token_limit_reached = False

def estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4)

def check_token_budget(label: str = "") -> bool:
    if tokens_used >= MAX_TOKENS * TOKEN_LIMIT_PCT:
        print(f"⛔ Token usage {tokens_used}/{MAX_TOKENS} ({100*tokens_used/MAX_TOKENS:.1f}%) ≥ 70% {label} — stopping.")
        return True
    return False

print(f"Token budget initialized: max {MAX_TOKENS:,}, stop at {int(MAX_TOKENS * TOKEN_LIMIT_PCT):,}")
```

עצירה אוטומטית ב-70% מהתקציב — מבטיחה שיישאר מרווח לבנייה והעלאה.

---

## STEP 2 — טעינת כתובות מהאקסל

```python
import pandas as pd

df = pd.read_excel('/tmp/repo/scripts/data/arnona_data.xlsx')
addresses = list(dict.fromkeys(
    str(v).strip() for v in df.iloc[:, 0] if pd.notna(v)
))

if N >= len(addresses):
    N = 0
    print("⚠️ Index exceeded address list length — wrapping to 0")

print(f"Loaded {len(addresses)} addresses. Starting at index {N}.")
```

---

## STEP 3 — לולאת סריקה (סדרתית)

```
businesses_found = []
last_index = N - 1
MAX_RETRIES = 2

For each address starting at index N:
```

### לפני כל כתובת:
```python
if check_token_budget(f"before address {current_index}"):
    token_limit_reached = True
    break
```

### ביצוע הסריקה:

1. קרא את `business-address-lookup` SKILL.md (כבר נטען ב-STEP 0).
2. הרץ **לפחות 6 שאילתות Tavily** לכתובת הנוכחית, למשל:
   - `"{address}" רופא שיניים`
   - `"{address}" עורך דין`
   - `"{address}" קליניקה`
   - `"{address}" רואה חשבון`
   - `"{address}" עסק`
   - `site:d.co.il "{address}"`
3. לכל URL מבטיח — הרץ `tavily_extract` לאימות.
4. לכל עסק מאומת — **בדיקת פעילות** (ג.3 בסקיל): חפש `"{שם העסק}" ירושלים` ובדוק "נסגר לצמיתות" / "העסק סגור" / "עבר ל..." / סימן חיים מהשנתיים האחרונות. לא פעיל או ספק → לא נכנס.
5. **סינון שירות בבית הלקוח** (סעיף "עסקים שלא מדווחים" בסקיל) → לא נכנס.
6. **איסוף קישורים** (ב.4 בסקיל): עד 5 קישורים שונים ממקורות שונים, כל אחד חולץ ב-`tavily_extract` ומראה את העסק. אם נמצא רק אחד — רק אחד.

### ספירת tokens:
```python
tokens_used += estimate_tokens(address)
for query in queries_sent:
    tokens_used += estimate_tokens(query)
for result in results_received:
    tokens_used += estimate_tokens(str(result))
```

### אם אפס עסקים נמצאו:
- נסה שוב עד `MAX_RETRIES` פעמים עם שאילתות מנוסחות אחרת.
- ספור tokens לכל ניסיון חוזר.
- אם עדיין אפס — רשום ועבור לכתובת הבאה.

### בדיקה שהעסק לא קיים כבר (לפני כל הוספה):
```python
address = tidy_address(address)   # בלי ", ירושלים"
hit = known.check(business_name, address)
if hit:
    kind, existing = hit   # "same" = אותו עסק, "similar" = שם דומה באותה כתובת
    skipped_existing.append(f"{business_name} / {address} ~ {existing['name']} / {existing['address']}")
    # לא מוסיפים! עוברים לעסק הבא
else:
    known.add(business_name, address)   # כדי שלא ייכנס פעמיים באותה ריצה
    # → הוספה לרשימה (למטה)
```

### בחירת סוג העסק:
עבור על `BUSINESS_TYPES` ובחר את הסוג שמתאר את העסק (למשל פסיכיאטר → "מרפאה / רופא", עורך דין → "משרד עורכי דין", קוסמטיקאית → "קוסמטיקה ואיפור").
כתוב את הסוג **בדיוק** כפי שהוא ברשימה. רק אם אף סוג לא מתאים — כתוב סוג חדש קצר וכללי והוסף אותו ל-`new_types` (וגם ל-`BUSINESS_TYPES`, כדי שעסק דומה בהמשך הריצה יקבל אותו סוג).

### הוספה לרשימה (עסק מאומת, חדש בלבד):
```python
businesses_found.append({
    "שם העסק": business_name,
    "כתובת": address,          # ← תמיד מקובץ הארנונה!
    "סוג העסק": category,
    "דירוג": rating,           # "גבוה" רק בהתאמה מלאה של רחוב+מספר, אחרת "דרוש בדיקה" (ד. בסקיל)
    "links": verified_links,   # 1–5 קישורים מאומתים בלבד, בפורמט "URL (הכתובת בדף)"
    "פעילות": last_activity,   # למשל "ביקורת בגוגל 03/2026"
})
```

### אחרי כל כתובת:
```python
last_index = current_index

if check_token_budget(f"after address {current_index}"):
    token_limit_reached = True
    break
```

---

## STEP 4 — בניית /tmp/report.xlsx

### עמודות (Hebrew, exact order):

| עמודה | ערך |
|-------|-----|
| `שם העסק` | שם העסק |
| `סוג העסק` | קטגוריה |
| `כתובת` | כתובת מקובץ הארנונה |
| `דירוג אינדיקציה` | `גבוה` או `דרוש בדיקה` — לפי רמת ההתאמה |
| `כתובת תואמת (מהעירייה)` | זהה לעמודת `כתובת` |
| `שמות בעלי נכסים` | `—` |
| `מס' דירות` | `—` |
| `פירוט האינדיקציה` | `נמצא בחיפוש אינטרנט בכתובת מגורים ממרשימת הארנונה · פעילות אחרונה: ...` |
| `סיבת אי-אינדיקציה` | (ריק) |
| `קישור 1` | קישור מאומת (חובה) |
| `קישור 2`–`קישור 5` | קישורים מאומתים נוספים — רק אם נמצאו, אחרת ריק |

```python
import pandas as pd

if not businesses_found:
    print("No businesses found — skipping Excel build and upload.")
    # → go to STEP 6
else:
    rows = []
    for b in businesses_found:
        if not b["links"]:
            continue  # בלי קישור מאומת אחד לפחות — העסק לא נכנס
        links = (list(dict.fromkeys(b["links"])) + [""] * 5)[:5]
        rows.append({
            "שם העסק": b["שם העסק"],
            "סוג העסק": b["סוג העסק"],
            "כתובת": b["כתובת"],
            "דירוג אינדיקציה": b["דירוג"],
            "כתובת תואמת (מהעירייה)": b["כתובת"],
            "שמות בעלי נכסים": "—",
            "מס' דירות": "—",
            "פירוט האינדיקציה": "נמצא בחיפוש אינטרנט בכתובת מגורים ממרשימת הארנונה" + (f" · פעילות אחרונה: {b['פעילות']}" if b.get("פעילות") else ""),
            "סיבת אי-אינדיקציה": "",
            **{f"קישור {i + 1}": links[i] for i in range(5)},
        })

    df_out = pd.DataFrame(rows)
    df_out.to_excel("/tmp/report.xlsx", index=False)
    print(f"✅ /tmp/report.xlsx created with {len(rows)} rows.")
```

---

## STEP 5 — העלאה ל-Supabase

הרץ את הסקריפט שמוגדר ב-`/tmp/repo/skills/arnona-upload.md` על `/tmp/report.xlsx`.

- **הצלחה** → עדכן `reports/arnona_next_index.txt` ל-`last_index + 1` ודחוף ל-main:
  ```bash
  echo $((last_index + 1)) > /tmp/repo/reports/arnona_next_index.txt
  cd /tmp/repo && git add reports/arnona_next_index.txt && git commit -m "update index to $((last_index + 1))" && git push origin main
  ```
- **כישלון** → רשום שגיאה, **אל תעדכן את האינדקס** (כדי שהכתובות יחזרו בריצה הבאה).

---

## STEP 6 — סיכום סופי (עברית)

הצג סיכום הכולל:

- **כמה כתובות עובדו** — מאינדקס `N` עד `last_index`
- **כמה עסקים נמצאו** — שמות וכתובות
- **כמה עסקים דולגו כי כבר קיימים במערכת** — `skipped_existing`
- **סוגי עסקים חדשים שנוספו** — `new_types` (אמור להיות נדיר)
- **האם הופסק בגלל מגבלת tokens** (70%)
- **סה"כ tokens** — `{tokens_used:,} / {MAX_TOKENS:,} ({100*tokens_used/MAX_TOKENS:.1f}%)`
- **האם ההעלאה ל-Supabase הצליחה**
- **האם האינדקס עודכן ב-GitHub** (הערך החדש)

---

## טיפים לאיתור שגיאות

| בעיה | פתרון |
|------|-------|
| `arnona_next_index.txt` חסר | מתחיל מ-0 אוטומטית |
| אינדקס גדול מרשימת הכתובות | wrap ל-0 |
| Tavily MCP לא זמין | בדוק שה-connector מחובר ב-Claude.ai |
| העלאה ל-Supabase נכשלה | לא מעדכן אינדקס — אותן כתובות יחזרו בריצה הבאה |
| כתובת בלי עסקים אחרי retries | ממשיך לכתובת הבאה, לא מדלג על האינדקס |
