// Séance « à placer » : le coach la propose sur une période (du … au …) et
// l'athlète choisit lui-même le jour dans cette période. Les premières séances
// à placer étaient proposées pour une semaine entière (flex_week = lundi, sans
// flex_from / flex_to) : leur période est alors du lundi au dimanche.
//
// flex_week reste le lundi de la semaine où commence la période : c'est la
// semaine qui la compte dans ses séances prévues tant qu'elle n'est pas placée.

export interface Period {
  from: string;
  to: string;
}

interface FlexLike {
  date: string;
  flex_week?: string | null;
  flex_from?: string | null;
  flex_to?: string | null;
  flex_placed?: number | null;
}

export function addDaysISO(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function mondayOfISO(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  return addDaysISO(iso, -((d.getUTCDay() + 6) % 7));
}

/** Période où l'athlète peut placer la séance (null : séance à jour fixé). */
export function flexRange(w: FlexLike): Period | null {
  if (!w.flex_week) return null;
  return { from: w.flex_from || w.flex_week, to: w.flex_to || addDaysISO(w.flex_week, 6) };
}

/**
 * La séance figure-t-elle dans le bac « à placer » de la semaine commençant
 * `monday` ? En attente : si sa période touche la semaine. Placée : si le jour
 * choisi est dans la semaine.
 */
export function inWeekTray(w: FlexLike, monday: string): boolean {
  const r = flexRange(w);
  if (!r) return false;
  const sunday = addDaysISO(monday, 6);
  if (w.flex_placed) return w.date >= monday && w.date <= sunday;
  return r.from <= sunday && r.to >= monday;
}

const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

/** « du 14 au 18 déc. », « du 28 déc. au 3 janv. », « le 14 déc. » */
export function periodLabel(p: Period): string {
  const a = new Date(`${p.from}T12:00:00Z`);
  const b = new Date(`${p.to}T12:00:00Z`);
  if (p.from === p.to) return `le ${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]}`;
  const sameMonth = a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear();
  return `du ${a.getUTCDate()}${sameMonth ? "" : ` ${MONTHS[a.getUTCMonth()]}`} au ${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]}`;
}

/** La période est-elle exactement la semaine du lundi donné ? */
export function isWholeWeek(p: Period, monday: string): boolean {
  return p.from === monday && p.to === addDaysISO(monday, 6);
}
