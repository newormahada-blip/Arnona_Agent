'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { Send, Clock, ClipboardCheck, CheckCircle2 } from 'lucide-react'
import { AppShell } from '@/components/AppShell'
import { useRequireRole } from '@/lib/useRequireRole'
import type { Business, SurveyRound } from '@/lib/types'
import { fetchRounds, roundKey, roundLabel, formatRoundDate, NO_ROUND, ROUND_STATUS_LABEL } from '@/lib/surveyRounds'
import { useBusinesses } from '@/lib/useBusinesses'
import { Card, StatCard, Badge, Table, Thead, Tbody, Tr, Th, Td, EmptyState, CrossFilterBar, AnimatedNumber, LoadingMoreBanner, PageSkeleton } from '@/components/ui'
import { useCrossFilter, chartItemProps } from '@/lib/useCrossFilter'
import type { BadgeTone } from '@/components/ui'

const RESULT_LABELS: Record<string, string> = {
  'נמצא פער שטח + סיווג': 'פער שטח + סיווג',
  'נמצא פער בסיווג': 'פער בסיווג',
  'נמצא פער שטח': 'פער שטח',
  'לא נמצא עסק/פער שטח': 'לא נמצא עסק / פער',
}
const RESULT_COLORS: Record<string, string> = {
  'נמצא פער שטח + סיווג': '#c8102e',
  'נמצא פער בסיווג': '#c2410c',
  'נמצא פער שטח': '#a16207',
  'לא נמצא עסק/פער שטח': '#0f7a4a',
}
const RATING_TONE: Record<string, BadgeTone> = { 'גבוה': 'high', 'בינוני': 'mid' }

// Cross-filter dimension for the results donut — clicking a result narrows
// the KPIs and the pending table to properties with that result.
const SURVEY_DIMS = {
  result: (b: Business) => b.surveyResultDetail,
  // Only properties sent to the surveyor take part in the per-neighborhood
  // catch table, so only they carry a neighborhood value here.
  neighborhood: (b: Business) => (b.sentToInspector === 'נשלח לסוקר' && b.neighborhood) || null,
  // Field-trip round, likewise only for properties sent to the surveyor.
  round: (b: Business) => (b.sentToInspector === 'נשלח לסוקר' ? roundKey(b) : null),
}
const DIM_LABELS = { result: 'ממצא', neighborhood: 'שכונה', round: 'סבב' }
const NO_NEIGHBORHOOD = 'ללא שכונה'

// Catch rate per neighborhood: of what was sent to the surveyor, how much
// came back and how much of it was an actual catch (a gap found). The rate
// is catches out of what was *sent*, matching the dashboard's אחוז תפיסה.
function catchByNeighborhood(businesses: Business[]) {
  const rows = new Map<string, { sent: number; reported: number; caught: number }>()
  businesses.forEach(b => {
    if (b.sentToInspector !== 'נשלח לסוקר') return
    const key = b.neighborhood || NO_NEIGHBORHOOD
    const row = rows.get(key) ?? { sent: 0, reported: 0, caught: 0 }
    row.sent += 1
    if (b.surveyResultDetail) {
      row.reported += 1
      if (b.surveyResultDetail !== 'לא נמצא עסק/פער שטח') row.caught += 1
    }
    rows.set(key, row)
  })
  return [...rows.entries()]
    .map(([neighborhood, r]) => ({ neighborhood, ...r, pct: r.sent > 0 ? Math.round((r.caught / r.sent) * 100) : 0 }))
    .sort((a, b) => b.sent - a.sent || b.caught - a.caught)
}

