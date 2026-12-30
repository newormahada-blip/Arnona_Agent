'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertCircle, AlertTriangle, ArrowLeft, Check, Copy, FileSpreadsheet, Info, Pencil, Plus, Upload, X } from 'lucide-react'
import { AppShell } from '@/components/AppShell'
import { useRequireRole } from '@/lib/useRequireRole'
import type { Business, SurveyRound, UploadSession } from '@/lib/types'
import { mapSuspicionRatingToStatus } from '@/lib/types'
import { SOURCE_LABEL, SOURCE_TONE, type BusinessSource } from '@/lib/sources'
import { supabase, businessToDb, sessionToDb } from '@/lib/supabase'
import { normalizeNeighborhood, JERUSALEM_NEIGHBORHOODS } from '@/lib/neighborhoods'
import { useBusinessTypes } from '@/lib/businessTypes'
import { BusinessTypeField } from '@/components/BusinessTypeField'
import { useStreetTable, neighborhoodsForAddress, NO_MATCH } from '@/lib/streetNeighborhoods'
import type { NeighborhoodMatch, StreetTable } from '@/lib/streetNeighborhoods'
import { clearCache } from '@/lib/cache'
import { cleanAddress, type LocationMap } from '@/lib/geocode'
import { placementFor, neighborhoodOf } from '@/lib/placement'
import { fetchAllRows } from '@/lib/fetchAll'
import { fetchRounds, createRound, assignToRound, roundLabel } from '@/lib/surveyRounds'
import type { GeocodeQueue } from '@/lib/geocodeQueue'
import { fetchLocations, createLocationQueue } from '@/lib/locations'
import { parseExcelFile, ParseCancelled } from '@/lib/excel/parseInWorker'
import type { ParsedSheet } from '@/lib/excel/parseSheet'
import { insertInBatches, BatchInsertError } from '@/lib/batchInsert'
import { businessKey, addressKey, looksLikeSameBusiness, tidyAddress } from '@/lib/businessKey'
import { Card, Badge, Button, Input, Select, Spinner, Toggle, SuccessCheck, AnimatedNumber } from '@/components/ui'
import { FIELD_DEFS, RATING_OPTIONS, type TargetField } from '@/lib/uploadFormat'
import { splitLink, siteAddressMismatch } from '@/lib/links'
import { ExcelFormatGuide, FORMAT_GUIDE_ID } from '@/components/ExcelFormatGuide'
import type { BadgeTone } from '@/components/ui'

// Alphabetical for the manual-entry picker — the registry itself is ordered
// geographically (by city area), which is not useful for typing/searching.
const SORTED_NEIGHBORHOODS = [...JERUSALEM_NEIGHBORHOODS].sort((a, b) => a.localeCompare(b, 'he'))

type Step = 'upload' | 'mapping' | 'validate' | 'done'
type Mode = 'file' | 'manual'
// Where the uploaded businesses came from. A file is the agent's report unless
// it came from the business promotion department or the companies registrar; a
// manual entry is a city employee's unless it came from one of those two.
type FileSource = Extract<BusinessSource, 'excel' | 'promotion' | 'registrar'>
type ManualSource = Extract<BusinessSource, 'manual' | 'promotion' | 'registrar'>
const FILE_SOURCES: FileSource[] = ['excel', 'promotion', 'registrar']
const MANUAL_SOURCES: ManualSource[] = ['manual', 'promotion', 'registrar']

// Fields shown in the manual-entry form — same set as FIELD_DEFS minus
// noSuspicionReason, which the manual flow doesn't collect.
const MANUAL_FIELD_DEFS = FIELD_DEFS.filter(fd => fd.key !== 'noSuspicionReason')

const EMPTY_MAPPING: Record<TargetField, string> = {
  name: '', address: '', neighborhood: '', type: '', suspicionRating: '', suspicionDetail: '',
  noSuspicionReason: '', matchedAddress: '', unitCount: '', link1: '', link2: '', link3: '', link4: '', link5: '',
}

// Manual entries default to the highest rating rather than the file flow's
// "needs review" fallback — an employee filling this in has already looked.
const EMPTY_MANUAL: Record<TargetField, string> = { ...EMPTY_MAPPING, suspicionRating: 'גבוה' }

const RATING_TONE: Record<string, BadgeTone> = { 'גבוה': 'high', 'בינוני': 'mid', 'לא חשוד': 'clear' }

/** `row` is the Excel row number; 0 for a problem with the whole file. */
interface RowIssue { row: number; kind: 'error' | 'warning'; title: string; detail: string; file: string }
/** A file picked for upload, parsed in the background (see parseInWorker). */
interface LoadedFile { key: string; file: File; status: 'parsing' | 'ready' | 'error'; error?: string; sheet?: ParsedSheet }
/** One file's share of the upload — saved as its own upload session. */
/** Not the same name+address, but very likely the same business (same street
 *  and house number, similar name). Skipped unless the employee adds it anyway. */
interface Suspect { business: Business; existing: { name: string; address: string }; include: boolean }
interface FilePlan { fileName: string; sessionId: string; parsedCount: number; toAdd: Business[]; duplicates: number; suspects: Suspect[] }
interface ValidationResult { files: FilePlan[]; toAdd: Business[]; duplicates: number; issues: RowIssue[]; today: string }

/** Rows of a file that won't be added: duplicates and the suspects left out. */
const skippedOf = (p: FilePlan) => p.duplicates + p.suspects.filter(s => !s.include).length
interface DoneSummary { added: number; skipped: number; assigned: number; assignedRound: number | null; fileName: string; files: { fileName: string; added: number; skipped: number }[] }
interface SaveProgress { saved: number; total: number }

// Locating the new addresses on the map, shown on the "done" card. Each
// address is looked up once and stored for everyone (table address_locations);
// the upload itself never waits for this.
interface AddressGroup { key: string; address: string; neighborhood: string; near: { lat: number; lon: number } | null; names: string[] }
interface LocationIssue { key: string; address: string; names: string[]; km?: number }
interface LocationReport {
  phase: 'checking' | 'running' | 'done' | 'interrupted' | 'error'
  /** Unique addresses in this upload. */
  total: number
  /** Addresses that needed a lookup (not already stored). */
  lookups: number
  /** Lookups finished so far. */
  done: number
  /** Addresses drawn on the map (at any precision). */
  placed: number
  /** Street not found: drawn at the center of the record's neighborhood. */
  neighborhoodOnly: LocationIssue[]
  /** Found, but far from the record's neighborhood — possibly a same-named street elsewhere. */
  suspicious: LocationIssue[]
  /** Street not found and no usable neighborhood: not on the map at all. */
  notFound: LocationIssue[]
  /** Lookups left undone (rate limiting), finished later by the map. */
  remaining: number
}

const MAX_LISTED_ISSUES = 8
const GUIDE_CLOSED_KEY = 'upload_format_guide_closed'

function IssueList({ one, many, hint, issues }: { one: string; many: string; hint: string; issues: LocationIssue[] }) {
  return (
    <div className="mt-3 p-2.5 px-3.5 bg-mid/[0.06] border border-mid/25 rounded-[9px] text-start">
      <div className="flex items-center gap-2 text-[13px] font-bold text-[#7c3a12]">
        <AlertTriangle size={15} className="text-mid shrink-0" strokeWidth={2} />
        <span>{issues.length === 1 ? one : <><span className="num">{issues.length}</span> {many}</>}</span>
      </div>
      <p className="text-[12px] text-[#7c3a12] mt-0.5">{hint}</p>
      <ul className="mt-1.5 flex flex-col gap-1 text-[12.5px] text-charcoal">
        {issues.slice(0, MAX_LISTED_ISSUES).map(i => (
          <li key={i.key} className="flex items-baseline justify-between gap-3">
            <span>
              <span className="font-semibold text-ink">{i.address}</span>
              <span className="text-graphite"> · {i.names.slice(0, 2).join(', ')}{i.names.length > 2 ? ` ועוד ${i.names.length - 2}` : ''}</span>
              {i.km !== undefined && <span className="text-graphite"> · <span className="num">{i.km.toFixed(1)}</span> ק״מ מהשכונה</span>}
            </span>
            <Link href={`/map?fix=${encodeURIComponent(i.key)}`} className="shrink-0 text-[12px] font-semibold text-brand hover:text-brand-deep">קביעת מיקום ←</Link>
          </li>
        ))}
        {issues.length > MAX_LISTED_ISSUES && <li className="text-graphite">ועוד {issues.length - MAX_LISTED_ISSUES}…</li>}
      </ul>
    </div>
  )
}

