'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { Building2, Flame, Clock, ClipboardCheck, ArrowUpRight, TrendingUp, Upload, FileText, Download, HelpCircle } from 'lucide-react'
import { AppShell } from '@/components/AppShell'
import { useRequireRole } from '@/lib/useRequireRole'
import { useRole } from '@/lib/useRole'
import type { Business } from '@/lib/types'
import { useBusinesses } from '@/lib/useBusinesses'
import { timeAgo, parseUploadDate } from '@/lib/dateUtils'
import { Card, StatCard, Button, Badge, Table, Thead, Tbody, Tr, Th, Td, EmptyState, SegmentedControl, Sparkline, CrossFilterBar, AnimatedNumber, LoadingMoreBanner, PageSkeleton } from '@/components/ui'
import { useCrossFilter, chartItemProps } from '@/lib/useCrossFilter'
import type { BadgeTone } from '@/components/ui'

const RANGE_OPTIONS = [
  { label: '7 ימים', days: 7 },
  { label: '30 יום', days: 30 },
  { label: 'רבעון', days: 90 },
  { label: 'כלל הנתונים', days: Infinity },
] as const

function downloadBusinessesCsv(businesses: Business[], rangeLabel: string) {
  const headers = ['שם העסק', 'סוג', 'כתובת', 'שכונה', 'דירוג אינדיקציה', 'סטטוס סוקר', 'תוצאת סקר']
  const rows = businesses.map(b => [
    b.name, b.type, b.address, b.neighborhood, b.suspicionRating,
    b.sentToInspector ?? '', b.surveyResultDetail ?? '',
  ])
  const csv = [headers, ...rows]
    .map(row => row.map(cell => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\r\n')
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `נכסים-${rangeLabel}-${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

const isIndication = (b: Business) => b.suspicionRating === 'גבוה' || b.suspicionRating === 'בינוני'
const NO_GAP = 'לא נמצא עסק/פער שטח'
const isGap = (b: Business) => b.sentToInspector === 'נשלח לסוקר' && !!b.surveyResultDetail && b.surveyResultDetail !== NO_GAP

// "Who caught it": every reported gap split by where the property came from —
// the agent's scan (excel uploads), a city employee's manual entry, the
// business promotion department or the companies registrar — and by the kind
// of gap the surveyor found.
const CATCH_SOURCES: { key: Business['source']; label: string }[] = [
  { key: 'excel', label: 'סוכן ארנונה' },
  { key: 'manual', label: 'עובד עירייה' },
  { key: 'promotion', label: 'קידום עסקים' },
  { key: 'registrar', label: 'רשם החברות' },
]
const GAP_TYPES = [
  { key: 'נמצא פער בסיווג', color: '#c8102e', text: '#ffffff' },
  { key: 'נמצא פער שטח + סיווג', color: '#e8590c', text: '#ffffff' },
  { key: 'נמצא פער שטח', color: '#f2a33a', text: '#4a2a00' },
]
const OTHER_GAP = { key: 'אחר', color: '#7c8ba0', text: '#ffffff' }

// Cross-filter dimensions — one per clickable chart on this page. Each maps a
// property to the category (or, for the nested funnel, categories) it counts
// toward in that chart, mirroring the counting logic in computeStats.
const DASHBOARD_DIMS = {
  funnel: (b: Business) => {
    const stages = ['total']
    if (isIndication(b)) stages.push('indication')
    if (b.sentToInspector === 'נשלח לסוקר') {
      stages.push('sent')
      if (b.surveyResultDetail) {
        stages.push('reported')
        if (b.surveyResultDetail !== NO_GAP) stages.push('gap')
      }
    }
    return stages
  },
  // Any property in the neighborhood, not only indication ones — so picking a
  // neighborhood narrows the funnel's "נסרקו" stage to it as well.
  neighborhood: (b: Business) => b.neighborhood || null,
  catchSource: (b: Business) => (isGap(b) ? b.source : null),
  pipeline: (b: Business) => {
    if (b.sentToInspector === 'נשלח לסוקר') {
      if (!b.surveyResultDetail) return 'awaiting'
      return b.surveyResultDetail === NO_GAP ? 'noGap' : 'gap'
    }
    if (!isIndication(b)) return null
    return b.sentToInspector === 'הוחלט לא לשלוח לסקר' ? 'declined' : 'notSent'
  },
}
type DashboardDim = keyof typeof DASHBOARD_DIMS

const DIM_LABELS: Record<DashboardDim, string> = { funnel: 'שלב', neighborhood: 'שכונה', pipeline: 'סטטוס סקר', catchSource: 'מקור התפיסה' }
const FUNNEL_LABELS: Record<string, string> = {
  total: 'נסרקו', indication: 'אינדיקציה', sent: 'נשלחו לסוקר', reported: 'דווח מהשטח', gap: 'נמצא פער',
}
const PIPELINE_LABELS: Record<string, string> = {
  notSent: 'טרם נשלח לסוקר', declined: 'הוחלט לא לשלוח לסקר', awaiting: 'נשלח, ממתין לדיווח', noGap: 'דווח, לא נמצא פער', gap: 'דווח, נמצא פער',
}
const RATING_TONE: Record<string, BadgeTone> = { 'גבוה': 'high', 'בינוני': 'mid' }

// One readable status per property for the dashboard's detail table — the
// concrete finding when a gap was reported, otherwise its pipeline stage.
function surveyStatusLabel(b: Business) {
  const stage = DASHBOARD_DIMS.pipeline(b)
  if (stage === 'gap') return b.surveyResultDetail
  if (stage) return PIPELINE_LABELS[stage]
  return b.sentToInspector ?? '—'
}

function filterValueLabel(dim: DashboardDim, value: string) {
  if (dim === 'funnel') return FUNNEL_LABELS[value] ?? value
  if (dim === 'pipeline') return PIPELINE_LABELS[value] ?? value
  if (dim === 'catchSource') return CATCH_SOURCES.find(s => s.key === value)?.label ?? value
  return value
}

// Every number on the dashboard is derived from one list of properties.
// Cross-filtering (clicking a chart) just feeds a narrower list in, so this
// is a plain function rather than inline memo logic. Cached per array
// identity since several charts often receive the very same list.
const statsCache = new WeakMap<Business[], ReturnType<typeof computeStatsUncached>>()
function computeStats(list: Business[]) {
  let cached = statsCache.get(list)
  if (!cached) { cached = computeStatsUncached(list); statsCache.set(list, cached) }
  return cached
}

function computeStatsUncached(list: Business[]) {
  const total = list.length
  const byRating = (r: string) => list.filter(b => b.suspicionRating === r).length
  const high = byRating('גבוה')
  const mid = byRating('בינוני')
  const indication = high + mid

  const sent = list.filter(b => b.sentToInspector === 'נשלח לסוקר')
  const declined = list.filter(b => b.sentToInspector === 'הוחלט לא לשלוח לסקר')
  const reported = sent.filter(b => b.surveyResultDetail)
  const gapFound = reported.filter(b => b.surveyResultDetail !== 'לא נמצא עסק/פער שטח')
  const pendingAssignment = list.filter(b =>
    (b.suspicionRating === 'גבוה' || b.suspicionRating === 'בינוני') &&
    b.sentToInspector !== 'נשלח לסוקר' && b.sentToInspector !== 'הוחלט לא לשלוח לסקר'
  )

  // The workflow only ever acts on 'גבוה' properties going forward, so a
  // breakdown of survey-pipeline stage (of those) is the meaningful
  // "distribution" chart here — a rating breakdown would just be one
  // giant slice forever. Real fields, no invented categories.
  const highIndication = list.filter(b => b.suspicionRating === 'גבוה' || b.suspicionRating === 'בינוני')
  // Same set as pendingAssignment (the bottleneck banner) — properties it was
  // decided not to survey get their own slice instead of counting as "not sent".
  const notSentYet = highIndication.filter(b => b.sentToInspector !== 'נשלח לסוקר' && b.sentToInspector !== 'הוחלט לא לשלוח לסקר')
  const declinedIndication = highIndication.filter(b => b.sentToInspector === 'הוחלט לא לשלוח לסקר')
  const awaitingReport = sent.filter(b => !b.surveyResultDetail)
  const noGap = reported.filter(b => b.surveyResultDetail === 'לא נמצא עסק/פער שטח')

  const gapTypeKey = (b: Business) => GAP_TYPES.some(t => t.key === b.surveyResultDetail) ? b.surveyResultDetail! : OTHER_GAP.key
  const gapsBySource = CATCH_SOURCES.map(src => {
    const gaps = gapFound.filter(b => b.source === src.key)
    const byType = new Map<string, number>()
    gaps.forEach(b => byType.set(gapTypeKey(b), (byType.get(gapTypeKey(b)) ?? 0) + 1))
    return { ...src, total: gaps.length, byType }
  })

  // Raw count per neighborhood — not a rate. With only one indication
  // tier in real use, "% of neighborhood that's high" degenerates to a
  // meaningless ~100% everywhere; a plain count still tells you where
  // the actionable properties actually are.
  const byNeighborhood = new Map<string, number>()
  highIndication.forEach(b => {
    if (!b.neighborhood) return
    byNeighborhood.set(b.neighborhood, (byNeighborhood.get(b.neighborhood) ?? 0) + 1)
  })
  const hotNeighborhoods = [...byNeighborhood.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
  const topThreeShare = indication > 0
    ? Math.round((hotNeighborhoods.slice(0, 3).reduce((sum, n) => sum + n.count, 0) / indication) * 100)
    : 0

  // Cumulative history from each business's own upload date — a real
  // series (not an invented ±% trend) usable for the KPI sparklines.
  const byDay = new Map<string, { total: number; indication: number }>()
  list.forEach(b => {
    const parsed = parseUploadDate(b.uploadDate)
    if (!parsed) return
    const day = parsed.toISOString().slice(0, 10)
    const entry = byDay.get(day) ?? { total: 0, indication: 0 }
    entry.total += 1
    if (b.suspicionRating === 'גבוה' || b.suspicionRating === 'בינוני') entry.indication += 1
    byDay.set(day, entry)
  })
  const sortedDays = [...byDay.keys()].sort()
  let runningTotal = 0
  let runningIndication = 0
  const totalHistory: number[] = []
  const indicationHistory: number[] = []
  sortedDays.forEach(day => {
    const e = byDay.get(day)!
    runningTotal += e.total
    runningIndication += e.indication
    totalHistory.push(runningTotal)
    indicationHistory.push(runningIndication)
  })

  return {
    total, high, mid, indication,
    sent, declined, reported, gapFound, pendingAssignment,
    notSentYet, declinedIndication, awaitingReport, noGap, gapsBySource,
    hotNeighborhoods, topThreeShare, totalHistory, indicationHistory,
  }
}

export default function Dashboard() {
  const ready = useRequireRole(['employee', 'manager'])
  const role = useRole()
  const canEdit = role === 'employee'
  const { businesses, sessions, loading, loadingMore } = useBusinesses({ sessions: true })
  const [rangeDays, setRangeDays] = useState<number>(Infinity)
  // Captured once per page load rather than read fresh on every render —
  // avoids calling the impure Date.now() during render, and a dashboard
  // doesn't need to reclassify "in range" mid-session anyway.
  const [now] = useState(() => Date.now())


  // The range control is meant to actually filter the whole page, not just
  // one footer line — so every metric below is computed from this
  // range-scoped set, not from the full `businesses` array.
  const businessesInRange = useMemo(() => {
    // "כלל הנתונים" must mean literally everything, regardless of whether a
    // given record's upload date happens to be parseable — otherwise a
    // handful of legacy-format dates would silently disappear even here.
    if (rangeDays === Infinity) return businesses
    const cutoff = now - rangeDays * 86400000
    return businesses.filter(b => {
      const d = parseUploadDate(b.uploadDate)
      return d !== null && d.getTime() >= cutoff
    })
  }, [businesses, rangeDays, now])

  const cf = useCrossFilter(businessesInRange, DASHBOARD_DIMS)
  const stats = computeStats(cf.filtered)
  // In highlight mode each chart ignores its own selection, so the clicked
  // chart keeps all its categories visible while everything else narrows.
  const funnelStats = computeStats(cf.filteredExcept('funnel'))
  const neighborhoodStats = computeStats(cf.filteredExcept('neighborhood'))
  const pipelineStats = computeStats(cf.filteredExcept('pipeline'))
  const catchStats = computeStats(cf.filteredExcept('catchSource'))
  // Detail table under the hot neighborhoods: with a chart selection it lists
  // every property in it; otherwise the indication properties in range.
  const tableRows = cf.hasSelection() ? cf.filtered : cf.filtered.filter(isIndication)

  const lastUpdated = useMemo(() => {
    const timestamps = sessions.map(s => parseUploadDate(s.uploadDate)?.getTime()).filter((t): t is number => t !== undefined)
    return timestamps.length ? timeAgo(new Date(Math.max(...timestamps)).toISOString()) : null
  }, [sessions])

  const recentSessions = useMemo(
    () => [...sessions].sort((a, b) => (parseUploadDate(b.uploadDate)?.getTime() ?? 0) - (parseUploadDate(a.uploadDate)?.getTime() ?? 0)).slice(0, 5),
    [sessions]
  )

  if (!ready) return null

  if (loading) {
    return (
      <AppShell title="מרכז בקרה">
        <PageSkeleton />
      </AppShell>
    )
  }

  if (businesses.length === 0) {
    return (
      <AppShell title="מרכז בקרה" subtitle="נתוני אמת מ-Supabase">
        <Card>
          <EmptyState
            icon={<Building2 size={40} strokeWidth={1.5} />}
            title="אין עדיין נתונים במערכת"
            description={canEdit ? 'העלה דוח יומי כדי להתחיל לעקוב אחרי נכסים.' : undefined}
            action={canEdit ? <Button href="/upload">העלאת דוח חדש</Button> : undefined}
          />
        </Card>
      </AppShell>
    )
  }

  const rangeLabel = RANGE_OPTIONS.find(o => o.days === rangeDays)?.label ?? ''

  const funnelStages = [
    { key: 'total', label: FUNNEL_LABELS.total, value: funnelStats.total, tone: 'brand' as const },
    { key: 'indication', label: FUNNEL_LABELS.indication, value: funnelStats.indication, tone: 'brand' as const },
    { key: 'sent', label: FUNNEL_LABELS.sent, value: funnelStats.sent.length, tone: 'brand' as const },
    { key: 'reported', label: FUNNEL_LABELS.reported, value: funnelStats.reported.length, tone: 'brand' as const },
    { key: 'gap', label: FUNNEL_LABELS.gap, value: funnelStats.gapFound.length, tone: 'clear' as const },
  ]
  const funnelMax = Math.max(funnelStats.total, 1)

  // Survey-pipeline breakdown of the high-indication properties in range —
  // real, varied, and relevant now that "rating" itself is no longer a
  // meaningful axis (every property this team works is 'גבוה').
  const pipelineSegments = [
    { key: 'notSent', label: PIPELINE_LABELS.notSent, count: pipelineStats.notSentYet.length, color: '#7c8ba0' },
    { key: 'declined', label: PIPELINE_LABELS.declined, count: pipelineStats.declinedIndication.length, color: '#c3ccd8' },
    { key: 'awaiting', label: PIPELINE_LABELS.awaiting, count: pipelineStats.awaitingReport.length, color: '#296ef9' },
    { key: 'noGap', label: PIPELINE_LABELS.noGap, count: pipelineStats.noGap.length, color: '#0f7a4a' },
    { key: 'gap', label: PIPELINE_LABELS.gap, count: pipelineStats.gapFound.length, color: '#c8102e' },
  ]
  const catchRows = catchStats.gapsBySource
  const catchTotal = catchRows.reduce((sum, r) => sum + r.total, 0)
  const catchMax = Math.max(...catchRows.map(r => r.total), 1)
  const gapTypesShown = [...GAP_TYPES, OTHER_GAP]
    .map(t => ({ ...t, count: catchRows.reduce((sum, r) => sum + (r.byType.get(t.key) ?? 0), 0) }))
    .filter(t => t.count > 0 || t.key !== OTHER_GAP.key)

  const pipelineTotal = pipelineSegments.reduce((sum, s) => sum + s.count, 0)
  const pipelineArcs = pipelineSegments.reduce<{ list: (typeof pipelineSegments[number] & { pct: number; dashoffset: number })[]; offset: number }>(
    (acc, seg) => {
      const pct = pipelineTotal > 0 ? (seg.count / pipelineTotal) * 100 : 0
      acc.list.push({ ...seg, pct, dashoffset: -acc.offset })
      acc.offset += pct
      return acc
    },
    { list: [], offset: 0 }
  ).list

  return (
    <AppShell
      title="מרכז בקרה"
      subtitle={lastUpdated ? `עודכן ${lastUpdated} · נתוני אמת מ-Supabase` : 'נתוני אמת מ-Supabase'}
      actions={
        <>
          <SegmentedControl
            ariaLabel="טווח תאריכים"
            options={RANGE_OPTIONS.map(opt => ({ key: opt.days, label: opt.label }))}
            value={rangeDays}
            onChange={setRangeDays}
          />
          <div className="flex items-center gap-1.5">
            <Button variant="secondary" icon={<Download size={15} strokeWidth={1.9} />} onClick={() => downloadBusinessesCsv(cf.filtered, cf.hasSelection() ? `${rangeLabel}-מסונן` : rangeLabel)}>
              ייצוא דוח
            </Button>
            <span
              className="text-subtle cursor-help"
              title={`הקובץ יכלול את ${stats.total.toLocaleString('he')} הנכסים המוצגים כרגע בדשבורד (מסוננים לפי "${rangeLabel}" שנבחר למעלה${cf.hasSelection() ? ' ולפי הסינון שנבחר בגרפים' : ''}): שם, סוג, כתובת, שכונה, דירוג אינדיקציה, סטטוס סוקר ותוצאת סקר.`}
            >
              <HelpCircle size={16} strokeWidth={1.8} />
            </span>
          </div>
        </>
      }
    >
      <div className="flex flex-col gap-5">

        <LoadingMoreBanner progress={loadingMore} />
        <CrossFilterBar cf={cf} dimLabels={DIM_LABELS} valueLabel={filterValueLabel} />

        {/* KPI ROW */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            label="נכסים במעקב"
            value={<span className="num"><AnimatedNumber value={stats.total} /></span>}
            icon={<Building2 size={16} className="text-subtle" strokeWidth={1.8} />}
            sparkline={<Sparkline values={stats.totalHistory} color="#296ef9" />}
            footer={businesses.length !== stats.total && (
              <div className="flex items-center gap-1 text-[12px] text-subtle">
                <ArrowUpRight size={13} strokeWidth={2.4} className="text-clear" />
                <span>מתוך <span className="num font-semibold text-charcoal">{businesses.length.toLocaleString('he')}</span> סה״כ במערכת</span>
              </div>
            )}
          />
          <StatCard
            label="אינדיקציה גבוהה"
            value={<span className="num text-high"><AnimatedNumber value={stats.high} /></span>}
            icon={<span className="w-1.5 h-1.5 rounded-full bg-high" />}
            sparkline={<Sparkline values={stats.indicationHistory} color="#c8102e" />}
            footer={
              <span className="text-[12px] text-subtle">
                <span className="num"><AnimatedNumber value={stats.total > 0 ? Math.round((stats.high / stats.total) * 100) : 0} suffix="%" /></span> מכלל הנכסים
              </span>
            }
          />
          {/* The two numbers the team manages day to day, visible without
              drilling down: what's still out with the surveyor, and how much
              of what was sent turned into an actual catch (a gap found). */}
          <StatCard
            label="ממתינים לדיווח סוקר"
            value={<span className="num text-mid"><AnimatedNumber value={stats.awaitingReport.length} /></span>}
            icon={<Clock size={16} className="text-subtle" strokeWidth={1.8} />}
            footer={
              <span className="text-[12px] text-subtle">
                מתוך <span className="num font-semibold text-charcoal"><AnimatedNumber value={stats.sent.length} /></span> שנשלחו לסוקר
                {' · '}<span className="num"><AnimatedNumber value={stats.reported.length} /></span> דווחו
              </span>
            }
          />
          <StatCard
            tone="brand"
            label="אחוז תפיסה"
            icon={<ClipboardCheck size={16} className="text-[#b9cdf7]" strokeWidth={1.8} />}
            value={
              <span className="flex items-baseline gap-1.5">
                <span className="num"><AnimatedNumber value={stats.sent.length > 0 ? Math.round((stats.gapFound.length / stats.sent.length) * 100) : 0} suffix="%" /></span>
                <span className="num text-[12.5px] text-[#a9c1f4] font-normal"><AnimatedNumber value={stats.gapFound.length} /> תפיסות מתוך <AnimatedNumber value={stats.sent.length} /> שנשלחו</span>
              </span>
            }
            footer={
              <div className="h-1.5 bg-white/15 rounded-full overflow-hidden flex w-36">
                <span
                  className="bar-grow transition-[width] duration-500 ease-out bg-white block h-full"
                  style={{ width: `${stats.sent.length > 0 ? (stats.gapFound.length / stats.sent.length) * 100 : 0}%` }}
                />
              </div>
            }
          />
        </div>

        {/* FUNNEL */}
        <Card>
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-baseline gap-2.5">
              <span className="text-[14.5px] font-bold text-ink">משפך האכיפה</span>
              <span className="text-xs text-subtle">מסריקה ועד גביית פער</span>
            </div>
            <Link href="/survey-tracking" className="text-[12.5px] font-semibold text-brand hover:text-brand-deep">פירוט מלא ←</Link>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {funnelStages.map(stage => {
              const item = chartItemProps(cf, 'funnel', stage.key, stage.label)
              return (
              <div
                key={stage.key}
                {...item}
                className={`${item.className} rounded-[10px] p-3 border ${stage.tone === 'clear' ? 'bg-clear/[0.06] border-clear/25' : 'bg-canvas border-[#e8edf4]'} ${item['aria-pressed'] ? 'ring-2 ring-brand-light' : ''}`}
              >
                <div className={`text-xs font-semibold ${stage.tone === 'clear' ? 'text-clear' : 'text-graphite'}`}>{stage.label}</div>
                <div className={`num text-2xl font-bold mt-1 ${stage.tone === 'clear' ? 'text-clear' : 'text-ink'}`}><AnimatedNumber value={stage.value} /></div>
                <div className={`h-1 rounded-full mt-2.5 overflow-hidden ${stage.tone === 'clear' ? 'bg-clear/20' : 'bg-[#eef1f5]'}`}>
                  <span
                    className={`bar-grow transition-[width] duration-500 ease-out block h-full ${stage.tone === 'clear' ? 'bg-clear' : 'bg-brand-light'}`}
                    style={{ width: `${(stage.value / funnelMax) * 100}%` }}
                  />
                </div>
              </div>
              )
            })}
          </div>
          {stats.pendingAssignment.length > 0 && (
            <div className="mt-3.5 p-2.5 px-3.5 bg-mid/[0.06] border border-mid/25 rounded-[9px] flex items-center gap-2.5 flex-wrap">
              <TrendingUp size={17} className="text-mid shrink-0" strokeWidth={1.9} />
              <span className="text-[13px] text-[#7c3a12]">
                <strong className="font-bold">צוואר בקבוק:</strong>{' '}
                <span className="num"><AnimatedNumber value={stats.pendingAssignment.length} /></span> נכסים באינדיקציה מחכים להקצאה לסוקר.
              </span>
              {canEdit && (
                <Link href="/businesses" className="me-auto text-[12.5px] font-semibold text-mid hover:underline">הקצה עכשיו ←</Link>
              )}
            </div>
          )}
        </Card>

        {/* TWO COLUMNS */}
        <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_1fr] gap-5">

          {/* Hot neighborhoods + the properties behind the current selection */}
          <div className="flex flex-col gap-5 min-w-0">
          <Card className="flex flex-col">
            <div className="flex items-center justify-between mb-3.5">
              <span className="text-[14.5px] font-bold text-ink">שכונות חמות</span>
              <span className="text-[11.5px] text-graphite">לפי מספר נכסים באינדיקציה</span>
            </div>
            {neighborhoodStats.hotNeighborhoods.length === 0 ? (
              <p className="text-sm text-graphite py-6">אין עדיין נכסים עם אינדיקציה משויכים לשכונה בטווח שנבחר.</p>
            ) : (
              <div className="flex flex-col gap-3">
                {neighborhoodStats.hotNeighborhoods.map(n => {
                  const max = neighborhoodStats.hotNeighborhoods[0].count
                  const item = chartItemProps(cf, 'neighborhood', n.name, `${n.name}: ${n.count}`)
                  return (
                    <div key={n.name} {...item} className={`${item.className} animate-fade-in flex items-center gap-3 rounded-md ${item['aria-pressed'] ? 'bg-brand/[0.06]' : ''}`}>
                      <span className="w-24 shrink-0 text-[13px] font-semibold text-ink truncate">{n.name}</span>
                      {/* A plain block width aligns to the row's own start edge (right,
                          under RTL) by default — bars read the same direction as the
                          text around them, growing from the right like the label does. */}
                      <div className="flex-1 h-[22px] bg-canvas rounded-md overflow-hidden">
                        <span
                          className="bar-grow transition-[width] duration-500 ease-out block h-full rounded-md min-w-[10px]"
                          style={{ width: `${(n.count / max) * 100}%`, background: 'linear-gradient(90deg, #a9c8ff 0%, #024ad8 100%)' }}
                        />
                      </div>
                      <span className="num w-8 shrink-0 text-start text-[13px] font-bold text-brand"><AnimatedNumber value={n.count} /></span>
                    </div>
                  )
                })}
              </div>
            )}
            {neighborhoodStats.hotNeighborhoods.length >= 3 && (
              <div className="mt-4 pt-3.5 border-t border-[#eef1f5] flex items-center gap-2">
                <Flame size={15} className="text-brand shrink-0" strokeWidth={1.9} />
                <span className="text-[12.5px] text-charcoal">
                  3 השכונות המובילות מרכזות <strong className="font-semibold num"><AnimatedNumber value={neighborhoodStats.topThreeShare} suffix="%" /></strong> מכלל הנכסים באינדיקציה.
                </span>
              </div>
            )}
          </Card>

          <Card padded={false} className="flex flex-col flex-1 min-h-0">
            <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-hairline">
              <span className="text-[14.5px] font-bold text-ink">
                {cf.hasSelection() ? 'רשימה מפורטת — הנכסים בבחירה' : 'נכסים באינדיקציה'}
              </span>
              <span className="num text-[12.5px] text-subtle"><AnimatedNumber value={tableRows.length} /> נכסים</span>
            </div>
            {!cf.hasSelection() && (
              <p className="px-5 pt-3 text-[11.5px] text-subtle">לחיצה על שכונה, שלב או סטטוס בגרפים מסננת את הרשימה ומציגה את כל הנכסים בבחירה.</p>
            )}
            {tableRows.length === 0 ? (
              <EmptyState title="אין נכסים בבחירה הזו" />
            ) : (
              <div className="p-3 flex-1 min-h-0">
                <Table className="max-h-[440px] overflow-y-auto">
                  <Thead>
                    <Tr>
                      <Th className="sticky top-0 bg-canvas">נכס</Th>
                      <Th className="sticky top-0 bg-canvas">סוג עסק</Th>
                      <Th className="sticky top-0 bg-canvas">כתובת</Th>
                      <Th className="sticky top-0 bg-canvas">שכונה</Th>
                      <Th className="sticky top-0 bg-canvas">דירוג</Th>
                      <Th className="sticky top-0 bg-canvas">סטטוס סקר</Th>
                    </Tr>
                  </Thead>
                  <Tbody>
                    {tableRows.map(b => (
                      <Tr key={b.id}>
                        <Td className="font-semibold">{b.name || '—'}</Td>
                        <Td className="text-charcoal">{b.type || '—'}</Td>
                        <Td className="text-charcoal">{b.address || '—'}</Td>
                        <Td className="text-charcoal">{b.neighborhood || '—'}</Td>
                        <Td>{b.suspicionRating ? <Badge tone={RATING_TONE[b.suspicionRating] ?? 'neutral'}>{b.suspicionRating}</Badge> : '—'}</Td>
                        <Td className="text-charcoal text-[12.5px] whitespace-nowrap">{surveyStatusLabel(b)}</Td>
                      </Tr>
                    ))}
                  </Tbody>
                </Table>
              </div>
            )}
          </Card>
          </div>

          {/* Gap catches by source + donut + activity */}
          <div className="flex flex-col gap-5 min-h-0">
            <Card>
              <div className="flex items-baseline justify-between gap-3 mb-3">
                <span className="text-[14.5px] font-bold text-ink">תפיסת פערים לפי מקור</span>
                <span className="text-[11.5px] text-subtle"><span className="num font-semibold text-ink"><AnimatedNumber value={catchTotal} /></span> פערים שדווחו</span>
              </div>
              {catchTotal === 0 ? (
                <p className="text-[13px] text-graphite">עדיין לא דווחו פערים מהשטח.</p>
              ) : (
                <>
                  <div className="flex flex-col gap-3">
                    {catchRows.map(row => {
                      const item = chartItemProps(cf, 'catchSource', row.key, `${row.label}: ${row.total}`)
                      const pct = Math.round((row.total / catchTotal) * 100)
                      return (
                        <div key={row.key} {...item} className={`${item.className} flex items-center gap-3 rounded-md ${item['aria-pressed'] ? 'bg-brand/[0.06]' : ''}`}>
                          <span className="w-[84px] shrink-0 text-[13px] font-semibold text-ink">{row.label}</span>
                          <div className="flex-1 h-[22px] bg-canvas rounded-md overflow-hidden">
                            {/* Each segment carries its own count, so it keeps a minimum
                                width (and the bar grows to fit) even for a single gap. */}
                            <div
                              className="bar-grow flex h-full transition-[width] duration-500 ease-out"
                              style={{ width: `${(row.total / catchMax) * 100}%`, minWidth: `${gapTypesShown.filter(t => row.byType.has(t.key)).length * 26}px` }}
                            >
                              {gapTypesShown.map(t => {
                                const n = row.byType.get(t.key) ?? 0
                                return n > 0 && (
                                  <span
                                    key={t.key}
                                    title={`${t.key}: ${n}`}
                                    className="num flex items-center justify-center h-full min-w-[26px] text-[11.5px] font-bold"
                                    style={{ flex: `${n} 1 0`, background: t.color, color: t.text }}
                                  >
                                    {n}
                                  </span>
                                )
                              })}
                            </div>
                          </div>
                          <span className="w-[72px] shrink-0 text-start text-[13px]">
                            <span className="num font-bold text-ink"><AnimatedNumber value={row.total} /></span>
                            <span className="num text-[11.5px] text-subtle ms-1">({pct}%)</span>
                          </span>
                        </div>
                      )
                    })}
                  </div>
                  <div className="flex items-center gap-x-4 gap-y-1.5 flex-wrap mt-3.5 pt-3 border-t border-[#eef1f5]">
                    {gapTypesShown.map(t => (
                      <span key={t.key} className="flex items-center gap-1.5 text-[12px] text-charcoal">
                        <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: t.color }} />
                        {t.key}
                      </span>
                    ))}
                  </div>
                </>
              )}
            </Card>

            <Card>
              <div className="text-[14.5px] font-bold text-ink mb-3">פילוח סקר — נכסים באינדיקציה</div>
              <div className="flex items-center gap-4">
                <svg width="104" height="104" viewBox="0 0 42 42" className="shrink-0">
                  <circle cx="21" cy="21" r="15.9" fill="none" stroke="#f1f3f6" strokeWidth="6" />
                  {pipelineArcs.map(arc => {
                    const item = chartItemProps(cf, 'pipeline', arc.key, `${arc.label}: ${arc.count}`)
                    return (
                    <circle
                      key={arc.key}
                      {...item}
                      className={`${item.className} donut-arc`}
                      tabIndex={arc.pct > 0 ? 0 : -1}
                      cx="21" cy="21" r="15.9" fill="none"
                      stroke={arc.color} strokeWidth="6"
                      style={{ strokeDasharray: `${arc.pct} ${100 - arc.pct}`, strokeDashoffset: arc.dashoffset, pointerEvents: arc.pct > 0 ? undefined : 'none' }}
                      transform="rotate(-90 21 21)"
                    />
                    )
                  })}
                  <text x="21" y="20.4" textAnchor="middle" style={{ font: "700 6px var(--font-num)", fill: '#0f1a28' }}><AnimatedNumber value={pipelineTotal} /></text>
                  <text x="21" y="25" textAnchor="middle" style={{ font: "400 2.9px var(--font-sans)", fill: '#7c8ba0' }}>נכסים</text>
                </svg>
                <div className="flex flex-col gap-2">
                  {pipelineSegments.map(seg => {
                    const item = chartItemProps(cf, 'pipeline', seg.key, `${seg.label}: ${seg.count}`)
                    return (
                    <div key={seg.key} {...item} className={`${item.className} flex items-center gap-2.5 rounded px-1 -mx-1 ${item['aria-pressed'] ? 'bg-brand/[0.06]' : ''}`}>
                      <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: seg.color }} />
                      <span className="text-[12.5px] text-charcoal">{seg.label}</span>
                      <span className="num text-[12.5px] font-bold text-ink"><AnimatedNumber value={seg.count} /></span>
                    </div>
                    )
                  })}
                </div>
              </div>
            </Card>

            <Card className="flex-1 min-h-0">
              <div className="text-[14.5px] font-bold text-ink mb-3">פעילות אחרונה</div>
              {recentSessions.length === 0 ? (
                <p className="text-sm text-graphite">אין עדיין דוחות שהועלו.</p>
              ) : (
                <div className="flex flex-col gap-3">
                  {recentSessions.map(s => (
                    <div key={s.id} className="flex gap-2.5">
                      <span className="w-[26px] h-[26px] rounded-[7px] bg-brand/10 flex items-center justify-center shrink-0">
                        <FileText size={14} className="text-brand" strokeWidth={2.1} />
                      </span>
                      <div className="min-w-0">
                        <div className="text-[12.5px] leading-snug text-ink">
                          נוספו <strong className="font-semibold num">{s.totalCount}</strong> נכסים מהקובץ <span className="font-medium">{s.fileName}</span>
                        </div>
                        <div className="text-[11px] text-subtle mt-0.5">{timeAgo(s.uploadDate)}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>

        {canEdit && (
          <div
            className="rounded-xl p-5 flex items-center justify-between gap-6 flex-wrap"
            style={{ background: 'linear-gradient(180deg, var(--color-chrome) 0%, var(--color-chrome-deep) 100%)' }}
          >
            <div>
              <div className="text-white font-bold text-base">מוכן להעלאת דוח חדש?</div>
              <div className="flex items-center gap-1.5 text-chrome-graphite text-sm mt-1">
                <Upload size={13} strokeWidth={2} />
                הוסף נתונים חדשים למערכת בקלות
              </div>
            </div>
            <Button href="/upload" variant="onDark" className="shrink-0">העלאת דוח חדש</Button>
          </div>
        )}
      </div>
    </AppShell>
  )
}