// The same numbers per field-trip round, newest round first ("ללא סבב" last):
// how each trip did on its own.
function catchByRound(businesses: Business[]) {
  const rows = new Map<string, { sent: number; reported: number; caught: number }>()
  businesses.forEach(b => {
    if (b.sentToInspector !== 'נשלח לסוקר') return
    const key = roundKey(b)
    const row = rows.get(key) ?? { sent: 0, reported: 0, caught: 0 }
    row.sent += 1
    if (b.surveyResultDetail) {
      row.reported += 1
      if (b.surveyResultDetail !== 'לא נמצא עסק/פער שטח') row.caught += 1
    }
    rows.set(key, row)
  })
  const order = (k: string) => (k === NO_ROUND ? -1 : Number(k))
  return [...rows.entries()]
    .map(([round, r]) => ({
      round, ...r,
      completionPct: r.sent > 0 ? Math.round((r.reported / r.sent) * 100) : 0,
      pct: r.sent > 0 ? Math.round((r.caught / r.sent) * 100) : 0,
    }))
    .sort((a, b) => order(b.round) - order(a.round))
}

function computeStats(businesses: Business[]) {
  const sent = businesses.filter(b => b.sentToInspector === 'נשלח לסוקר')
  const reported = sent.filter(b => b.surveyResultDetail)
  const pending = sent.filter(b => !b.surveyResultDetail)
  const gapFound = reported.filter(b => b.surveyResultDetail !== 'לא נמצא עסק/פער שטח')
  const completionPct = sent.length > 0 ? Math.round((reported.length / sent.length) * 100) : 0
  const catchPct = sent.length > 0 ? Math.round((gapFound.length / sent.length) * 100) : 0

  const breakdown = new Map<string, number>()
  reported.forEach(b => {
    const key = b.surveyResultDetail as string
    breakdown.set(key, (breakdown.get(key) ?? 0) + 1)
  })
  // Fixed order with zero-count results kept, so donut arcs keep stable
  // keys and positions and can sweep between states when cross-filtering.
  const resultSegments = Object.keys(RESULT_LABELS)
    .map(key => ({ key, count: breakdown.get(key) ?? 0, label: RESULT_LABELS[key], color: RESULT_COLORS[key] ?? '#7c8ba0' }))

  return { sent, reported, pending, gapFound, completionPct, catchPct, resultSegments }
}