function LocationBlock({ report }: { report: LocationReport }) {
  const pct = report.lookups > 0 ? Math.round((report.done / report.lookups) * 100) : 0
  const allGood = report.phase === 'done' && report.notFound.length === 0 && report.neighborhoodOnly.length === 0 && report.suspicious.length === 0
  return (
    <div className="w-full max-w-md mt-2 text-start">
      {report.phase === 'checking' && (
        <p className="text-[13px] text-graphite text-center">בודק מיקומי כתובות…</p>
      )}
      {report.phase === 'running' && (
        <div>
          <p className="text-[13px] text-charcoal text-center">
            מאתר מיקומי כתובות במפה… <span className="num font-bold text-ink">{report.done}/{report.lookups}</span>
          </p>
          <div className="h-1.5 bg-[#eef1f5] rounded-full overflow-hidden mt-2">
            <span className="block h-full bg-brand transition-[width] duration-500 ease-out" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-[11.5px] text-subtle text-center mt-1.5">אפשר לעבור לדף אחר — מה שלא הסתיים יושלם אוטומטית בפתיחת המפה.</p>
        </div>
      )}
      {(report.phase === 'done' || report.phase === 'interrupted') && (
        <p className="text-[13px] text-charcoal text-center">
          <span className="num font-bold text-ink">{report.placed}</span> מתוך <span className="num font-bold text-ink">{report.total}</span> כתובות מוקמו במפה
          {allGood && ' ✓'}
        </p>
      )}
      {report.phase === 'interrupted' && (
        <p className="text-[12px] text-graphite text-center mt-1">
          {report.remaining === 1 ? 'כתובת אחת עדיין ממתינה' : <><span className="num font-semibold">{report.remaining}</span> כתובות עדיין ממתינות</>} לאיתור (שירות המפות הגביל את קצב הבקשות). השאר יושלם אוטומטית בפתיחת המפה.
        </p>
      )}
      {report.phase === 'error' && (
        <p className="text-[12.5px] text-graphite text-center">לא ניתן היה לבדוק את מיקומי הכתובות כרגע. המפה תשלים אותם אוטומטית.</p>
      )}
      {report.suspicious.length > 0 && (
        <IssueList
          one="כתובת אחת רחוקה מהשכונה הרשומה"
          many="כתובות רחוקות מהשכונה הרשומה"
          hint="הכתובת זוהתה במקום שרחוק ממרכז השכונה שרשומה בנכס — ייתכן רחוב באותו שם בחלק אחר של העיר. כדאי לאמת."
          issues={report.suspicious}
        />
      )}
      {report.neighborhoodOnly.length > 0 && (
        <IssueList
          one="כתובת אחת הוצגה במרכז השכונה בלבד"
          many="כתובות הוצגו במרכז השכונה בלבד"
          hint="הרחוב לא זוהה במפה, ולכן הנקודה מסמנת את השכונה הרשומה ולא את הבניין."
          issues={report.neighborhoodOnly}
        />
      )}
      {report.notFound.length > 0 && (
        <IssueList
          one="כתובת אחת לא הוצגה במפה"
          many="כתובות לא הוצגו במפה"
          hint="הכתובת לא זוהתה ואין שכונה רשומה לנכס. אפשר לקבוע מיקום ידנית, או לתקן את הכתובת או את השכונה בדף כלל הנתונים."
          issues={report.notFound}
        />
      )}
    </div>
  )
}

function summarizeLocations(
  phase: LocationReport['phase'], groups: Map<string, AddressGroup>, entries: LocationMap,
  lookups: number, done: number,
): LocationReport {
  const report: LocationReport = {
    phase, total: groups.size, lookups, done, placed: 0, neighborhoodOnly: [], suspicious: [], notFound: [], remaining: 0,
  }
  for (const g of groups.values()) {
    const placement = placementFor({ address: g.address, neighborhood: g.neighborhood }, entries)
    const issue = { key: g.key, address: g.address, names: g.names }
    if (placement.state === 'pending') { report.remaining++; continue }
    if (placement.state === 'missing') { report.notFound.push(issue); continue }
    report.placed++
    if (placement.kind === 'neighborhood') report.neighborhoodOnly.push(issue)
    else if (placement.suspiciousKm !== null) report.suspicious.push({ ...issue, km: placement.suspiciousKm })
  }
  return report
}

const isExcelFile = (f: File) => /\.xlsx?$/i.test(f.name)
const formatMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1)

/** Every header that appears in any of the files, in first-seen order. */
function unionHeaders(files: LoadedFile[]): string[] {
  const seen = new Set<string>()
  for (const f of files) for (const h of f.sheet?.headers ?? []) if (h) seen.add(h)
  return [...seen]
}

/** Required fields whose mapped column this file doesn't have. */
function missingRequired(sheet: ParsedSheet, mapping: Record<TargetField, string>): string[] {
  return FIELD_DEFS.filter(fd => fd.required && mapping[fd.key] && !sheet.headers.includes(mapping[fd.key])).map(fd => mapping[fd.key])
}

function autoMatch(headers: string[], hint: string): string {
  const exact = headers.find(h => h === hint)
  if (exact) return exact
  return headers.find(h => h.includes(hint)) ?? ''
}

function getCol(row: string[], headers: string[], header: string): string {
  if (!header) return ''
  const idx = headers.indexOf(header)
  return idx >= 0 ? String(row[idx] ?? '').trim() : ''
}

function buildBusinesses(
  sheet: ParsedSheet, file: string, mapping: Record<TargetField, string>,
  sessionId: string, today: string, source: FileSource, streetTable: StreetTable | null,
): { businesses: Business[]; issues: RowIssue[] } {
  const businesses: Business[] = []
  const issues: RowIssue[] = []
  const { headers } = sheet
  let seq = 0

  const missing = missingRequired(sheet, mapping)
  if (missing.length > 0) {
    issues.push({
      row: 0, file, kind: 'error', title: 'עמודת חובה חסרה בקובץ',
      detail: `אין בקובץ עמודה ${missing.map(m => `"${m}"`).join(', ')} — הקובץ לא ייובא`,
    })
    return { businesses, issues }
  }

  sheet.rows.forEach((row, i) => {
    const excelRow = sheet.rowNumbers[i]

    const name = getCol(row, headers, mapping.name)
    // Stored without ", ירושלים" at the end, so the same address is written one way.
    const address = tidyAddress(getCol(row, headers, mapping.address))
    if (!name || !address) {
      issues.push({
        row: excelRow,
        file,
        kind: 'error',
        title: !name ? 'שם עסק חסר' : 'כתובת חסרה',
        detail: !name ? `שורה ${excelRow} — ללא שם עסק, לא ניתן לייבא` : `"${name}" — ללא כתובת, לא ניתן לייבא`,
      })
      return
    }

    // The street decides the neighborhood (with the employees' street
    // corrections applied); the file's column is only a fallback for streets
    // the table doesn't know, or to pick between a street's neighborhoods.
    const rawNeighborhood = getCol(row, headers, mapping.neighborhood)
    const fileNeighborhood = normalizeNeighborhood(rawNeighborhood) ?? ''
    const byStreet = streetTable ? neighborhoodsForAddress(streetTable, address) : NO_MATCH
    const streetSure = byStreet.match !== 'close' && byStreet.options.length > 0
    const neighborhood = !streetSure
      ? fileNeighborhood
      : byStreet.options.length === 1 ? byStreet.options[0]
      : byStreet.options.includes(fileNeighborhood) ? fileNeighborhood : byStreet.options[0]
    if (streetSure && fileNeighborhood && fileNeighborhood !== neighborhood) {
      issues.push({ row: excelRow, file, kind: 'warning', title: 'שכונה עודכנה לפי הרחוב', detail: `"${name}" — בקובץ "${fileNeighborhood}", לפי הרחוב ${byStreet.street}: "${neighborhood}"` })
    }
    if (rawNeighborhood && !neighborhood) {
      issues.push({ row: excelRow, file, kind: 'warning', title: 'שכונה לא מזוהה', detail: `"${name}" — "${rawNeighborhood}" לא זוהתה, הנכס יישמר ללא שכונה` })
    }

    const links = [mapping.link1, mapping.link2, mapping.link3, mapping.link4, mapping.link5].map(col => getCol(row, headers, col))
    links.forEach((raw, li) => {
      if (raw && !splitLink(raw).url) {
        issues.push({ row: excelRow, file, kind: 'warning', title: 'קישור לא תקין', detail: `"${name}" — בקישור ${li + 1} אין כתובת אינטרנט (https://…)` })
      }
    })

    const rawRating = getCol(row, headers, mapping.suspicionRating)
    const rating = rawRating || 'דרוש בדיקה'
    const mismatched = links.map(splitLink).find(l => l.siteAddress && siteAddressMismatch(l.siteAddress, address))
    if (rating === 'גבוה' && mismatched) {
      issues.push({ row: excelRow, file, kind: 'warning', title: 'כתובת בקישור שונה', detail: `"${name}" — דורג "גבוה", אבל בקישור כתוב "${mismatched.siteAddress}" ולא "${address}". כדאי לבדוק` })
    }
    if (!rawRating) {
      issues.push({ row: excelRow, file, kind: 'warning', title: 'דירוג אינדיקציה חסר', detail: `"${name}" — יוגדר כ"דרוש בדיקה"` })
    }

    businesses.push({
      id: `${sessionId}-${seq++}`,
      name,
      type: getCol(row, headers, mapping.type),
      address,
      neighborhood,
      matchedAddress: getCol(row, headers, mapping.matchedAddress),
      unitCount: getCol(row, headers, mapping.unitCount),
      suspicionRating: rating,
      suspicionDetail: getCol(row, headers, mapping.suspicionDetail),
      noSuspicionReason: getCol(row, headers, mapping.noSuspicionReason),
      link1: links[0],
      link2: links[1],
      link3: links[2],
      link4: links[3],
      link5: links[4],
      arnonaStatus: mapSuspicionRatingToStatus(rating),
      uploadDate: today,
      uploadSessionId: sessionId,
      sentToInspector: null,
      surveyRound: null,
      surveyResultDetail: null,
      source,
    })
  })

  return { businesses, issues }
}

