import { supabase } from './supabase'
import { NOT_SENT } from './surveyStatus'
import type { Business, RoundStatus, SurveyRound } from './types'

// Field-trip rounds (סבבי יציאה לשטח), table survey_rounds, managed on the
// "ניהול סבבים" page. A round is planned first: properties are assigned to it
// while it is 'planning' and stay "לא נשלח". Sending the round marks all of
// them "נשלח לסוקר" at once; finishing it locks it.
//
// The rule every change here keeps: a property in a round has the status the
// round implies (planning → not sent, sent/done → "נשלח לסוקר"). Giving it any
// other status takes it out of the round.

export const NO_ROUND = 'ללא סבב'
export const SENT = 'נשלח לסוקר'

export const ROUND_STATUS_LABEL: Record<RoundStatus, string> = {
  planning: 'בתכנון',
  sent: 'נשלח לסקירת שטח',
  done: 'הסתיים',
}

/** Rounds that can still take properties. */
export const isOpenRound = (r: SurveyRound | undefined): boolean => !!r && r.status !== 'done'

export const roundLabel = (n: number | null | undefined): string => (n ? `סבב ${n}` : NO_ROUND)

/** Filter/group value for a property: its round number as text, or NO_ROUND. */
export const roundKey = (b: Business): string => (b.surveyRound ? String(b.surveyRound) : NO_ROUND)

