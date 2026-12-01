'use client'

import { useEffect, useMemo, useState } from 'react'
import { Plus, Send, Flag, Trash2, Pencil, Check, X, Search } from 'lucide-react'
import { AppShell } from '@/components/AppShell'
import { useRequireRole } from '@/lib/useRequireRole'
import { useBusinesses } from '@/lib/useBusinesses'
import { setCache } from '@/lib/cache'
import type { Business, SurveyReport, SurveyRound } from '@/lib/types'
import {
  fetchRounds, createRound, updateRoundNote, deleteRound, sendRound, finishRound, assignToRound,
  setSurveyorStatus, setSurveyResult, roundLabel, roundKey, formatRoundDate, isOpenRound,
  NO_ROUND, ROUND_STATUS_LABEL,
} from '@/lib/surveyRounds'
import { INSPECTOR_OPTIONS, NOT_SENT, SURVEY_RESULT_OPTIONS, NO_SURVEY_RESULT, REPORTED_AWAITING_DECISION, inspectorStatus, surveyResult } from '@/lib/surveyStatus'
import { SOURCE_LABEL, SOURCE_OPTIONS } from '@/lib/sources'
import { fetchReportsByBusiness } from '@/lib/surveyReports'
import { Card, Button, Badge, Input, Select, SegmentedControl, EmptyState, LoadingMoreBanner, PageSkeleton, toast } from '@/components/ui'
import type { BadgeTone } from '@/components/ui'

// ניהול סבבים: plan field-trip rounds by neighborhood, send them out, close
// them, and set each property's surveyor status and survey result. The only
// page where those change — כלל הנתונים just shows them.

const ALL = 'הכל'
const RATINGS = ['גבוה', 'בינוני', 'דרוש בדיקה', 'לא חשוד']
const INDICATION = 'גבוה + בינוני'
const RATING_TONE: Record<string, BadgeTone> = { 'גבוה': 'high', 'בינוני': 'mid', 'לא חשוד': 'clear' }
const ROUND_TONE: Record<SurveyRound['status'], BadgeTone> = { planning: 'check', sent: 'brand', done: 'clear' }

// Chart colors (validated categorical slots; light surface). Status: sent is
// the brand blue, "not sent" is a neutral gray (nothing has happened yet), the
// exclusion is orange.
const STATUS_COLOR: Record<string, string> = {
  'נשלח לסוקר': '#257de0',
  [NOT_SENT]: '#c9d1dc',
  'הוחלט לא לשלוח לסקר': '#f47230',
}
// One slot per round number, so a round keeps its color as new ones open.
// Only the newest ROUND_SLOTS rounds are drawn on their own; older ones fold
// into "סבבים קודמים", so two visible rounds never share a color.
const ROUND_COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2']
const ROUND_SLOTS = ROUND_COLORS.length
const OLDER = 'סבבים קודמים'
const OLDER_COLOR = '#8a97ab'
const NONE_COLOR = '#dde3ea'
const roundColor = (n: number) => ROUND_COLORS[(n - 1) % ROUND_SLOTS]

// Ink on the light fills, white on the dark ones, so the count inside each
// segment stays readable.
const INK = '#0f1a28'
const DARK_FILLS = new Set(['#257de0', '#008a17', '#6a4ce2'])
const textOn = (fill: string) => (DARK_FILLS.has(fill) ? '#ffffff' : INK)

type Segment = { key: string; label: string; color: string }