export default function SurveyTrackingPage() {
  const ready = useRequireRole(['employee', 'manager'])
  const { businesses, loading, loadingMore } = useBusinesses()


  const cf = useCrossFilter(businesses, SURVEY_DIMS)
  const stats = useMemo(() => computeStats(cf.filtered), [cf.filtered])
  // The donut ignores its own selection so all results stay visible, with
  // the picked one highlighted.
  const resultFiltered = cf.filteredExcept('result')
  const donut = useMemo(() => computeStats(resultFiltered), [resultFiltered])
  const neighborhoodFiltered = cf.filteredExcept('neighborhood')
  const neighborhoodRows = useMemo(() => catchByNeighborhood(neighborhoodFiltered), [neighborhoodFiltered])
  const roundFiltered = cf.filteredExcept('round')
  const roundRows = useMemo(() => catchByRound(roundFiltered), [roundFiltered])
  const [rounds, setRounds] = useState<Map<string, SurveyRound>>(new Map())
  useEffect(() => {
    fetchRounds().then(list => setRounds(new Map(list.map(r => [String(r.number), r]))))
  }, [])

  const arcs = donut.resultSegments.reduce<{ list: (typeof donut.resultSegments[number] & { pct: number; dashoffset: number })[]; offset: number }>(
    (acc, seg) => {
      const pct = donut.reported.length > 0 ? (seg.count / donut.reported.length) * 100 : 0
      acc.list.push({ ...seg, pct, dashoffset: -acc.offset })
      acc.offset += pct
      return acc
    },
    { list: [], offset: 0 }
  ).list

  if (!ready) return null

  if (loading) {
    return (
      <AppShell title="מעקב תוצאות סקר">
        <PageSkeleton />
      </AppShell>
    )
  }

  return (
    <AppShell title="מעקב תוצאות סקר" subtitle="מה קרה עם הנכסים שנשלחו לשטח">
      <div className="flex flex-col gap-5">
        <LoadingMoreBanner progress={loadingMore} />
        <CrossFilterBar cf={cf} dimLabels={DIM_LABELS} valueLabel={(dim, v) => dim === 'result' ? RESULT_LABELS[v] ?? v : dim === 'round' && v !== NO_ROUND ? roundLabel(Number(v)) : v} />

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            label="נשלחו לסוקר"
            value={<span className="num"><AnimatedNumber value={stats.sent.length} /></span>}
            icon={<Send size={16} className="text-subtle" strokeWidth={1.8} />}
          />
          <StatCard
            label="ממתינים לדיווח"
            value={<span className="num text-mid"><AnimatedNumber value={stats.pending.length} /></span>}
            icon={<Clock size={16} className="text-subtle" strokeWidth={1.8} />}
          />
          <StatCard
            label="דווחו מהשטח"
            value={<span className="num"><AnimatedNumber value={stats.reported.length} /></span>}
            icon={<ClipboardCheck size={16} className="text-subtle" strokeWidth={1.8} />}
            footer={<span className="text-[12px] text-subtle"><span className="num"><AnimatedNumber value={stats.completionPct} suffix="%" /></span> שיעור השלמה</span>}
          />
          <StatCard
            tone="brand"
            label="אחוז תפיסה"
            value={<span className="num"><AnimatedNumber value={stats.catchPct} suffix="%" /></span>}
            icon={<CheckCircle2 size={16} className="text-[#b9cdf7]" strokeWidth={1.8} />}
            footer={stats.sent.length > 0 && (
              <span className="text-[12px] text-[#a9c1f4]">
                <span className="num"><AnimatedNumber value={stats.gapFound.length} /></span> תפיסות מתוך <span className="num"><AnimatedNumber value={stats.sent.length} /></span> שנשלחו
              </span>
            )}
          />
        </div>

        <Card>
          <div className="flex items-center justify-between mb-4">
            <span className="text-[14.5px] font-bold text-ink">פילוח ממצאי הסקר</span>
            <Link href="/businesses" className="text-[12.5px] font-semibold text-brand hover:text-brand-deep">כל הנכסים ←</Link>
          </div>
          {donut.reported.length === 0 ? (
            <EmptyState title="עדיין אין תוצאות סקר שדווחו" description="ברגע שסוקר ידווח ממצא, הפילוח יופיע כאן." />
          ) : (
            <div className="flex items-center gap-6 max-w-sm">
              <svg width="112" height="112" viewBox="0 0 42 42" className="shrink-0">
                <circle cx="21" cy="21" r="15.9" fill="none" stroke="#f1f3f6" strokeWidth="6.5" />
                {arcs.map(arc => {
                  const item = chartItemProps(cf, 'result', arc.key, `${arc.label}: ${arc.count}`)
                  return (
                  <circle
                    key={arc.key}
                    {...item}
                    className={`${item.className} donut-arc`}
                    tabIndex={arc.pct > 0 ? 0 : -1}
                    cx="21" cy="21" r="15.9" fill="none"
                    stroke={arc.color} strokeWidth="6.5"
                    style={{ strokeDasharray: `${arc.pct} ${100 - arc.pct}`, strokeDashoffset: arc.dashoffset, pointerEvents: arc.pct > 0 ? undefined : 'none' }}
                    transform="rotate(-90 21 21)"
                  />
                  )
                })}
                <text x="21" y="20.4" textAnchor="middle" style={{ font: "700 6px var(--font-num)", fill: '#0f1a28' }}><AnimatedNumber value={donut.reported.length} /></text>
                <text x="21" y="25" textAnchor="middle" style={{ font: "400 2.9px var(--font-sans)", fill: '#7c8ba0' }}>דיווחים</text>
              </svg>
              <div className="flex flex-col gap-2.5">
                {donut.resultSegments.map(seg => {
                  const item = chartItemProps(cf, 'result', seg.key, `${seg.label}: ${seg.count}`)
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
          )}
        </Card>

        {cf.hasSelection() && (
          <Card padded={false} className="animate-fade-in">
            <div className="flex items-center justify-between px-5 py-4 border-b border-hairline">
              <span className="text-[14.5px] font-bold text-ink">רשימה מפורטת — הנכסים בבחירה</span>
              <span className="num text-[12.5px] text-subtle"><AnimatedNumber value={stats.sent.length} /> נכסים</span>
            </div>
            {stats.sent.length === 0 ? (
              <EmptyState title="אין נכסים שנשלחו לסוקר בבחירה הזו" />
            ) : (
              <Table>
                <Thead>
                  <Tr>
                    <Th>נכס</Th>
                    <Th>סוג עסק</Th>
                    <Th>כתובת</Th>
                    <Th>שכונה</Th>
                    <Th>סבב</Th>
                    <Th>ממצא</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {stats.sent.map(b => (
                    <Tr key={b.id}>
                      <Td className="font-semibold">{b.name}</Td>
                      <Td className="text-charcoal">{b.type || '—'}</Td>
                      <Td className="text-charcoal">{b.address}</Td>
                      <Td className="text-charcoal">{b.neighborhood || '—'}</Td>
                      <Td className="num text-charcoal">{b.surveyRound ?? '—'}</Td>
                      <Td>
                        {b.surveyResultDetail ? (
                          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-charcoal">
                            <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: RESULT_COLORS[b.surveyResultDetail] ?? '#7c8ba0' }} />
                            {RESULT_LABELS[b.surveyResultDetail] ?? b.surveyResultDetail}
                          </span>
                        ) : (
                          <Badge tone="neutral">ממתין לדיווח</Badge>
                        )}
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            )}
          </Card>
        )}

        <Card padded={false}>
          <div className="flex items-center justify-between px-5 py-4 border-b border-hairline">
            <span className="text-[14.5px] font-bold text-ink">תוצאות לפי סבב יציאה לשטח</span>
            <span className="text-[11.5px] text-subtle">כל סבב בנפרד · לחיצה על סבב מסננת את כל העמוד</span>
          </div>
          {roundRows.length === 0 ? (
            <EmptyState title="עדיין לא נשלחו נכסים לסוקר" />
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>סבב</Th>
                  <Th>נשלח</Th>
                  <Th>נשלחו</Th>
                  <Th>דווחו</Th>
                  <Th>נתפסו</Th>
                  <Th>אחוז תפיסה</Th>
                </Tr>
              </Thead>
              <Tbody>
                {roundRows.map(r => {
                  const info = rounds.get(r.round)
                  const label = r.round === NO_ROUND ? NO_ROUND : roundLabel(Number(r.round))
                  const item = chartItemProps(cf, 'round', r.round, `${label}: ${r.caught} מתוך ${r.sent}`)
                  return (
                    <Tr key={r.round} {...item} className={`${item.className} ${item['aria-pressed'] ? 'bg-brand/[0.06]' : ''}`}>
                      <Td className="font-semibold">
                        {label}
                        {info && <span className="ms-1.5 text-[11px] font-semibold text-graphite">· {ROUND_STATUS_LABEL[info.status]}</span>}
                        {info?.note && <span className="block text-[11.5px] font-normal text-subtle">{info.note}</span>}
                      </Td>
                      <Td className="num text-charcoal">{info?.sentAt ? formatRoundDate(info.sentAt) : '—'}</Td>
                      <Td className="num">{r.sent}</Td>
                      <Td className="num">{r.reported} <span className="text-[11.5px] text-subtle">({r.completionPct}%)</span></Td>
                      <Td className="num font-semibold text-ink">{r.caught}</Td>
                      <Td>
                        <div className="flex items-center gap-2.5">
                          <div className="w-20 h-1.5 bg-canvas rounded-full overflow-hidden">
                            <span className="bar-grow block h-full bg-brand-light rounded-full transition-[width] duration-500 ease-out" style={{ width: `${r.pct}%` }} />
                          </div>
                          <span className="num text-[12.5px] font-bold text-brand">{r.pct}%</span>
                        </div>
                      </Td>
                    </Tr>
                  )
                })}
              </Tbody>
            </Table>
          )}
        </Card>

        <Card padded={false}>
          <div className="flex items-center justify-between px-5 py-4 border-b border-hairline">
            <span className="text-[14.5px] font-bold text-ink">אחוז תפיסה לפי שכונה</span>
            <span className="text-[11.5px] text-subtle">כמה שלחנו, כמה דווחו וכמה נתפסו · לחיצה על שכונה מציגה את הנכסים</span>
          </div>
          {neighborhoodRows.length === 0 ? (
            <EmptyState title="עדיין לא נשלחו נכסים לסוקר" />
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>שכונה</Th>
                  <Th>נשלחו</Th>
                  <Th>דווחו</Th>
                  <Th>נתפסו</Th>
                  <Th>אחוז תפיסה</Th>
                </Tr>
              </Thead>
              <Tbody>
                {neighborhoodRows.map(r => {
                  // Properties without a neighborhood can't be cross-filtered
                  // (they have no value on that dimension), so that row is static.
                  const clickable = r.neighborhood !== NO_NEIGHBORHOOD
                  const item = clickable ? chartItemProps(cf, 'neighborhood', r.neighborhood, `${r.neighborhood}: ${r.caught} מתוך ${r.sent}`) : null
                  return (
                    <Tr key={r.neighborhood} {...(item ?? {})} className={`${item?.className ?? ''} ${item?.['aria-pressed'] ? 'bg-brand/[0.06]' : ''}`}>
                      <Td className="font-semibold">{r.neighborhood}</Td>
                      <Td className="num">{r.sent}</Td>
                      <Td className="num">{r.reported}</Td>
                      <Td className="num font-semibold text-ink">{r.caught}</Td>
                      <Td>
                        <div className="flex items-center gap-2.5">
                          <div className="w-20 h-1.5 bg-canvas rounded-full overflow-hidden">
                            <span className="bar-grow block h-full bg-brand-light rounded-full transition-[width] duration-500 ease-out" style={{ width: `${r.pct}%` }} />
                          </div>
                          <span className="num text-[12.5px] font-bold text-brand">{r.pct}%</span>
                        </div>
                      </Td>
                    </Tr>
                  )
                })}
              </Tbody>
            </Table>
          )}
        </Card>

        <Card padded={false} className="flex-1 min-h-0">
          <div className="flex items-center justify-between px-5 py-4 border-b border-hairline">
            <span className="text-[14.5px] font-bold text-ink">תיקים פתוחים — ממתינים לדיווח</span>
            <span className="num text-[12.5px] text-subtle"><AnimatedNumber value={stats.pending.length} /></span>
          </div>
          {stats.pending.length === 0 ? (
            <EmptyState title="אין תיקים פתוחים כרגע" description="כל הנכסים שנשלחו לסוקר קיבלו דיווח." />
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>נכס</Th>
                  <Th>שכונה</Th>
                  <Th>סבב</Th>
                  <Th>דירוג</Th>
                </Tr>
              </Thead>
              <Tbody>
                {stats.pending.map(b => (
                  <Tr key={b.id}>
                    <Td className="font-semibold">{b.name}</Td>
                    <Td className="text-charcoal">{b.neighborhood || '—'}</Td>
                    <Td className="num text-charcoal">{b.surveyRound ?? '—'}</Td>
                    <Td><Badge tone={RATING_TONE[b.suspicionRating] ?? 'neutral'}>{b.suspicionRating}</Badge></Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          )}
        </Card>
      </div>
    </AppShell>
  )
}
