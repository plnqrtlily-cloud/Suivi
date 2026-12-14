import { dbGet, dbAll } from "./db";
import { CyclePhase, CycleEstimate, CycleSettings } from "./cycle-types";
import { daysUntil } from "./dates";

export type { CyclePhase, CycleEstimate, CycleSettings };
export { PHASE_LABELS } from "./cycle-types";

export async function getCycleSettings(athleteId: string): Promise<CycleSettings> {
  const row = await dbGet<CycleSettings>(`SELECT * FROM cycle_sharing_settings WHERE athlete_id = ?`, [athleteId]);
  return (
    row || {
      athlete_id: athleteId,
      share_with_coaches: 0,
      average_cycle_length_days: 28,
      average_period_length_days: 5,
      consent_given_at: null,
    }
  );
}

export async function getCycleEntries(athleteId: string, limit = 12) {
  return dbAll(`SELECT * FROM cycle_entries WHERE athlete_id = ? ORDER BY entry_date DESC LIMIT ?`, [
    athleteId,
    limit,
  ]);
}

// Estimation simple à partir du dernier début de règles connu et des moyennes
// renseignées par l'athlète — volontairement basique pour ce prototype (une
// vraie implémentation croiserait plusieurs cycles passés, cf. README).
export async function estimateCyclePhase(athleteId: string): Promise<CycleEstimate> {
  const settings = await getCycleSettings(athleteId);
  const lastStart = await dbGet<any>(
    `SELECT entry_date FROM cycle_entries WHERE athlete_id = ? AND entry_type = 'period_start' ORDER BY entry_date DESC LIMIT 1`,
    [athleteId]
  );

  if (!lastStart) {
    return { phase: "inconnue", dayOfCycle: null, lastPeriodStart: null };
  }

  // En jours calendaires depuis le début des règles (jour de Paris côté
  // serveur, cf. todayISO) ; jamais négatif, même pour une date saisie à l'avance.
  const len = Math.max(1, settings.average_cycle_length_days || 28);
  const elapsed = -daysUntil(String(lastStart.entry_date).slice(0, 10));
  const dayOfCycle = ((elapsed % len) + len) % len;

  let phase: CyclePhase;
  if (dayOfCycle < settings.average_period_length_days) {
    phase = "menstruelle";
  } else if (dayOfCycle < settings.average_cycle_length_days / 2 - 2) {
    phase = "folliculaire";
  } else if (dayOfCycle < settings.average_cycle_length_days / 2 + 2) {
    phase = "ovulatoire";
  } else {
    phase = "lutéale";
  }

  return { phase, dayOfCycle: dayOfCycle + 1, lastPeriodStart: lastStart.entry_date };
}

/** Débuts de règles connus (du plus récent au plus ancien), pour le calendrier. */
export async function getPeriodStarts(athleteId: string, limit = 24): Promise<string[]> {
  const rows = await dbAll<any>(
    `SELECT entry_date FROM cycle_entries WHERE athlete_id = ? AND entry_type = 'period_start' ORDER BY entry_date DESC LIMIT ?`,
    [athleteId, limit]
  );
  return rows.map((r) => String(r.entry_date).slice(0, 10));
}