/** "YYYY-MM-DD" → "D.M.YYYY"; empty stays empty. */
export function formatRoundDate(date: string): string {
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${parseInt(m[3])}.${parseInt(m[2])}.${m[1]}` : date
}

type Patch = Pick<Business, 'sentToInspector' | 'surveyRound'>
type Result<T> = { ok: T } | { error: string }

// An `.in('id', ids)` filter puts every id in the request URL, which stops
// working once the list is a few hundred long — so updates go in chunks.
const CHUNK_SIZE = 100

async function updateBusinesses(ids: string[], patch: Patch): Promise<string | null> {
  const row = { sent_to_inspector: patch.sentToInspector, survey_round: patch.surveyRound }
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const { error } = await supabase.from('businesses').update(row).in('id', ids.slice(i, i + CHUNK_SIZE))
    if (error) return error.message
  }
  return null
}

/** Local "today" as YYYY-MM-DD (the database would use UTC). */
function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** All rounds, newest (highest number) first. Empty on failure. */
export async function fetchRounds(): Promise<SurveyRound[]> {
  const { data, error } = await supabase
    .from('survey_rounds')
    .select('number, status, sent_at, note, created_at')
    .order('number', { ascending: false })
  if (error || !data) return []
  return data.map(r => ({
    number: r.number,
    status: (r.status ?? 'sent') as RoundStatus,
    sentAt: r.sent_at ?? '',
    note: r.note ?? '',
    createdAt: r.created_at ?? '',
  }))
}

/** Opens the next round (one above the highest number), in planning. */
export async function createRound(rounds: SurveyRound[], note = ''): Promise<Result<SurveyRound>> {
  const number = Math.max(0, ...rounds.map(r => r.number)) + 1
  const row = { number, status: 'planning', sent_at: null, note: note.trim() }
  const { data, error } = await supabase.from('survey_rounds').insert(row).select('created_at').single()
  if (error) return { error: error.message }
  return { ok: { number, status: 'planning', sentAt: '', note: row.note, createdAt: data?.created_at ?? new Date().toISOString() } }
}

export async function updateRoundNote(number: number, note: string): Promise<string | null> {
  const { error } = await supabase.from('survey_rounds').update({ note: note.trim() }).eq('number', number)
  return error?.message ?? null
}

/**
 * Deletes a round; its properties go to "ללא סבב". By default they also go
 * back to "לא נשלח" (as if the round never went out); with keepSent, the
 * properties of a round that already went out stay "נשלח לסוקר" on their own.
 * Survey results are kept either way. Returns the patch applied to them.
 */
export async function deleteRound(round: SurveyRound, members: string[], keepSent = false): Promise<Result<Patch>> {
  const patch: Patch = { sentToInspector: keepSent && round.status !== 'planning' ? SENT : null, surveyRound: null }
  const err = await updateBusinesses(members, patch)
  if (err) return { error: err }
  const { error } = await supabase.from('survey_rounds').delete().eq('number', round.number)
  return error ? { error: error.message } : { ok: patch }
}

/**
 * Sends a planned round to the field: the round gets today's date and every
 * property in it becomes "נשלח לסוקר". Returns the updated round.
 */
export async function sendRound(round: SurveyRound, members: string[]): Promise<Result<SurveyRound>> {
  if (round.status !== 'planning') return { error: 'הסבב כבר נשלח' }
  const sentAt = today()
  const err = await updateBusinesses(members, { sentToInspector: SENT, surveyRound: round.number })
  if (err) return { error: err }
  const { error } = await supabase.from('survey_rounds').update({ status: 'sent', sent_at: sentAt }).eq('number', round.number)
  if (error) return { error: error.message }
  return { ok: { ...round, status: 'sent', sentAt } }
}

/** Closes a round that went out: it can't take new properties any more. */
export async function finishRound(round: SurveyRound): Promise<Result<SurveyRound>> {
  if (round.status !== 'sent') return { error: 'אפשר לסיים רק סבב שנשלח לסקירת שטח' }
  const { error } = await supabase.from('survey_rounds').update({ status: 'done' }).eq('number', round.number)
  if (error) return { error: error.message }
  return { ok: { ...round, status: 'done' } }
}

/**
 * Puts properties in a round (or, with null, takes them out of theirs). A
 * property joining a planned round is "לא נשלח" until the round goes out; one
 * joining a round that's already in the field is "נשלח לסוקר" right away; one
 * taken out of a round goes back to "לא נשלח". Returns the patch applied to
 * every one of them.
 */
export async function assignToRound(ids: string[], round: SurveyRound | null): Promise<Result<Patch>> {
  if (round && !isOpenRound(round)) return { error: `${roundLabel(round.number)} הסתיים ולא ניתן להוסיף אליו נכסים` }
  const patch: Patch = {
    surveyRound: round?.number ?? null,
    sentToInspector: round?.status === 'sent' ? SENT : null,
  }
  const err = await updateBusinesses(ids, patch)
  return err ? { error: err } : { ok: patch }
}

/** The status a property needs to stay in the given round. */
function statusForRound(round: SurveyRound | undefined): Business['sentToInspector'] {
  return round?.status === 'planning' ? null : SENT
}

const sameStatus = (a: Business['sentToInspector'], b: Business['sentToInspector']) =>
  (a ?? NOT_SENT) === (b ?? NOT_SENT)

/**
 * Sets the surveyor status of properties. A property whose new status doesn't
 * match its round (see statusForRound) leaves the round. Returns the patch per
 * property id.
 */
export async function setSurveyorStatus(
  props: Business[],
  status: NonNullable<Business['sentToInspector']>,
  rounds: SurveyRound[],
): Promise<Result<Map<string, Patch>>> {
  const sentToInspector = status === NOT_SENT ? null : status
  const byRound = new Map(rounds.map(r => [r.number, r]))
  const stay: string[] = []
  const leave: string[] = []
  const patches = new Map<string, Patch>()
  for (const b of props) {
    const keeps = !!b.surveyRound && sameStatus(statusForRound(byRound.get(b.surveyRound)), sentToInspector)
    ;(keeps ? stay : leave).push(b.id)
    patches.set(b.id, { sentToInspector, surveyRound: keeps ? b.surveyRound : null })
  }
  // Properties that keep their round only get the new status, so each one's
  // own round number is left as it is.
  for (let i = 0; i < stay.length; i += CHUNK_SIZE) {
    const { error } = await supabase.from('businesses').update({ sent_to_inspector: sentToInspector }).in('id', stay.slice(i, i + CHUNK_SIZE))
    if (error) return { error: error.message }
  }
  const err = await updateBusinesses(leave, { sentToInspector, surveyRound: null })
  return err ? { error: err } : { ok: patches }
}

/** Sets (or, with '', clears) the survey result of one property. */
export async function setSurveyResult(id: string, value: string): Promise<string | null> {
  const { error } = await supabase.from('businesses').update({ survey_result_detail: value || null }).eq('id', id)
  return error?.message ?? null
}