const FILE_STEPS: { key: Step; label: string }[] = [
  { key: 'upload', label: 'העלאת קובץ' },
  { key: 'mapping', label: 'מיפוי עמודות' },
  { key: 'validate', label: 'אימות ואישור' },
]

const MANUAL_STEPS: { key: Step; label: string }[] = [
  { key: 'upload', label: 'פרטי העסק' },
  { key: 'validate', label: 'אישור והוספה' },
]

function WizardStepper({ step, steps }: { step: Step; steps: { key: Step; label: string }[] }) {
  const idx = step === 'done' ? steps.length : steps.findIndex(s => s.key === step)
  return (
    <div className="flex items-center max-w-2xl">
      {steps.map((s, i) => (
        <div key={s.key} className={`flex items-center ${i < steps.length - 1 ? 'flex-1' : ''}`}>
          <div className="flex items-center gap-2.5 shrink-0">
            <span className={`w-7 h-7 rounded-full flex items-center justify-center text-[13px] font-bold shrink-0 ${
              i < idx ? 'bg-clear text-white' : i === idx ? 'bg-brand text-white' : 'border-[1.5px] border-hairline text-subtle'
            }`}>
              {i < idx ? <Check size={14} strokeWidth={3.2} /> : <span className="num">{i + 1}</span>}
            </span>
            <span className={`text-[13.5px] whitespace-nowrap ${i === idx ? 'font-bold text-ink' : i < idx ? 'font-semibold text-clear' : 'text-subtle'}`}>
              {s.label}
            </span>
          </div>
          {i < steps.length - 1 && <div className={`flex-1 h-0.5 mx-3.5 ${i < idx ? 'bg-clear' : 'bg-hairline'}`} />}
        </div>
      ))}
    </div>
  )
}

// Which street the address was matched to, so the employee can check the
// neighborhood was filled in from the street they meant. A close-spelling
// match is a guess and is flagged as one; if the employee already picked a
// neighborhood that differs from the street's, offer to switch to it.
const NO_STREET = '\u0000no-street'

function StreetMatchLine({ address, match, ready, neighborhood, onApply }: {
  address: string
  match: NeighborhoodMatch
  ready: boolean
  neighborhood: string
  onApply: (neighborhood: string) => void
}) {
  if (!ready || !/\S{2,}/.test(address)) return null
  if (!match.street) {
    return <p className="mt-1.5 text-[12px] text-subtle">הרחוב לא זוהה ברשימת הרחובות — בחרו שכונה ידנית.</p>
  }
  const guess = match.match === 'close'
  const single = match.options.length === 1 ? match.options[0] : null
  return (
    <p className={`mt-1.5 text-[12px] flex items-center gap-1.5 flex-wrap ${guess ? 'text-mid' : 'text-charcoal'}`}>
      <span>
        זוהה רחוב{guess ? ' (התאמה משוערת)' : ''}: <strong className="font-semibold text-ink">{match.street}</strong>
        {single ? <> ← {single}</> : <> ← עובר בכמה שכונות: {match.options.join(' / ')}</>}
      </span>
      {guess && <span>· לא נכון? בחרו שכונה ידנית</span>}
      {single && neighborhood && neighborhood !== single && (
        <button type="button" onClick={() => onApply(single)} className="font-semibold text-brand hover:text-brand-deep">
          עדכן לפי הרחוב
        </button>
      )}
    </p>
  )
}