export default function RoundsPage() {
  const ready = useRequireRole(['employee'])
  const { businesses, setBusinesses, loading, loadingMore } = useBusinesses()
  const [rounds, setRounds] = useState<SurveyRound[]>([])
  const [reports, setReports] = useState<Map<string, SurveyReport[]>>(new Map())
  useEffect(() => {
    fetchRounds().then(setRounds)
    fetchReportsByBusiness().then(setReports).catch(() => { /* the "reported" mark just doesn't show */ })
  }, [])
  const roundByNumber = useMemo(() => new Map(rounds.map(r => [r.number, r])), [rounds])
  const openRounds = useMemo(() => rounds.filter(isOpenRound), [rounds])

  const [roundFilter, setRoundFilter] = useState(ALL)
  const [ratingFilter, setRatingFilter] = useState(ALL)
  const [statusFilter, setStatusFilter] = useState(ALL)
  const [neighborhoodFilter, setNeighborhoodFilter] = useState(ALL)
  const [typeFilter, setTypeFilter] = useState(ALL)
  const [sourceFilter, setSourceFilter] = useState(ALL)
  const [resultFilter, setResultFilter] = useState(ALL)
  const [search, setSearch] = useState('')
  const [chartMode, setChartMode] = useState<'status' | 'round'>('status')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [editingNote, setEditingNote] = useState<{ number: number; value: string } | null>(null)
  const [confirmSend, setConfirmSend] = useState<SurveyRound | null>(null)
  const [finishing, setFinishing] = useState<{ round: SurveyRound; target: string } | null>(null)
  const [deleting, setDeleting] = useState<{ round: SurveyRound; keepSent: boolean } | null>(null)

  const membersOf = (n: number) => businesses.filter(b => b.surveyRound === n)

  // Applies a change already saved in the database to the local list.
  function applyPatches(patches: Map<string, Partial<Business>>) {
    setBusinesses(prev => {
      const next = prev.map(b => patches.has(b.id) ? { ...b, ...patches.get(b.id) } : b)
      setCache('businesses', next)
      return next
    })
  }
  const samePatch = (ids: string[], patch: Partial<Business>) => new Map(ids.map(id => [id, patch]))
  const replaceRound = (r: SurveyRound) => setRounds(prev => prev.map(x => x.number === r.number ? r : x))

  // ── Filters ─────────────────────────────────────────────────────────────
  const types = useMemo(() => [...new Set(businesses.map(b => b.type).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'he')), [businesses])
  const neighborhoods = useMemo(() => [...new Set(businesses.map(b => b.neighborhood).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'he')), [businesses])
  // The same filters as כלל הנתונים (plus round). The chart applies all of
  // them except the neighborhood, which it highlights instead.
  const matchesFilters = (b: Business) =>
    (roundFilter === ALL || roundKey(b) === roundFilter)
    && (typeFilter === ALL || b.type === typeFilter)
    && (sourceFilter === ALL || b.source === sourceFilter)
    && (resultFilter === ALL || (resultFilter === REPORTED_AWAITING_DECISION ? !b.surveyResultDetail && reports.has(b.id) : surveyResult(b) === resultFilter))
    && (ratingFilter === ALL || (ratingFilter === INDICATION ? b.suspicionRating === 'גבוה' || b.suspicionRating === 'בינוני' : b.suspicionRating === ratingFilter))
    && (statusFilter === ALL || inspectorStatus(b) === statusFilter)
  // The chart ignores its own neighborhood pick (the picked bar is highlighted).
  const chartList = useMemo(() => businesses.filter(b => b.neighborhood && matchesFilters(b)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [businesses, roundFilter, ratingFilter, statusFilter, typeFilter, sourceFilter, resultFilter, reports])
  const tableList = useMemo(() => {
    const q = search.trim().toLowerCase()
    return businesses
      .filter(b => matchesFilters(b)
        && (neighborhoodFilter === ALL || b.neighborhood === neighborhoodFilter)
        && (!q || [b.name, b.address, b.type, b.neighborhood].some(s => (s ?? '').toLowerCase().includes(q))))
      .sort((a, b) => (a.neighborhood || '').localeCompare(b.neighborhood || '', 'he') || a.address.localeCompare(b.address, 'he'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businesses, roundFilter, ratingFilter, statusFilter, typeFilter, sourceFilter, resultFilter, reports, neighborhoodFilter, search])
  const anyFilter = [roundFilter, ratingFilter, statusFilter, typeFilter, sourceFilter, resultFilter, neighborhoodFilter].some(f => f !== ALL) || !!search
  function clearFilters() {
    setRoundFilter(ALL); setStatusFilter(ALL); setRatingFilter(ALL); setTypeFilter(ALL)
    setSourceFilter(ALL); setResultFilter(ALL); setNeighborhoodFilter(ALL); setSearch('')
  }

  // ── Chart: properties per neighborhood, by status or by round ───────────
  const visibleRoundNumbers = useMemo(() => rounds.slice(0, ROUND_SLOTS).map(r => r.number), [rounds])
  const segments: Segment[] = useMemo(() => {
    if (chartMode === 'status') return INSPECTOR_OPTIONS.map(s => ({ key: s, label: s, color: STATUS_COLOR[s] }))
    const segs: Segment[] = [...visibleRoundNumbers].sort((a, b) => a - b).map(n => ({ key: String(n), label: roundLabel(n), color: roundColor(n) }))
    if (rounds.length > ROUND_SLOTS) segs.unshift({ key: OLDER, label: OLDER, color: OLDER_COLOR })
    segs.push({ key: NO_ROUND, label: NO_ROUND, color: NONE_COLOR })
    return segs
  }, [chartMode, visibleRoundNumbers, rounds.length])
  const segmentOf = (b: Business): string => {
    if (chartMode === 'status') return inspectorStatus(b)
    if (!b.surveyRound) return NO_ROUND
    return visibleRoundNumbers.includes(b.surveyRound) ? String(b.surveyRound) : OLDER
  }
  const chartRows = useMemo(() => {
    const m = new Map<string, Record<string, number>>()
    chartList.forEach(b => {
      const row = m.get(b.neighborhood) ?? {}
      const k = segmentOf(b)
      row[k] = (row[k] ?? 0) + 1
      m.set(b.neighborhood, row)
    })
    return [...m.entries()]
      .map(([neighborhood, counts]) => ({ neighborhood, counts, total: Object.values(counts).reduce((s, n) => s + n, 0) }))
      .sort((a, b) => b.total - a.total || a.neighborhood.localeCompare(b.neighborhood, 'he'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartList, chartMode, visibleRoundNumbers])
  const chartMax = Math.max(1, ...chartRows.map(r => r.total))

  // ── Selection ───────────────────────────────────────────────────────────
  const visibleSelected = useMemo(() => tableList.filter(b => selectedIds.has(b.id)), [tableList, selectedIds])
  const allVisibleSelected = tableList.length > 0 && visibleSelected.length === tableList.length
  function toggleSelected(id: string) {
    setSelectedIds(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  }
  function toggleAllVisible() {
    setSelectedIds(prev => {
      const n = new Set(prev)
      tableList.forEach(b => { if (allVisibleSelected) n.delete(b.id); else n.add(b.id) })
      return n
    })
  }

  // ── Round actions ───────────────────────────────────────────────────────
  async function newRound(): Promise<SurveyRound | null> {
    setBusy(true)
    const res = await createRound(rounds)
    setBusy(false)
    if ('error' in res) { alert(`שגיאה בפתיחת סבב: ${res.error}`); return null }
    setRounds(prev => [res.ok, ...prev])
    toast(`${roundLabel(res.ok.number)} נפתח (בתכנון)`)
    return res.ok
  }

  async function saveNote() {
    if (!editingNote) return
    const err = await updateRoundNote(editingNote.number, editingNote.value)
    if (err) { alert(`שגיאה בשמירת ההערה: ${err}`); return }
    const r = roundByNumber.get(editingNote.number)
    if (r) replaceRound({ ...r, note: editingNote.value.trim() })
    setEditingNote(null)
  }

  async function doSend(round: SurveyRound) {
    const ids = membersOf(round.number).map(b => b.id)
    setBusy(true)
    const res = await sendRound(round, ids)
    setBusy(false)
    setConfirmSend(null)
    if ('error' in res) { alert(`שגיאה בשליחת הסבב: ${res.error}`); return }
    replaceRound(res.ok)
    applyPatches(samePatch(ids, { sentToInspector: 'נשלח לסוקר', surveyRound: round.number }))
    toast(`${roundLabel(round.number)} נשלח לסקירת שטח · ${ids.length.toLocaleString('he')} נכסים`)
  }

  // A planned round is deleted after a plain confirmation; one that already
  // went out opens a dialog asking what happens to its properties.
  function askDelete(round: SurveyRound) {
    if (round.status !== 'planning') { setDeleting({ round, keepSent: false }); return }
    const n = membersOf(round.number).length
    if (confirm(`למחוק את ${roundLabel(round.number)}?${n ? ` ${n} הנכסים שבו יחזרו ל"ללא סבב".` : ''}`)) doDelete(round, false)
  }

  async function doDelete(round: SurveyRound, keepSent: boolean) {
    const ids = membersOf(round.number).map(b => b.id)
    setBusy(true)
    const res = await deleteRound(round, ids, keepSent)
    setBusy(false)
    setDeleting(null)
    if ('error' in res) { alert(`שגיאה במחיקת הסבב: ${res.error}`); return }
    setRounds(prev => prev.filter(r => r.number !== round.number))
    applyPatches(samePatch(ids, res.ok))
    if (roundFilter === String(round.number)) setRoundFilter(ALL)
    toast(`${roundLabel(round.number)} נמחק`)
  }

  async function doFinish() {
    if (!finishing) return
    const { round, target } = finishing
    const unchecked = membersOf(round.number).filter(b => !b.surveyResultDetail).map(b => b.id)
    setBusy(true)
    if (target !== 'keep' && unchecked.length > 0) {
      let dest: SurveyRound | null | undefined = roundByNumber.get(Number(target))
      if (target === 'new') dest = await newRound()
      if (!dest) { setBusy(false); return }
      const res = await assignToRound(unchecked, dest)
      if ('error' in res) { setBusy(false); alert(`שגיאה בהעברת הנכסים: ${res.error}`); return }
      applyPatches(samePatch(unchecked, res.ok))
    }
    const res = await finishRound(round)
    setBusy(false)
    setFinishing(null)
    if ('error' in res) { alert(`שגיאה בסיום הסבב: ${res.error}`); return }
    replaceRound(res.ok)
    toast(`${roundLabel(round.number)} הסתיים`)
  }

  // ── Property actions (one row or the selection) ─────────────────────────
  async function moveToRound(props: Business[], value: string) {
    if (props.length === 0 || !value) return
    let round: SurveyRound | null | undefined = value === NO_ROUND ? null : roundByNumber.get(Number(value))
    if (value === 'new') round = await newRound()
    if (round === undefined || (value === 'new' && !round)) return
    setBusy(true)
    const res = await assignToRound(props.map(b => b.id), round)
    setBusy(false)
    if ('error' in res) { alert(res.error); return }
    applyPatches(samePatch(props.map(b => b.id), res.ok))
    setSelectedIds(new Set())
    const what = props.length === 1 ? props[0].name : `${props.length.toLocaleString('he')} נכסים`
    toast(round ? `${what} ← ${roundLabel(round.number)}${round.status === 'sent' ? ' · נשלח לסוקר' : ''}` : `${what} הוצאו מהסבב`)
  }

  async function changeStatus(props: Business[], status: string) {
    if (props.length === 0 || !status) return
    setBusy(true)
    const res = await setSurveyorStatus(props, status as typeof INSPECTOR_OPTIONS[number], rounds)
    setBusy(false)
    if ('error' in res) { alert(`שגיאה בעדכון הסטטוס: ${res.error}`); return }
    applyPatches(res.ok)
    setSelectedIds(new Set())
    const left = props.filter(b => b.surveyRound && res.ok.get(b.id)?.surveyRound === null).length
    const what = props.length === 1 ? props[0].name : `${props.length.toLocaleString('he')} נכסים`
    toast(`${what}: ${status}${left ? ` · ${left === 1 && props.length === 1 ? 'הוצא מ' + roundLabel(props[0].surveyRound) : `${left} הוצאו מהסבב`}` : ''}`)
  }

  async function changeResult(b: Business, value: string) {
    const err = await setSurveyResult(b.id, value)
    if (err) { alert(`שגיאה בשמירת התוצאה: ${err}`); return }
    applyPatches(new Map([[b.id, { surveyResultDetail: (value || null) as Business['surveyResultDetail'] }]]))
    toast(value ? `תוצאת הסקר של ${b.name} נשמרה` : `תוצאת הסקר של ${b.name} נמחקה`)
  }

  if (!ready) return null
  if (loading) {
    return <AppShell title="ניהול סבבים"><PageSkeleton tiles={3} rows={8} /></AppShell>
  }

  const roundOptionLabel = (r: SurveyRound) => `${roundLabel(r.number)} · ${ROUND_STATUS_LABEL[r.status]}${r.note ? ` · ${r.note}` : ''}`

  return (
    <AppShell wide title="ניהול סבבים" subtitle="תכנון סבבי יציאה לשטח, שליחה לסוקר ומעקב לפי שכונות">
      <div className="flex flex-col gap-5">
        <LoadingMoreBanner progress={loadingMore} />

        {/* ── Rounds ─────────────────────────────────────────────────── */}
        <Card padded={false}>
          <div className="flex items-center justify-between gap-3 flex-wrap px-4 sm:px-5 py-4 border-b border-hairline">
            <div>
              <span className="text-[14.5px] font-bold text-ink">סבבים</span>
              <p className="text-[12px] text-subtle mt-0.5">בתכנון ← נשלח לסקירת שטח ← הסתיים · לחיצה על סבב מסננת את הדף</p>
            </div>
            <Button icon={<Plus size={15} strokeWidth={1.9} />} onClick={newRound} disabled={busy}>סבב חדש</Button>
          </div>
          {rounds.length === 0 ? (
            <EmptyState title="עדיין אין סבבים" description="פותחים סבב חדש, משייכים אליו נכסים מהטבלה למטה, וכשהרשימה מוכנה שולחים אותו לסקירת שטח." />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 p-3 sm:p-4">
              {rounds.map(r => {
                const members = membersOf(r.number)
                const withResult = members.filter(b => b.surveyResultDetail).length
                const active = roundFilter === String(r.number)
                return (
                  <div
                    key={r.number}
                    className={`rounded-xl border p-3.5 flex flex-col gap-2.5 transition-colors ${active ? 'border-brand bg-brand/[0.04]' : 'border-hairline'} ${r.status === 'done' ? 'opacity-80' : ''}`}
                  >
                    <button
                      type="button"
                      onClick={() => setRoundFilter(active ? ALL : String(r.number))}
                      aria-pressed={active}
                      className="flex items-center gap-2 text-start cursor-pointer"
                    >
                      <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: visibleRoundNumbers.includes(r.number) ? roundColor(r.number) : OLDER_COLOR }} />
                      <span className="num text-[15px] font-bold text-ink">{roundLabel(r.number)}</span>
                      <Badge tone={ROUND_TONE[r.status]}>{ROUND_STATUS_LABEL[r.status]}</Badge>
                    </button>
                    {editingNote?.number === r.number ? (
                      <form className="flex items-center gap-1.5" onSubmit={e => { e.preventDefault(); saveNote() }}>
                        <Input autoFocus value={editingNote.value} onChange={e => setEditingNote({ number: r.number, value: e.target.value })} placeholder="למשל: גילה ופסגת זאב" className="flex-1 h-9 text-[12.5px]" />
                        <button type="submit" aria-label="שמירה" className="p-1.5 text-brand cursor-pointer"><Check size={16} /></button>
                        <button type="button" aria-label="ביטול" onClick={() => setEditingNote(null)} className="p-1.5 text-subtle cursor-pointer"><X size={16} /></button>
                      </form>
                    ) : (
                      <button type="button" onClick={() => setEditingNote({ number: r.number, value: r.note })} className="flex items-center gap-1.5 text-[12.5px] text-start text-charcoal cursor-pointer hover:text-brand">
                        <Pencil size={12} className="shrink-0 text-subtle" />
                        {r.note || <span className="text-subtle">הוספת הערה</span>}
                      </button>
                    )}
                    <div className="text-[12px] text-graphite flex flex-wrap gap-x-3 gap-y-0.5">
                      <span><span className="num font-semibold text-ink">{members.length.toLocaleString('he')}</span> נכסים</span>
                      {r.status !== 'planning' && <span><span className="num font-semibold text-ink">{withResult}</span> עם תוצאה</span>}
                      {r.sentAt && <span>נשלח <span className="num">{formatRoundDate(r.sentAt)}</span></span>}
                    </div>
                    <div className="flex gap-2 flex-wrap">
                      {r.status === 'planning' && (
                        <>
                          <Button className="h-9 px-3 text-[12.5px]" icon={<Send size={13} strokeWidth={1.9} />} disabled={busy || members.length === 0} onClick={() => setConfirmSend(r)}>
                            שלח לסקירת שטח
                          </Button>
                        </>
                      )}
                      {r.status === 'sent' && (
                        <Button variant="secondary" className="h-9 px-3 text-[12.5px]" icon={<Flag size={13} strokeWidth={1.9} />} disabled={busy} onClick={() => setFinishing({ round: r, target: 'keep' })}>
                          סיים סבב
                        </Button>
                      )}
                      <Button variant="ghost" className="h-9 px-2.5 text-[12.5px] text-high" icon={<Trash2 size={13} strokeWidth={1.9} />} disabled={busy} onClick={() => askDelete(r)}>
                        מחק סבב
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        {/* ── Filters (shared by the chart and the table) ────────────── */}
        <div className="flex items-center gap-2.5 flex-wrap">
          <Select value={roundFilter} onChange={e => setRoundFilter(e.target.value)} aria-label="סבב">
            <option value={ALL}>כל הסבבים</option>
            {rounds.map(r => <option key={r.number} value={String(r.number)}>{roundOptionLabel(r)}</option>)}
            <option value={NO_ROUND}>{NO_ROUND}</option>
          </Select>
          <Select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} aria-label="סטטוס סוקר">
            <option value={ALL}>כל הסטטוסים</option>
            {INSPECTOR_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
          </Select>
          <Select value={ratingFilter} onChange={e => setRatingFilter(e.target.value)} aria-label="דירוג">
            <option value={ALL}>כל הדירוגים</option>
            <option value={INDICATION}>{INDICATION}</option>
            {RATINGS.map(r => <option key={r} value={r}>{r}</option>)}
          </Select>
          <Select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} aria-label="סוג עסק">
            <option value={ALL}>כל סוגי העסק</option>
            {types.map(t => <option key={t} value={t}>{t}</option>)}
          </Select>
          <Select value={neighborhoodFilter} onChange={e => setNeighborhoodFilter(e.target.value)} aria-label="שכונה">
            <option value={ALL}>כל השכונות</option>
            {neighborhoods.map(n => <option key={n} value={n}>{n}</option>)}
          </Select>
          <Select value={sourceFilter} onChange={e => setSourceFilter(e.target.value)} aria-label="מקור">
            <option value={ALL}>כל המקורות</option>
            {SOURCE_OPTIONS.map(o => <option key={o} value={o}>{SOURCE_LABEL[o]}</option>)}
          </Select>
          <Select value={resultFilter} onChange={e => setResultFilter(e.target.value)} aria-label="תוצאת סקר">
            <option value={ALL}>כל תוצאות הסקר</option>
            {SURVEY_RESULT_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
            <option value={REPORTED_AWAITING_DECISION}>{REPORTED_AWAITING_DECISION}</option>
            <option value={NO_SURVEY_RESULT}>{NO_SURVEY_RESULT}</option>
          </Select>
          {anyFilter && (
            <Button variant="ghost" icon={<X size={14} strokeWidth={1.9} />} className="h-9" onClick={clearFilters}>
              נקה סינון
            </Button>
          )}
        </div>

        {/* ── Neighborhood chart ─────────────────────────────────────── */}
        <Card padded={false}>
          <div className="flex items-center justify-between flex-wrap gap-x-4 gap-y-2 px-4 sm:px-5 py-4 border-b border-hairline">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-[14.5px] font-bold text-ink">חלוקה לפי שכונות</span>
              <SegmentedControl
                ariaLabel="פילוח הגרף"
                value={chartMode}
                onChange={setChartMode}
                options={[{ key: 'status', label: 'לפי סטטוס' }, { key: 'round', label: 'לפי סבב' }]}
              />
            </div>
            <div className="flex items-center flex-wrap gap-x-3.5 gap-y-1 text-[11.5px] text-charcoal">
              {segments.map(s => (
                <span key={s.key} className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-sm" style={{ background: s.color }} />
                  {s.label}
                </span>
              ))}
            </div>
          </div>
          {chartRows.length === 0 ? (
            <EmptyState title="אין נכסים עם שכונה בסינון הנוכחי" />
          ) : (
            <div className="flex flex-col gap-0.5 p-2 sm:p-3 max-h-[520px] overflow-y-auto">
              {chartRows.map(row => {
                const picked = neighborhoodFilter === row.neighborhood
                const parts = segments.filter(s => row.counts[s.key])
                return (
                  <button
                    key={row.neighborhood}
                    type="button"
                    onClick={() => setNeighborhoodFilter(picked ? ALL : row.neighborhood)}
                    aria-pressed={picked}
                    className={`flex items-center gap-2 sm:gap-3 px-2 py-1.5 rounded-lg text-start cursor-pointer transition-opacity ${picked ? 'bg-brand/[0.06]' : 'hover:bg-canvas'} ${neighborhoodFilter !== ALL && !picked ? 'opacity-50' : ''}`}
                  >
                    <span className="w-[92px] sm:w-36 shrink-0 text-[13px] font-semibold text-ink truncate">{row.neighborhood}</span>
                    <span className="flex-1 min-w-[40px] h-[24px]">
                      {/* Each segment carries its own count, so it keeps a minimum
                          width (and the bar grows to fit) even for a single property. */}
                      <span
                        className="flex h-full gap-[2px] rounded-md overflow-hidden"
                        style={{ width: `${(row.total / chartMax) * 100}%`, minWidth: parts.length * 28 }}
                      >
                        {parts.map(s => (
                          <span
                            key={s.key}
                            title={`${row.neighborhood} · ${s.label}: ${row.counts[s.key]}`}
                            className="num flex items-center justify-center h-full min-w-[26px] text-[11.5px] font-bold"
                            style={{ flex: `${row.counts[s.key]} 1 0`, background: s.color, color: textOn(s.color) }}
                          >
                            {row.counts[s.key]}
                          </span>
                        ))}
                      </span>
                    </span>
                    <span className="num w-12 shrink-0 text-[13px] font-bold text-ink">{row.total.toLocaleString('he')}</span>
                  </button>
                )
              })}
            </div>
          )}
        </Card>

        {/* ── Properties ─────────────────────────────────────────────── */}
        <Card padded={false}>
          <div className="flex items-center gap-3 flex-wrap px-4 sm:px-5 py-3.5 border-b border-hairline">
            <div>
              <span className="block text-[14.5px] font-bold text-ink">שיוך נכסים לסבבים ועדכון סטטוס</span>
              <span className="block text-[12.5px] text-subtle mt-0.5">
                {anyFilter
                  ? <>מוצגים <span className="num font-semibold text-charcoal">{tableList.length.toLocaleString('he')}</span> מתוך <span className="num">{businesses.length.toLocaleString('he')}</span> נכסים</>
                  : <><span className="num font-semibold text-charcoal">{businesses.length.toLocaleString('he')}</span> נכסים</>}
              </span>
            </div>
            <div className="relative flex-1 min-w-[200px] max-w-sm ms-auto">
              <Search size={15} className="absolute top-1/2 -translate-y-1/2 start-3 text-subtle pointer-events-none" />
              <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="חיפוש לפי שם, כתובת, סוג עסק" className="w-full ps-8 h-9 text-[13px]" />
            </div>
          </div>

          {visibleSelected.length > 0 && (
            <div className="flex items-center gap-2.5 flex-wrap px-4 sm:px-5 py-3 bg-brand/[0.06] border-b border-brand/20">
              <span className="text-[13px] font-semibold text-ink"><span className="num">{visibleSelected.length.toLocaleString('he')}</span> נבחרו</span>
              <Select value="" disabled={busy} onChange={e => moveToRound(visibleSelected, e.target.value)} aria-label="שיוך לסבב" className="h-9 text-[12.5px]">
                <option value="">שיוך לסבב…</option>
                {openRounds.map(r => <option key={r.number} value={String(r.number)}>{roundOptionLabel(r)}</option>)}
                <option value="new">סבב חדש</option>
              </Select>
              <Select value="" disabled={busy} onChange={e => changeStatus(visibleSelected, e.target.value)} aria-label="שינוי סטטוס" className="h-9 text-[12.5px]">
                <option value="">שינוי סטטוס…</option>
                {INSPECTOR_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
              </Select>
              <Button variant="secondary" className="h-9 text-[12.5px]" disabled={busy || !visibleSelected.some(b => b.surveyRound)} onClick={() => moveToRound(visibleSelected.filter(b => b.surveyRound), NO_ROUND)}>
                הוצאה מסבב
              </Button>
              <Button variant="ghost" className="h-9 text-[12.5px]" onClick={() => setSelectedIds(new Set())}>בטל בחירה</Button>
            </div>
          )}

          {tableList.length === 0 ? (
            <EmptyState title="לא נמצאו נכסים" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[13px] min-w-[980px]">
                <thead>
                  <tr className="bg-canvas border-b border-hairline text-[12px] font-semibold text-graphite">
                    <th className="px-3 py-2.5 w-9">
                      <input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisible} aria-label="בחר את כל המוצגים" className="w-4 h-4 accent-[#024ad8] cursor-pointer" />
                    </th>
                    <th className="px-2 py-2.5 text-start">נכס</th>
                    <th className="px-2 py-2.5 text-start">כתובת</th>
                    <th className="px-2 py-2.5 text-start">שכונה</th>
                    <th className="px-2 py-2.5 text-start">דירוג</th>
                    <th className="px-2 py-2.5 text-start w-[190px]">סבב</th>
                    <th className="px-2 py-2.5 text-start w-[180px]">סטטוס סוקר</th>
                    <th className="px-2 py-2.5 text-start w-[190px]">תוצאת סקר</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline">
                  {tableList.map(b => {
                    const current = b.surveyRound ? roundByNumber.get(b.surveyRound) : undefined
                    return (
                      <tr key={b.id} className={selectedIds.has(b.id) ? 'bg-brand/[0.04]' : 'hover:bg-canvas/60'}>
                        <td className="px-3 py-2.5">
                          <input type="checkbox" checked={selectedIds.has(b.id)} onChange={() => toggleSelected(b.id)} aria-label={`בחר ${b.name}`} className="w-4 h-4 accent-[#024ad8] cursor-pointer" />
                        </td>
                        <td className="px-2 py-2.5">
                          <span className="block font-semibold text-ink">{b.name}</span>
                          {b.type && <span className="block text-[11.5px] text-subtle">{b.type}</span>}
                        </td>
                        <td className="px-2 py-2.5 text-charcoal">{b.address}</td>
                        <td className="px-2 py-2.5 text-charcoal">{b.neighborhood || '—'}</td>
                        <td className="px-2 py-2.5">{b.suspicionRating ? <Badge tone={RATING_TONE[b.suspicionRating] ?? 'neutral'}>{b.suspicionRating}</Badge> : '—'}</td>
                        <td className="px-2 py-2.5">
                          <Select
                            value={b.surveyRound ? String(b.surveyRound) : NO_ROUND}
                            onChange={e => moveToRound([b], e.target.value)}
                            disabled={busy}
                            aria-label={`סבב של ${b.name}`}
                            className="h-9 w-full text-[12.5px] px-2"
                          >
                            <option value={NO_ROUND}>{NO_ROUND}</option>
                            {current && !isOpenRound(current) && <option value={String(current.number)} disabled>{roundOptionLabel(current)}</option>}
                            {b.surveyRound && !current && <option value={String(b.surveyRound)} disabled>{roundLabel(b.surveyRound)}</option>}
                            {openRounds.map(r => <option key={r.number} value={String(r.number)}>{roundOptionLabel(r)}</option>)}
                          </Select>
                        </td>
                        <td className="px-2 py-2.5">
                          <Select
                            value={inspectorStatus(b)}
                            onChange={e => changeStatus([b], e.target.value)}
                            disabled={busy}
                            aria-label={`סטטוס סוקר של ${b.name}`}
                            className="h-9 w-full text-[12.5px] px-2"
                          >
                            {INSPECTOR_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
                          </Select>
                        </td>
                        <td className="px-2 py-2.5">
                          <Select
                            value={b.surveyResultDetail ?? ''}
                            onChange={e => changeResult(b, e.target.value)}
                            aria-label={`תוצאת סקר של ${b.name}`}
                            className="h-9 w-full text-[12.5px] px-2"
                          >
                            <option value="">—</option>
                            {SURVEY_RESULT_OPTIONS.map(o => <option key={o} value={o}>{o}</option>)}
                          </Select>
                          {!b.surveyResultDetail && reports.has(b.id) && <span className="block mt-1"><Badge tone="clear">דווח מהשטח · ממתין להחלטה</Badge></span>}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {/* ── Dialogs ──────────────────────────────────────────────────── */}
      {confirmSend && (
        <Dialog title={`שליחת ${roundLabel(confirmSend.number)} לסקירת שטח`} onClose={() => !busy && setConfirmSend(null)}>
          <p className="text-[13.5px] text-charcoal leading-relaxed">
            כל <span className="num font-bold text-ink">{membersOf(confirmSend.number).length.toLocaleString('he')}</span> הנכסים בסבב יסומנו &quot;נשלח לסוקר&quot; ויופיעו בתוכנית העבודה של הסוקר. תאריך השליחה יהיה היום.
          </p>
          <div className="flex gap-2">
            <Button icon={<Send size={14} strokeWidth={1.9} />} disabled={busy} onClick={() => doSend(confirmSend)}>{busy ? 'שולח...' : 'שלח לסקירת שטח'}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => setConfirmSend(null)}>ביטול</Button>
          </div>
        </Dialog>
      )}

      {deleting && (() => {
        const n = membersOf(deleting.round.number).length
        return (
          <Dialog title={`מחיקת ${roundLabel(deleting.round.number)}`} onClose={() => !busy && setDeleting(null)}>
            <p className="text-[13.5px] text-charcoal leading-relaxed">
              הסבב {deleting.round.status === 'done' ? 'הסתיים' : 'כבר נשלח לסקירת שטח'}
              {n > 0 ? <> ויש בו <span className="num font-bold text-ink">{n.toLocaleString('he')}</span> נכסים. הם יעברו ל&quot;ללא סבב&quot;. מה יהיה הסטטוס שלהם?</> : ' ואין בו נכסים.'}
            </p>
            {n > 0 && (
              <div className="flex flex-col gap-1.5 text-[13px]">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" name="delete-status" checked={!deleting.keepSent} onChange={() => setDeleting({ ...deleting, keepSent: false })} />
                  חוזרים ל&quot;לא נשלח לסוקר&quot; (יוצאים מתוכנית העבודה של הסוקר)
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" name="delete-status" checked={deleting.keepSent} onChange={() => setDeleting({ ...deleting, keepSent: true })} />
                  נשארים &quot;נשלח לסוקר&quot; בלי סבב
                </label>
                <span className="text-[12px] text-subtle">תוצאות סקר שכבר הוזנו נשמרות בכל מקרה.</span>
              </div>
            )}
            <div className="flex gap-2">
              <Button variant="secondary" className="text-high border-high/40" icon={<Trash2 size={14} strokeWidth={1.9} />} disabled={busy} onClick={() => doDelete(deleting.round, deleting.keepSent)}>{busy ? 'מוחק...' : 'מחק סבב'}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => setDeleting(null)}>ביטול</Button>
            </div>
          </Dialog>
        )
      })()}

      {finishing && (() => {
        const unchecked = membersOf(finishing.round.number).filter(b => !b.surveyResultDetail).length
        const targets = openRounds.filter(r => r.number !== finishing.round.number)
        return (
          <Dialog title={`סיום ${roundLabel(finishing.round.number)}`} onClose={() => !busy && setFinishing(null)}>
            <p className="text-[13.5px] text-charcoal leading-relaxed">
              אחרי הסיום לא ניתן יהיה להוסיף נכסים לסבב.
              {unchecked > 0
                ? <> ל-<span className="num font-bold text-ink">{unchecked.toLocaleString('he')}</span> נכסים בסבב עדיין אין תוצאת סקר. מה לעשות איתם?</>
                : ' לכל הנכסים בסבב כבר יש תוצאת סקר.'}
            </p>
            {unchecked > 0 && (
              <div className="flex flex-col gap-1.5 text-[13px]">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" name="finish-target" checked={finishing.target === 'keep'} onChange={() => setFinishing({ ...finishing, target: 'keep' })} />
                  להשאיר אותם בסבב (הם נשארים בתוכנית העבודה של הסוקר)
                </label>
                {targets.map(r => (
                  <label key={r.number} className="flex items-center gap-2 cursor-pointer">
                    <input type="radio" name="finish-target" checked={finishing.target === String(r.number)} onChange={() => setFinishing({ ...finishing, target: String(r.number) })} />
                    להעביר ל{roundOptionLabel(r)}
                    {r.status === 'planning' && <span className="text-[11.5px] text-subtle">(יחזרו ל&quot;לא נשלח&quot; עד שהסבב יישלח)</span>}
                  </label>
                ))}
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="radio" name="finish-target" checked={finishing.target === 'new'} onChange={() => setFinishing({ ...finishing, target: 'new' })} />
                  להעביר לסבב חדש (בתכנון)
                </label>
              </div>
            )}
            <div className="flex gap-2">
              <Button icon={<Flag size={14} strokeWidth={1.9} />} disabled={busy} onClick={doFinish}>{busy ? 'מסיים...' : 'סיים סבב'}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => setFinishing(null)}>ביטול</Button>
            </div>
          </Dialog>
        )
      })()}
    </AppShell>
  )
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-ink/40 animate-fade-in" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()} className="w-full max-w-md bg-surface rounded-2xl shadow-xl p-5 flex flex-col gap-4">
        <h2 className="text-[16px] font-bold text-ink">{title}</h2>
        {children}
      </div>
    </div>
  )
}