// Neighborhood picker over the closed list. Typing filters the list; a value
// that isn't on it is dropped on blur (it used to be saved as an empty
// neighborhood without telling anyone). `streetOptions` are the neighborhoods
// the typed address's street belongs to: one → it was filled in for you; several
// → they're offered first.
function NeighborhoodField({ value, onChange, streetOptions, autoFilled }: {
  value: string
  onChange: (v: string) => void
  streetOptions: string[]
  /** The value was filled in from the street (not picked by hand). */
  autoFilled: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState<string | null>(null)
  const text = query ?? value
  const options = useMemo(() => {
    const q = (query ?? '').trim()
    const rest = SORTED_NEIGHBORHOODS.filter(n => !streetOptions.includes(n))
    const all = [...streetOptions, ...rest]
    return q ? all.filter(n => n.includes(q)) : all
  }, [query, streetOptions])

  return (
    <div className="relative">
      <Input
        value={text}
        onChange={e => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => {
          setOpen(false)
          if (query !== null) {
            const exact = SORTED_NEIGHBORHOODS.find(n => n === query.trim())
            onChange(exact ?? (query.trim() ? value : ''))
            setQuery(null)
          }
        }, 120)}
        placeholder="הקלידו או בחרו שכונה"
        className="w-full"
        autoComplete="off"
      />
      {open && options.length > 0 && (
        <div className="absolute z-20 top-full inset-x-0 mt-1 max-h-56 overflow-auto rounded-lg border border-hairline bg-surface shadow-[0_8px_24px_rgba(15,26,40,0.14)]">
          {options.map((n, i) => (
            <button
              key={n}
              type="button"
              onMouseDown={e => { e.preventDefault(); onChange(n); setQuery(null); setOpen(false) }}
              className={`block w-full text-start px-3.5 py-2 text-[13.5px] text-ink hover:bg-canvas ${streetOptions.length > 1 && i === streetOptions.length - 1 ? 'border-b border-hairline' : ''}`}
            >
              {n}
              {streetOptions.includes(n) && <span className="ms-2 text-[11.5px] text-brand">לפי הרחוב</span>}
            </button>
          ))}
        </div>
      )}
      {autoFilled && value && streetOptions.length === 1 && value === streetOptions[0] && (
        <p className="mt-1.5 text-[12px] text-clear">מולא אוטומטית לפי הרחוב · אפשר לשנות</p>
      )}
      {streetOptions.length > 1 && (
        <div className="mt-1.5 flex items-center gap-1.5 flex-wrap text-[12px] text-charcoal">
          <span>הרחוב עובר בכמה שכונות:</span>
          {streetOptions.map(n => (
            <button
              key={n}
              type="button"
              onClick={() => onChange(n)}
              className={`px-2 py-0.5 rounded-md font-semibold ${value === n ? 'bg-brand text-white' : 'bg-brand/[0.08] text-brand hover:bg-brand/[0.14]'}`}
            >
              {n}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export default function UploadPage() {
  const ready = useRequireRole(['employee'])
  const { types: businessTypes } = useBusinessTypes()
  const fileRef = useRef<HTMLInputElement>(null)

  const [mode, setMode] = useState<Mode>('file')
  const [step, setStep] = useState<Step>('upload')
  const [files, setFilesState] = useState<LoadedFile[]>([])
  // The file list as of the latest change, for code that runs after awaits
  // (where `files` would be the value from before them).
  const filesRef = useRef<LoadedFile[]>([])
  function setFiles(update: (prev: LoadedFile[]) => LoadedFile[]) {
    filesRef.current = update(filesRef.current)
    setFilesState(filesRef.current)
  }
  // One per file still waiting to be read or being read; aborting it (the
  // employee removed the file) stops its worker.
  const parseControllersRef = useRef<Map<string, AbortController>>(new Map())
  const fileSeqRef = useRef(0)
  const [parseError, setParseError] = useState('')
  // The format guide starts open; closing it is remembered on this device.
  // (Read on first render: the page renders nothing until the role check
  // passes in the browser, so this can't cause a hydration mismatch.)
  const [guideOpen, setGuideOpen] = useState(() => {
    try { return typeof window === 'undefined' || !localStorage.getItem(GUIDE_CLOSED_KEY) } catch { return true }
  })
  function toggleGuide(open: boolean) {
    setGuideOpen(open)
    try {
      if (open) localStorage.removeItem(GUIDE_CLOSED_KEY)
      else localStorage.setItem(GUIDE_CLOSED_KEY, '1')
    } catch { /* ignore */ }
  }
  function showGuide() {
    setGuideOpen(true)
    requestAnimationFrame(() => document.getElementById(FORMAT_GUIDE_ID)?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }
  const [mapping, setMapping] = useState<Record<TargetField, string>>(EMPTY_MAPPING)
  const [manual, setManual] = useState<Record<TargetField, string>>(EMPTY_MANUAL)
  const [fileSource, setFileSource] = useState<FileSource>('excel')
  const [manualSource, setManualSource] = useState<ManualSource>('manual')
  // The neighborhood follows the typed street. A neighborhood the employee
  // picks by hand holds only for the street it was picked for — this is that
  // street (or NO_STREET if none was recognized); typing a different street
  // fills the neighborhood in again.
  const [pickedForStreet, setPickedForStreet] = useState<string | null>(null)
  const streetTable = useStreetTable()
  const streetMatch = useMemo(
    () => (streetTable && manual.address.trim() ? neighborhoodsForAddress(streetTable, manual.address) : NO_MATCH),
    [streetTable, manual.address]
  )

  function onManualAddressChange(address: string) {
    if (!streetTable) { setManual(m => ({ ...m, address })); return }
    const { options, street } = neighborhoodsForAddress(streetTable, address)
    // A hand-picked neighborhood stands while the street is the same one.
    if (pickedForStreet !== null && (street ?? NO_STREET) === pickedForStreet) {
      setManual(m => ({ ...m, address }))
      return
    }
    if (pickedForStreet !== null) setPickedForStreet(null)
    setManual(m => {
      const next = { ...m, address }
      // One neighborhood → fill it in; several → clear a pick that isn't one
      // of them, and let the field offer them.
      if (options.length === 1) next.neighborhood = options[0]
      else if (!options.includes(m.neighborhood)) next.neighborhood = ''
      return next
    })
  }
  const [checking, setChecking] = useState(false)
  const [validation, setValidation] = useState<ValidationResult | null>(null)
  const [autoAssign, setAutoAssign] = useState(false)
  // Rounds still being planned; the automatic assignment puts the new high-rated
  // properties in the chosen one ('new' opens a new round).
  const [planningRounds, setPlanningRounds] = useState<SurveyRound[]>([])
  const [assignRound, setAssignRound] = useState<string>('new')
  useEffect(() => {
    fetchRounds().then(list => {
      const planning = list.filter(r => r.status === 'planning')
      setPlanningRounds(planning)
      if (planning[0]) setAssignRound(String(planning[0].number))
    })
  }, [])
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [progress, setProgress] = useState<SaveProgress | null>(null)
  // Rows of each file (by session id) already saved in the current upload —
  // resuming after an error continues from there.
  const savedRowsRef = useRef<Map<string, number>>(new Map())
  const [doneSummary, setDoneSummary] = useState<DoneSummary | null>(null)
  const [locationReport, setLocationReport] = useState<LocationReport | null>(null)
  const locationQueueRef = useRef<GeocodeQueue | null>(null)

  // Stop looking up locations if the employee leaves the page — what's
  // finished is saved, and the map completes the rest.
  useEffect(() => {
    return () => { void locationQueueRef.current?.stop() }
  }, [])

  // Warn before leaving the page while rows are being saved.
  useEffect(() => {
    if (!submitting) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [submitting])

  const readyFiles = useMemo(() => files.filter(f => f.status === 'ready'), [files])
  const parsing = files.some(f => f.status === 'parsing')
  const headers = useMemo(() => unionHeaders(readyFiles), [readyFiles])

  const previewFile = readyFiles[0]
  const previewRows = useMemo(() => {
    const sheet = previewFile?.sheet
    if (!sheet) return []
    return sheet.rows.slice(0, 6).map(row => ({
      name: getCol(row, sheet.headers, mapping.name),
      address: getCol(row, sheet.headers, mapping.address),
      rating: getCol(row, sheet.headers, mapping.suspicionRating),
    }))
  }, [previewFile, mapping])

  const filesMissingColumns = useMemo(
    () => readyFiles.map(f => ({ name: f.file.name, missing: missingRequired(f.sheet!, mapping) })).filter(f => f.missing.length > 0),
    [readyFiles, mapping]
  )

  const mappedCount = FIELD_DEFS.filter(fd => mapping[fd.key]).length
  const errorCount = validation ? validation.issues.filter(i => i.kind === 'error').length : 0
  const highCount = validation ? validation.toAdd.filter(b => b.suspicionRating === 'גבוה').length : 0
  const suspectCount = validation ? validation.files.reduce((n, p) => n + p.suspects.length, 0) : 0
  const multiFile = mode === 'file' && (validation?.files.length ?? readyFiles.length) > 1

  function goToMapping(ready: LoadedFile[]) {
    const all = unionHeaders(ready)
    const initial = { ...EMPTY_MAPPING }
    FIELD_DEFS.forEach(fd => { initial[fd.key] = autoMatch(all, fd.hint) })
    setMapping(initial)
    setStep('mapping')
  }

  // Files are read one after another in a Web Worker, so the page stays
  // responsive. If every file is fine the wizard moves on by itself;
  // otherwise the list shows what went wrong with which file. A file that
  // hangs is given up on after a minute (see parseExcelFile), and any file
  // can be removed while it is being read.
  async function handleFiles(list: FileList | File[]) {
    const picked = Array.from(list)
    const excel = picked.filter(isExcelFile)
    setParseError(excel.length < picked.length ? 'חלק מהקבצים אינם קבצי אקסל (xlsx./xls.) ולא נוספו' : '')
    if (excel.length === 0) return

    const added: LoadedFile[] = excel.map(file => ({ key: `file-${++fileSeqRef.current}`, file, status: 'parsing' }))
    added.forEach(entry => parseControllersRef.current.set(entry.key, new AbortController()))
    setFiles(prev => [...prev, ...added])

    for (const entry of added) {
      const controller = parseControllersRef.current.get(entry.key)
      if (!controller) continue // removed while waiting its turn
      let result: LoadedFile
      try {
        const sheet = await parseExcelFile(entry.file, controller.signal)
        result = sheet.rows.length > 0
          ? { ...entry, status: 'ready', sheet }
          : { ...entry, status: 'error', error: 'אין שורות נתונים מתחת לשורת הכותרות (ייתכן שהסוכן לא מצא עסקים בריצה הזו)' }
      } catch (e) {
        if (e instanceof ParseCancelled) continue
        result = { ...entry, status: 'error', error: e instanceof Error ? e.message : 'שגיאה בקריאת הקובץ' }
      } finally {
        parseControllersRef.current.delete(entry.key)
      }
      setFiles(prev => prev.map(f => (f.key === entry.key ? result : f)))
    }

    const all = filesRef.current
    if (step === 'upload' && all.length > 0 && all.every(f => f.status === 'ready')) goToMapping(all)
  }

  function removeFile(key: string) {
    parseControllersRef.current.get(key)?.abort()
    parseControllersRef.current.delete(key)
    setFiles(prev => prev.filter(f => f.key !== key))
  }

  async function checkAndValidate(
    built: { fileName: string; sessionId: string; businesses: Business[] }[], issues: RowIssue[], today: string,
  ) {
    // Every existing row is needed here (Supabase returns at most 1,000 per
    // request), otherwise duplicates beyond the first 1,000 would go unnoticed.
    let existing: { name: string; address: string }[]
    try {
      existing = await fetchAllRows<{ id: string; name: string; address: string }>('businesses', { select: 'id, name, address' })
    } catch (e) {
      throw new Error(`שגיאה בבדיקת כפילויות: ${e instanceof Error ? e.message : e}`)
    }

    // Businesses are compared by name + street + house number after
    // normalizing (", ירושלים", quotes, titles, בע"מ… — see businessKey.ts),
    // not by the raw text. Keys grow as rows are accepted, so a business
    // repeated in another file (or twice in the same one) is added only once.
    const keys = new Set(existing.map(b => businessKey(b.name, b.address)))
    const byAddress = new Map<string, { name: string; address: string }[]>()
    const remember = (b: { name: string; address: string }) => {
      const k = addressKey(b.address)
      byAddress.set(k, [...(byAddress.get(k) ?? []), b])
    }
    existing.forEach(remember)
    const plans: FilePlan[] = built.map(({ fileName, sessionId, businesses }) => {
      const toAdd: Business[] = []
      const suspects: Suspect[] = []
      for (const b of businesses) {
        const key = businessKey(b.name, b.address)
        if (keys.has(key)) continue
        keys.add(key)
        const similar = (byAddress.get(addressKey(b.address)) ?? []).find(e => looksLikeSameBusiness(b, e))
        remember(b)
        if (similar) suspects.push({ business: b, existing: { name: similar.name, address: similar.address }, include: false })
        else toAdd.push(b)
      }
      const duplicates = businesses.length - toAdd.length - suspects.length
      return { fileName, sessionId, parsedCount: businesses.length, toAdd, duplicates, suspects }
    })

    savedRowsRef.current = new Map()
    setValidation({
      files: plans,
      toAdd: plans.flatMap(p => p.toAdd),
      duplicates: plans.reduce((n, p) => n + p.duplicates, 0),
      issues,
      today,
    })
    setStep('validate')
  }

  // Adds a suspected duplicate after all (or takes it out again).
  function toggleSuspect(sessionId: string, id: string) {
    setValidation(v => {
      if (!v) return v
      const files = v.files.map(p => {
        if (p.sessionId !== sessionId) return p
        const suspects = p.suspects.map(x => (x.business.id === id ? { ...x, include: !x.include } : x))
        const suspectIds = new Set(suspects.map(x => x.business.id))
        const toAdd = [...p.toAdd.filter(b => !suspectIds.has(b.id)), ...suspects.filter(x => x.include).map(x => x.business)]
        return { ...p, suspects, toAdd }
      })
      return { ...v, files, toAdd: files.flatMap(p => p.toAdd) }
    })
  }

  async function proceedToValidate() {
    setChecking(true)
    setSubmitError('')
    try {
      const stamp = Date.now()
      const today = new Date().toISOString()
      const issues: RowIssue[] = []
      const built = readyFiles.map((f, i) => {
        const sessionId = `session-${stamp + i}`
        const result = buildBusinesses(f.sheet!, f.file.name, mapping, sessionId, today, fileSource, streetTable)
        issues.push(...result.issues)
        return { fileName: f.file.name, sessionId, businesses: result.businesses }
      })
      await checkAndValidate(built, issues, today)
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'שגיאה באימות הקובץ')
    } finally {
      setChecking(false)
    }
  }

  async function proceedManualToValidate() {
    setChecking(true)
    setSubmitError('')
    try {
      const sessionId = `session-manual-${Date.now()}`
      const today = new Date().toISOString()
      const rating = manual.suspicionRating || 'גבוה'
      const business: Business = {
        id: `${sessionId}-0`,
        name: manual.name.trim(),
        type: manual.type.trim(),
        address: tidyAddress(manual.address),
        neighborhood: normalizeNeighborhood(manual.neighborhood) ?? '',
        matchedAddress: manual.matchedAddress.trim(),
        unitCount: manual.unitCount.trim(),
        suspicionRating: rating,
        suspicionDetail: manual.suspicionDetail.trim(),
        noSuspicionReason: manual.noSuspicionReason.trim(),
        link1: manual.link1.trim(),
        link2: manual.link2.trim(),
        link3: manual.link3.trim(),
        link4: manual.link4.trim(),
        link5: manual.link5.trim(),
        arnonaStatus: mapSuspicionRatingToStatus(rating),
        uploadDate: today,
        uploadSessionId: sessionId,
        sentToInspector: null,
        surveyRound: null,
        surveyResultDetail: null,
        source: manualSource,
      }
      await checkAndValidate([{ fileName: 'הוספה ידנית', sessionId, businesses: [business] }], [], today)
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'שגיאה באימות הנתונים')
    } finally {
      setChecking(false)
    }
  }

  // Looks up the location of each new address (once — stored addresses are
  // skipped) so the map shows the new properties immediately for everyone.
  // Runs after the upload is saved and never blocks or fails it.
  async function locateNewAddresses(added: Business[]) {
    const groups = new Map<string, AddressGroup>()
    for (const b of added) {
      const key = cleanAddress(b.address)
      if (!key) continue
      const group = groups.get(key)
      if (group) group.names.push(b.name)
      else groups.set(key, { key, address: b.address, neighborhood: b.neighborhood, near: neighborhoodOf(b)?.center ?? null, names: [b.name] })
    }
    if (groups.size === 0) return

    setLocationReport(summarizeLocations('checking', groups, {}, 0, 0))
    let known: LocationMap
    try {
      known = await fetchLocations()
    } catch {
      setLocationReport({ ...summarizeLocations('error', groups, {}, 0, 0), notFound: [], neighborhoodOnly: [], suspicious: [] })
      return
    }

    const todo = [...groups.values()].filter(g => !(g.key in known))
    if (todo.length === 0) {
      setLocationReport(summarizeLocations('done', groups, known, 0, 0))
      return
    }
    setLocationReport(summarizeLocations('running', groups, known, todo.length, 0))

    const queue = createLocationQueue({
      maxConsecutiveFailures: 3,
      onProgress: ({ done }) => setLocationReport(r => (r && r.phase === 'running' ? { ...r, done } : r)),
    })
    locationQueueRef.current = queue
    queue.add(todo.map(g => ({ key: g.key, near: g.near })))
    await queue.whenIdle()
    if (locationQueueRef.current !== queue) return // the wizard was reset or the page left meanwhile

    const remaining = queue.pending().length
    setLocationReport(summarizeLocations(
      remaining > 0 ? 'interrupted' : 'done', groups, { ...known, ...queue.results() },
      todo.length, todo.length - remaining,
    ))
  }

  async function confirmUpload() {
    if (!validation) return
    setSubmitting(true)
    setSubmitError('')
    const { toAdd, today } = validation
    // Files are saved one after another, each as its own upload session (so
    // the files page still lists them one by one), in batches with progress.
    // Everything is inserted "on conflict do nothing", so resuming after an
    // error re-sends the interrupted file without creating duplicates.
    const plans = validation.files.filter(p => p.toAdd.length > 0)
    const total = toAdd.length
    const savedRows = savedRowsRef.current
    let saved = plans.reduce((n, p) => n + (savedRows.get(p.sessionId) ?? 0), 0)
    setProgress({ saved, total })
    try {
      for (const plan of plans) {
        const already = savedRows.get(plan.sessionId) ?? 0
        if (already >= plan.toAdd.length) continue
        const session: UploadSession = {
          id: plan.sessionId,
          fileName: plan.fileName,
          uploadDate: today,
          totalCount: plan.toAdd.length,
          suspiciousCount: plan.toAdd.filter(b => b.arnonaStatus === 'suspicious').length,
          okCount: plan.toAdd.filter(b => b.arnonaStatus === 'ok').length,
          unknownCount: plan.toAdd.filter(b => b.arnonaStatus === 'unknown').length,
          skippedCount: skippedOf(plan),
          businessIds: plan.toAdd.map(b => b.id),
        }

        // The session goes first: businesses reference it.
        const { error: sessionErr } = await supabase.from('upload_sessions')
          .upsert(sessionToDb(session), { onConflict: 'id', ignoreDuplicates: true })
        if (sessionErr) throw new Error(`שגיאה בשמירת הקובץ "${plan.fileName}": ${sessionErr.message}`)

        const before = saved
        try {
          await insertInBatches('businesses', plan.toAdd.slice(already).map(businessToDb), {
            onProgress: n => {
              savedRows.set(plan.sessionId, already + n)
              setProgress({ saved: before + n, total })
            },
          })
        } catch (e) {
          const done = before + (e instanceof BatchInsertError ? e.saved : 0)
          throw new Error(
            `השמירה נעצרה בקובץ "${plan.fileName}" אחרי ${done.toLocaleString('he')} מתוך ${total.toLocaleString('he')} נכסים` +
            ` (${e instanceof Error ? e.message : e}). לחצו "המשך העלאה" — מה שכבר נשמר לא יישמר פעמיים.`
          )
        }
        saved += plan.toAdd.length - already
      }

      let assigned = 0
      let assignedRound: number | null = null
      if (autoAssign) {
        const highIds = toAdd.filter(b => b.suspicionRating === 'גבוה').map(b => b.id)
        if (highIds.length > 0) {
          // Assigned to a round that's still being planned: the properties stay
          // "לא נשלח" until the round is sent from the rounds page.
          let round = planningRounds.find(r => String(r.number) === assignRound)
          if (!round) {
            const created = await createRound(await fetchRounds(), 'נכסים בדירוג גבוה מהעלאת דוח')
            if ('error' in created) throw new Error(`הנכסים נוספו אך פתיחת סבב נכשלה: ${created.error}`)
            round = created.ok
            const opened = created.ok
            setPlanningRounds(prev => [opened, ...prev])
            setAssignRound(String(opened.number))
          }
          const res = await assignToRound(highIds, round)
          if ('error' in res) throw new Error(`הנכסים נוספו אך השיוך לסבב נכשל: ${res.error}`)
          assigned = highIds.length
          assignedRound = round.number
        }
      }

      clearCache('businesses', 'sessions')
      setDoneSummary({
        added: toAdd.length,
        skipped: validation.files.reduce((n, p) => n + skippedOf(p), 0),
        assigned,
        assignedRound,
        fileName: validation.files.length === 1 ? validation.files[0].fileName : `${validation.files.length} קבצים`,
        files: validation.files.map(p => ({ fileName: p.fileName, added: p.toAdd.length, skipped: skippedOf(p) })),
      })
      setStep('done')
      void locateNewAddresses(toAdd)
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'שגיאה בהעלאת הנתונים')
    } finally {
      setSubmitting(false)
    }
  }

  function resetWizard() {
    void locationQueueRef.current?.stop()
    locationQueueRef.current = null
    setLocationReport(null)
    setStep('upload')
    setFiles(() => [])
    setParseError('')
    setMapping(EMPTY_MAPPING)
    setManual(EMPTY_MANUAL)
    setFileSource('excel')
    setManualSource('manual')
    setPickedForStreet(null)
    setValidation(null)
    setAutoAssign(false)
    setSubmitError('')
    setProgress(null)
    savedRowsRef.current = new Map()
    setDoneSummary(null)
  }

  if (!ready) return null

  const totalBytes = files.reduce((n, f) => n + f.file.size, 0)
  const progressPct = progress && progress.total > 0 ? Math.round((progress.saved / progress.total) * 100) : 0
  const resumable = !submitting && !!submitError && !!progress && progress.saved > 0

  return (
    <AppShell
      title="העלאת דוח חדש"
      subtitle={mode === 'file' && files.length > 0 ? (
        <span className="inline-flex items-center gap-1.5">
          <FileSpreadsheet size={13} strokeWidth={2} />
          {files.length === 1 ? files[0].file.name : <><span className="num">{files.length}</span> קבצים</>}
          {' · '}<span className="num">{formatMb(totalBytes)}</span> MB
        </span>
      ) : mode === 'manual'
        ? 'הוספת עסק בודד לבדיקה — ישירות למאגר, בלי קובץ אקסל'
        : 'קבצים בפורמט דוח נכסים לבדיקה — עמודות: שם העסק, כתובת, שכונה, סוג עסק, דירוג אינדיקציה, קישורים'}
      actions={(step === 'mapping' || step === 'validate' || (step === 'upload' && mode === 'file' && files.length > 0)) && !submitting && (
        <Button variant="ghost" onClick={resetWizard}>ביטול</Button>
      )}
    >
      {step !== 'done' && (
        <div className="mb-6">
          <WizardStepper step={step} steps={mode === 'file' ? FILE_STEPS : MANUAL_STEPS} />
        </div>
      )}

      {step === 'upload' && (
        <>
          <div className="inline-flex bg-surface border border-hairline rounded-xl p-1 mb-5 gap-0.5">
            <button
              type="button"
              onClick={() => setMode('file')}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-[13.5px] font-semibold transition-colors ${
                mode === 'file' ? 'bg-brand text-white shadow-[0_3px_10px_rgba(26,86,219,0.3)]' : 'text-graphite'
              }`}
            >
              <FileSpreadsheet size={15} strokeWidth={2} /> העלאת קובץ אקסל
            </button>
            <button
              type="button"
              onClick={() => setMode('manual')}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-[13.5px] font-semibold transition-colors ${
                mode === 'manual' ? 'bg-brand text-white shadow-[0_3px_10px_rgba(26,86,219,0.3)]' : 'text-graphite'
              }`}
            >
              <Pencil size={15} strokeWidth={2} /> הוספה ידנית של עסק
            </button>
          </div>

          {mode === 'file' ? (
            <>
            <ExcelFormatGuide open={guideOpen} onOpenChange={toggleGuide} />
            <Card>
              <div
                onDrop={e => { e.preventDefault(); if (!parsing && e.dataTransfer.files?.length) void handleFiles(e.dataTransfer.files) }}
                onDragOver={e => e.preventDefault()}
                onClick={() => { if (!parsing) fileRef.current?.click() }}
                className={`border-2 border-dashed border-hairline rounded-2xl text-center transition-colors max-w-xl mx-auto ${
                  files.length > 0 ? 'py-8 px-8' : 'py-16 px-10'
                } ${parsing ? 'opacity-60 cursor-wait' : 'cursor-pointer hover:border-brand/40 hover:bg-brand/[0.02]'}`}
              >
                <span className="w-14 h-14 rounded-2xl bg-brand/10 flex items-center justify-center mx-auto mb-4">
                  <Upload size={24} className="text-brand" strokeWidth={1.8} />
                </span>
                <p className="text-[16px] font-bold text-ink mb-1.5">{files.length > 0 ? 'גרור קבצים נוספים לכאן' : 'גרור קבצי אקסל לכאן'}</p>
                <p className="text-[13px] text-subtle">או לחץ לבחירת קבצים · אפשר כמה קבצים יחד · פורמט xlsx./xls.</p>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".xlsx,.xls"
                  multiple
                  onChange={e => { if (e.target.files?.length) void handleFiles(e.target.files); e.target.value = '' }}
                  className="hidden"
                />
              </div>
              {parseError && (
                <div className="max-w-xl mx-auto mt-4 px-4 py-3 rounded-lg bg-high/[0.06] border border-high/25 text-[13px] text-high font-semibold text-center">
                  {parseError}
                </div>
              )}
              {files.length > 0 && (
                <div className="max-w-xl mx-auto mt-4">
                  <ul className="flex flex-col divide-y divide-hairline border border-hairline rounded-xl">
                    {files.map(f => (
                      <li key={f.key} className="flex items-center gap-3 px-3.5 py-2.5">
                        <FileSpreadsheet size={17} className={f.status === 'error' ? 'text-high shrink-0' : 'text-brand shrink-0'} strokeWidth={1.9} />
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] font-semibold text-ink truncate">{f.file.name}</p>
                          <p className={`text-[12px] mt-0.5 ${f.status === 'error' ? 'text-high' : 'text-subtle'}`}>
                            {f.status === 'parsing' && 'קורא את הקובץ…'}
                            {f.status === 'ready' && <><span className="num">{f.sheet!.rows.length.toLocaleString('he')}</span> שורות · <span className="num">{formatMb(f.file.size)}</span> MB</>}
                            {f.status === 'error' && <>
                              {f.error}{' '}
                              <button type="button" onClick={showGuide} className="font-semibold text-brand hover:text-brand-deep">איך צריך להיראות הקובץ?</button>
                            </>}
                          </p>
                        </div>
                        {f.status === 'parsing' && <Spinner size={16} />}
                        <button
                          type="button"
                          onClick={() => removeFile(f.key)}
                          aria-label={f.status === 'parsing' ? 'ביטול הקריאה והסרת הקובץ' : 'הסרת הקובץ'}
                          title={f.status === 'parsing' ? 'ביטול הקריאה והסרת הקובץ' : 'הסרת הקובץ'}
                          className="w-7 h-7 rounded-md flex items-center justify-center text-subtle hover:text-ink hover:bg-canvas"
                        >
                          <X size={15} strokeWidth={2.2} />
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-3.5 flex items-center gap-3">
                    <Button onClick={() => goToMapping(readyFiles)} disabled={parsing || readyFiles.length === 0}>
                      {parsing ? 'קורא קבצים…' : readyFiles.length === 1 ? 'המשך למיפוי עמודות' : `המשך למיפוי עמודות (${readyFiles.length} קבצים)`}
                    </Button>
                    {!parsing && files.some(f => f.status === 'error') && (
                      <span className="text-[12.5px] text-graphite">קבצים עם שגיאה לא ייובאו</span>
                    )}
                  </div>
                </div>
              )}
            </Card>
            </>
          ) : (
            <Card padded={false}>
              <div className="px-5 py-4 border-b border-hairline flex items-center justify-between gap-3">
                <div>
                  <p className="font-bold text-[14.5px]">פרטי העסק שאותר</p>
                  <p className="text-[12px] text-subtle mt-1">מלאו את הפרטים הידועים — שדות עם * הם שדות חובה</p>
                </div>
                <label className="shrink-0 flex items-center gap-2 text-[12.5px]">
                  <span className="font-semibold text-ink">מקור</span>
                  <Select value={manualSource} onChange={e => setManualSource(e.target.value as ManualSource)}>
                    {MANUAL_SOURCES.map(s => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
                  </Select>
                </label>
              </div>

              <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
                {MANUAL_FIELD_DEFS.map(fd => (
                  <div key={fd.key} className={fd.key === 'name' || fd.key === 'address' || fd.key === 'suspicionDetail' ? 'sm:col-span-2' : ''}>
                    <label className="block text-[12.5px] font-semibold text-ink mb-1.5">
                      {fd.label}{fd.required && <span className="text-high"> *</span>}
                    </label>
                    {fd.key === 'neighborhood' ? (
                      <NeighborhoodField
                        value={manual.neighborhood}
                        onChange={v => { setPickedForStreet(streetMatch.street ?? NO_STREET); setManual(m => ({ ...m, neighborhood: v })) }}
                        streetOptions={streetMatch.options}
                        autoFilled={pickedForStreet === null}
                      />
                    ) : fd.key === 'type' ? (
                      <BusinessTypeField
                        value={manual.type}
                        onChange={v => setManual(m => ({ ...m, type: v }))}
                        types={businessTypes}
                      />
                    ) : fd.key === 'suspicionRating' ? (
                      <Select value={manual.suspicionRating} onChange={e => setManual(m => ({ ...m, suspicionRating: e.target.value }))} className="w-full">
                        {RATING_OPTIONS.map(r => <option key={r} value={r}>{r}</option>)}
                      </Select>
                    ) : fd.key === 'address' ? (
                      <>
                        <Input
                          value={manual.address}
                          onChange={e => onManualAddressChange(e.target.value)}
                          placeholder={fd.label}
                          className="w-full"
                        />
                        <StreetMatchLine
                          address={manual.address}
                          match={streetMatch}
                          ready={!!streetTable}
                          neighborhood={manual.neighborhood}
                          onApply={hood => { setPickedForStreet(null); setManual(m => ({ ...m, neighborhood: hood })) }}
                        />
                      </>
                    ) : (
                      <Input
                        value={manual[fd.key]}
                        onChange={e => setManual(m => ({ ...m, [fd.key]: e.target.value }))}
                        placeholder={fd.required ? fd.label : 'אופציונלי'}
                        className="w-full"
                      />
                    )}
                  </div>
                ))}
              </div>

              <div className="px-5 py-3.5 border-t border-hairline bg-canvas flex items-center gap-3">
                <Button onClick={proceedManualToValidate} disabled={!manual.name.trim() || !manual.address.trim() || checking}>
                  {checking ? 'בודק...' : 'המשך לאישור'}
                </Button>
                {submitError && <span className="text-[12.5px] text-high font-semibold">{submitError}</span>}
              </div>
            </Card>
          )}
        </>
      )}

      {step === 'mapping' && (
        <div className="grid grid-cols-1 lg:grid-cols-[1.4fr_1fr] gap-4 items-start">
          <Card padded={false}>
            <div className="px-5 py-4 border-b border-hairline flex items-center justify-between gap-3">
              <div>
                <p className="font-bold text-[14.5px]">מיפוי עמודות</p>
                <p className="text-[12px] text-subtle mt-1">
                  {readyFiles.length > 1
                    ? <>המערכת השוותה את כותרות <span className="num">{readyFiles.length}</span> הקבצים לשדות המאגר — המיפוי חל על כולם. בדוק ותקן במידת הצורך</>
                    : 'המערכת השוותה את כותרות הקובץ לשדות המאגר — בדוק ותקן במידת הצורך'}
                </p>
              </div>
              <Badge tone="clear" className="shrink-0">
                זוהו אוטומטית <span className="num">{mappedCount}</span> מתוך <span className="num">{FIELD_DEFS.length}</span>
              </Badge>
            </div>

            {/* Chosen here and not next to the file list: once every file is read
                the wizard moves on to this step by itself. */}
            <label className="px-5 py-3.5 border-b border-hairline flex items-center gap-3 flex-wrap text-[13px]">
              <span className="font-semibold text-ink">{readyFiles.length > 1 ? 'מקור הקבצים' : 'מקור הקובץ'}</span>
              <Select value={fileSource} onChange={e => setFileSource(e.target.value as FileSource)} disabled={checking}>
                {FILE_SOURCES.map(s => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
              </Select>
            </label>

            <div className="p-3 flex flex-col gap-1 max-h-[520px] overflow-auto">
              {FIELD_DEFS.map(fd => {
                const value = mapping[fd.key]
                const missing = fd.required && !value
                return (
                  <div key={fd.key} className={`flex items-center gap-3 px-3 py-2.5 rounded-lg ${missing ? 'bg-mid/[0.06] border border-mid/25' : ''}`}>
                    <span className="w-[150px] shrink-0 text-[13px] font-semibold text-ink">
                      {fd.label}{fd.required && <span className="text-high"> *</span>}
                    </span>
                    <ArrowLeft size={15} className="text-subtle shrink-0" strokeWidth={2} />
                    <Select
                      value={value}
                      onChange={e => setMapping(m => ({ ...m, [fd.key]: e.target.value }))}
                      className="flex-1"
                    >
                      <option value="">— לא ממופה —</option>
                      {headers.map(h => <option key={h} value={h}>{h}</option>)}
                    </Select>
                    {value ? (
                      <span className="w-5 h-5 rounded-full bg-clear/10 flex items-center justify-center shrink-0">
                        <Check size={12} className="text-clear" strokeWidth={3.2} />
                      </span>
                    ) : missing ? (
                      <span className="w-5 h-5 rounded-full bg-mid/10 flex items-center justify-center shrink-0">
                        <AlertTriangle size={12} className="text-mid" strokeWidth={3} />
                      </span>
                    ) : (
                      <span className="w-5 h-5 shrink-0" />
                    )}
                  </div>
                )
              })}
            </div>

            {filesMissingColumns.length > 0 && (
              <div className="mx-5 mb-3 p-2.5 px-3.5 bg-mid/[0.06] border border-mid/25 rounded-[9px] text-[12.5px] text-[#7c3a12]">
                <div className="flex items-center gap-2 font-bold">
                  <AlertTriangle size={15} className="text-mid shrink-0" strokeWidth={2} />
                  {filesMissingColumns.length === 1 ? 'קובץ אחד לא ייובא' : <><span className="num">{filesMissingColumns.length}</span> קבצים לא ייובאו</>}
                </div>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {filesMissingColumns.map((f, i) => (
                    <li key={i}><span className="font-semibold">{f.name}</span> — אין בו עמודה {f.missing.map(m => `"${m}"`).join(', ')}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="px-5 py-3.5 border-t border-hairline bg-canvas flex items-center gap-3">
              <Button onClick={proceedToValidate} disabled={!mapping.name || !mapping.address || checking}>
                {checking ? 'בודק...' : 'המשך לאימות'}
              </Button>
              {submitError && <span className="text-[12.5px] text-high font-semibold">{submitError}</span>}
            </div>
          </Card>

          <Card>
            <p className="font-bold text-[14.5px] mb-3">
              תצוגה מקדימה מהקובץ
              {readyFiles.length > 1 && previewFile && <span className="block text-[12px] font-normal text-subtle mt-0.5 truncate">{previewFile.file.name}</span>}
            </p>
            <div className="overflow-auto max-h-[420px] text-[12.5px]">
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-hairline">
                    <th className="text-start py-2 px-2 font-semibold text-graphite">שם</th>
                    <th className="text-start py-2 px-2 font-semibold text-graphite">כתובת</th>
                    <th className="text-start py-2 px-2 font-semibold text-graphite">דירוג</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline">
                  {previewRows.length === 0 ? (
                    <tr><td colSpan={3} className="text-center py-6 text-subtle">אין נתונים להצגה</td></tr>
                  ) : previewRows.map((r, i) => (
                    <tr key={i}>
                      <td className="py-2 px-2 font-semibold text-ink">{r.name || '—'}</td>
                      <td className="py-2 px-2 text-charcoal">{r.address || '—'}</td>
                      <td className="py-2 px-2 text-charcoal">{r.rating || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {step === 'validate' && validation && (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_1.2fr] gap-4 items-start">
            <div className="flex flex-col gap-4">
              <Card>
                <div className="flex items-center justify-between gap-3 mb-3.5">
                  <p className="font-bold text-[14.5px]">תוצאות האימות</p>
                  <Badge tone={SOURCE_TONE[mode === 'file' ? fileSource : manualSource]} className="shrink-0">
                    מקור: {SOURCE_LABEL[mode === 'file' ? fileSource : manualSource]}
                  </Badge>
                </div>
                <div className="flex flex-col gap-2.5">
                  <div className="flex items-center gap-3 px-3.5 py-3 rounded-lg bg-clear/[0.08]">
                    <span className="w-[30px] h-[30px] rounded-lg bg-clear flex items-center justify-center shrink-0">
                      <Plus size={16} className="text-white" strokeWidth={2.8} />
                    </span>
                    <div>
                      <p className="num text-[18px] font-bold text-clear leading-none">{validation.toAdd.length}</p>
                      <p className="text-[12px] text-charcoal mt-1">נכסים חדשים ייווספו</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 px-3.5 py-3 rounded-lg bg-canvas">
                    <span className="w-[30px] h-[30px] rounded-lg bg-graphite flex items-center justify-center shrink-0">
                      <Copy size={15} className="text-white" strokeWidth={2.4} />
                    </span>
                    <div className="flex-1">
                      <p className="num text-[18px] font-bold leading-none">{validation.duplicates}</p>
                      <p className="text-[12px] text-subtle mt-1">כפולים — כבר קיימים במערכת, ידולגו</p>
                    </div>
                  </div>
                  {suspectCount > 0 && (
                    <div className="flex items-center gap-3 px-3.5 py-3 rounded-lg bg-mid/[0.08]">
                      <span className="w-[30px] h-[30px] rounded-lg bg-mid flex items-center justify-center shrink-0">
                        <AlertTriangle size={15} className="text-white" strokeWidth={2.4} />
                      </span>
                      <div className="flex-1">
                        <p className="num text-[18px] font-bold leading-none">{suspectCount}</p>
                        <p className="text-[12px] text-subtle mt-1">חשד לכפילות — ידולגו, אלא אם תסמנו להוסיף (פירוט למטה)</p>
                      </div>
                    </div>
                  )}
                  {errorCount > 0 && (
                    <div className="flex items-center gap-3 px-3.5 py-3 rounded-lg bg-high/[0.07]">
                      <span className="w-[30px] h-[30px] rounded-lg bg-high flex items-center justify-center shrink-0">
                        <AlertCircle size={16} className="text-white" strokeWidth={2.6} />
                      </span>
                      <div>
                        <p className="num text-[18px] font-bold text-high leading-none">{errorCount}</p>
                        <p className="text-[12px] text-charcoal mt-1">שורות עם שגיאות — לא ייובאו</p>
                      </div>
                    </div>
                  )}
                </div>
              </Card>

              {multiFile && (
                <Card>
                  <p className="font-bold text-[14.5px] mb-3">פירוט לפי קובץ</p>
                  <ul className="flex flex-col divide-y divide-hairline text-[12.5px]">
                    {validation.files.map(p => {
                      const fileErrors = validation.issues.filter(i => i.file === p.fileName && i.kind === 'error').length
                      return (
                        <li key={p.sessionId} className="flex items-baseline justify-between gap-3 py-2">
                          <span className="font-semibold text-ink truncate">{p.fileName}</span>
                          <span className="shrink-0 text-charcoal">
                            <span className="num font-bold text-clear">{p.toAdd.length}</span> חדשים
                            {skippedOf(p) > 0 && <> · <span className="num">{skippedOf(p)}</span> כפולים</>}
                            {fileErrors > 0 && <> · <span className="num text-high">{fileErrors}</span> שגיאות</>}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </Card>
              )}

              {suspectCount > 0 && (
                <Card>
                  <p className="font-bold text-[14.5px]">חשד לכפילות</p>
                  <p className="text-[12px] text-subtle mt-0.5 mb-3">באותה כתובת כבר קיים עסק עם שם דומה. אם זה עסק אחר — סמנו &quot;להוסיף בכל זאת&quot;.</p>
                  <ul className="flex flex-col gap-2 max-h-[300px] overflow-auto">
                    {validation.files.flatMap(p => p.suspects.map(x => (
                      <li key={x.business.id} className="px-3 py-2.5 rounded-lg border border-mid/25 bg-mid/[0.05] text-[12.5px]">
                        <p className="text-ink"><span className="font-semibold">{x.business.name}</span> · {x.business.address}</p>
                        <p className="text-subtle mt-0.5">כבר קיים: <span className="font-semibold text-charcoal">{x.existing.name}</span> · {x.existing.address}</p>
                        <label className="mt-1.5 inline-flex items-center gap-2 cursor-pointer select-none">
                          <input type="checkbox" checked={x.include} disabled={submitting || resumable}
                            onChange={() => toggleSuspect(p.sessionId, x.business.id)} />
                          <span className="font-semibold text-charcoal">להוסיף בכל זאת</span>
                        </label>
                      </li>
                    )))}
                  </ul>
                </Card>
              )}

              {validation.issues.length > 0 && (
                <Card>
                  <p className="font-bold text-[14.5px] mb-3">שורות שדורשות תשומת לב</p>
                  <div className="flex flex-col gap-2 max-h-[300px] overflow-auto">
                    {validation.issues.slice(0, 8).map((iss, i) => (
                      <div key={i} className={`px-3 py-2.5 rounded-lg border ${iss.kind === 'error' ? 'border-high/25 bg-high/[0.04]' : 'border-mid/25 bg-mid/[0.05]'}`}>
                        <div className="flex items-center gap-2">
                          <Badge tone={iss.kind === 'error' ? 'high' : 'mid'}>
                            {multiFile && <>{iss.file}{iss.row > 0 && ' · '}</>}
                            {iss.row > 0 && <>שורה {iss.row}</>}
                            {!multiFile && iss.row === 0 && iss.file}
                          </Badge>
                          <span className="text-[12.5px] font-semibold text-ink">{iss.title}</span>
                        </div>
                        <p className="text-[12px] text-subtle mt-1">{iss.detail}</p>
                      </div>
                    ))}
                    {validation.issues.length > 8 && (
                      <p className="text-[12px] text-subtle text-center pt-1">ועוד {validation.issues.length - 8} שורות</p>
                    )}
                  </div>
                </Card>
              )}

              <div className="rounded-xl p-4 bg-brand/[0.05] border border-brand/20 flex items-start gap-3">
                <Info size={17} className="text-brand shrink-0 mt-0.5" strokeWidth={1.9} />
                <div className="flex-1 text-[12.5px] text-ink leading-relaxed">
                  <strong className="font-bold">שיוך אוטומטי לסבב:</strong> כל הנכסים החדשים בדירוג &quot;גבוה&quot; ישויכו לסבב שנמצא בתכנון. הם יישלחו לסוקר רק כששולחים את הסבב מעמוד &quot;ניהול סבבים&quot;.
                  <div className="flex items-center gap-2.5 mt-2.5 flex-wrap">
                    <Toggle checked={autoAssign} onChange={setAutoAssign} />
                    <span className="font-semibold"><span className="num">{highCount}</span> נכסים ישויכו ל-</span>
                    <Select value={assignRound} onChange={e => setAssignRound(e.target.value)} disabled={!autoAssign} aria-label="סבב לשיוך" className="h-9 text-[12.5px] px-2.5">
                      {planningRounds.map(r => <option key={r.number} value={String(r.number)}>{roundLabel(r.number)}{r.note ? ` · ${r.note}` : ''}</option>)}
                      <option value="new">סבב חדש</option>
                    </Select>
                  </div>
                </div>
              </div>
            </div>

            <Card padded={false}>
              <div className="px-5 py-4 border-b border-hairline">
                <p className="font-bold text-[14.5px]">נכסים שייווספו</p>
                <p className="text-[12px] text-subtle mt-1">{validation.toAdd.length.toLocaleString('he')} עסקים</p>
              </div>
              <div className="overflow-auto max-h-[500px]">
                <table className="w-full border-collapse text-[13px]">
                  <thead className="sticky top-0 bg-canvas">
                    <tr className="border-b border-hairline">
                      {['שם העסק', 'כתובת', 'דירוג'].map(h => (
                        <th key={h} className="text-start px-4 py-2.5 text-[12px] font-semibold text-graphite">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {validation.toAdd.length === 0 ? (
                      <tr><td colSpan={3} className="text-center py-8 text-graphite">אין נכסים חדשים להוספה</td></tr>
                    ) : validation.toAdd.slice(0, 100).map(b => (
                      <tr key={b.id}>
                        <td className="px-4 py-2.5 font-semibold text-ink">{b.name}</td>
                        <td className="px-4 py-2.5 text-charcoal">{b.address}</td>
                        <td className="px-4 py-2.5"><Badge tone={RATING_TONE[b.suspicionRating] ?? 'neutral'}>{b.suspicionRating}</Badge></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          <div className="mt-4 flex items-center gap-3 flex-wrap">
            <Button onClick={confirmUpload} disabled={submitting || validation.toAdd.length === 0}>
              {submitting && progress
                ? <>מעלה… <span className="num">{progress.saved.toLocaleString('he')}</span> / <span className="num">{progress.total.toLocaleString('he')}</span></>
                : resumable ? 'המשך העלאה' : `אישור והעלאת ${validation.toAdd.length.toLocaleString('he')} נכסים`}
            </Button>
            <Button variant="secondary" onClick={() => setStep(mode === 'file' ? 'mapping' : 'upload')} disabled={submitting || resumable}>
              {mode === 'file' ? 'חזרה למיפוי' : 'חזרה לעריכת הפרטים'}
            </Button>
            {submitError && <span className="text-[12.5px] text-high font-semibold">{submitError}</span>}
          </div>
          {progress && (submitting || resumable) && (
            <div className="mt-3 max-w-md">
              <div className="h-1.5 bg-[#eef1f5] rounded-full overflow-hidden">
                <span className={`block h-full bg-brand transition-[width] duration-300 ease-out ${submitting ? 'progress-active' : ''}`} style={{ width: `${progressPct}%` }} />
              </div>
              {submitting && <p className="text-[11.5px] text-subtle mt-1.5">שומר במנות — נא לא לסגור את הדף עד לסיום.</p>}
            </div>
          )}
        </>
      )}

      {step === 'done' && doneSummary && (
        <Card>
          <div className="flex flex-col items-center text-center py-10 gap-3">
            <span className="w-16 h-16 rounded-full bg-clear/10 flex items-center justify-center pop-in">
              <SuccessCheck size={44} />
            </span>
            <p className="text-[18px] font-bold text-ink">
              {mode === 'manual' ? 'העסק נוסף בהצלחה' : doneSummary.files.length > 1 ? 'הקבצים הועלו בהצלחה' : 'הקובץ הועלה בהצלחה'}
            </p>
            <p className="text-[13.5px] text-charcoal max-w-md">
              {mode === 'manual' ? (
                <>נוסף <span className="num font-bold text-ink"><AnimatedNumber value={doneSummary.added} /></span> עסק חדש למאגר</>
              ) : (
                <>נוספו <span className="num font-bold text-ink"><AnimatedNumber value={doneSummary.added} /></span> עסקים חדשים מתוך {doneSummary.fileName}</>
              )}
              {doneSummary.skipped > 0 && <> · <span className="num font-bold"><AnimatedNumber value={doneSummary.skipped} /></span> כפולים דולגו</>}
              {doneSummary.assigned > 0 && <> · <span className="num font-bold text-brand"><AnimatedNumber value={doneSummary.assigned} /></span> שויכו ל<span className="num">{roundLabel(doneSummary.assignedRound)}</span> (בתכנון)</>}
            </p>
            {mode === 'file' && doneSummary.files.length > 1 && (
              <ul className="w-full max-w-md text-start text-[12.5px] flex flex-col divide-y divide-hairline border border-hairline rounded-xl px-3.5">
                {doneSummary.files.map((f, i) => (
                  <li key={i} className="flex items-baseline justify-between gap-3 py-2">
                    <span className="font-semibold text-ink truncate">{f.fileName}</span>
                    <span className="shrink-0 text-charcoal">
                      {f.added > 0 ? <><span className="num font-bold text-clear">{f.added}</span> נוספו</> : 'אין חדשים'}
                      {f.skipped > 0 && <> · <span className="num">{f.skipped}</span> כפולים</>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {locationReport && <LocationBlock report={locationReport} />}
            <div className="flex items-center gap-3 mt-3 flex-wrap justify-center">
              <Button href="/">עבור לדשבורד</Button>
              <Button variant="secondary" href="/files">צפה בקבצים</Button>
              <Button variant="ghost" onClick={resetWizard}>{mode === 'manual' ? 'הוסף עסק נוסף' : 'העלה קבצים נוספים'}</Button>
            </div>
          </div>
        </Card>
      )}
    </AppShell>
  )
}
