import { parseExtras } from "./effort-tests";
import { estimateOneRm } from "./one-rm";
import { dbGet, dbAll } from "./db";
import type { Checkin } from "./checkin-types";
import type { AvailabilitySlot } from "./time-of-day";
import { computePlanStatus, type PlanStatus } from "./billing";

// workouts.time est soit une heure "HH:MM" soit un créneau (morning/midday/
// afternoon/evening, cf. lib/time-of-day.ts) quand le coach ne connaît pas
// l'heure exacte — cette expression lui donne une heure représentative pour
// que le tri chronologique en SQL les intercale correctement avec les heures
// précises, plutôt que de les faire toutes retomber en fin de tri (comparaison
// alphabétique d'un mot anglais contre "HH:MM").
export const TIME_SORT_SQL = `CASE w.time
  WHEN 'morning' THEN '08:00' WHEN 'midday' THEN '12:30'
  WHEN 'afternoon' THEN '15:00' WHEN 'evening' THEN '19:00'
  ELSE w.time END`;

export interface AthleteLink {
  link_id: string;
  athlete_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  status: string;
  invite_token: string | null;
  invite_email: string | null;
  invite_first_name?: string | null;
  invite_sent_at?: string | null;
  created_at?: string;
  avatar_path: string | null;
}

export async function getAthletesForCoach(coachId: string): Promise<AthleteLink[]> {
  return dbAll(
    `SELECT l.id as link_id, l.athlete_id, u.first_name, u.last_name, u.email, l.status, l.invite_token, l.invite_email, l.invite_first_name, l.invite_sent_at, l.created_at, u.avatar_path
     FROM coach_athlete_links l
     LEFT JOIN users u ON u.id = l.athlete_id
     WHERE l.coach_id = ? AND l.status != 'revoked'
     ORDER BY l.created_at DESC`,
    [coachId]
  );
}

export interface Team {
  id: string;
  coach_id: string;
  name: string;
  sport: string;
  created_at: string;
  member_count: number;
}

export async function getTeamCountForCoach(coachId: string): Promise<number> {
  const row = await dbGet<{ count: number }>(`SELECT COUNT(*) as count FROM teams WHERE coach_id = ?`, [coachId]);
  return row?.count ?? 0;
}

export async function getTeamsForCoach(coachId: string): Promise<Team[]> {
  return dbAll(
    `SELECT t.id, t.coach_id, t.name, t.sport, t.created_at,
            (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) as member_count
     FROM teams t
     WHERE t.coach_id = ?
     ORDER BY t.created_at DESC`,
    [coachId]
  );
}

export interface TeamMemberRow {
  member_id: string;
  athlete_id: string;
  first_name: string;
  last_name: string;
  avatar_path: string | null;
  position: string;
}

export interface TeamWithMembers {
  id: string;
  coach_id: string;
  name: string;
  sport: string;
  created_at: string;
  members: TeamMemberRow[];
}

export async function getTeamWithMembers(teamId: string, coachId: string): Promise<TeamWithMembers | undefined> {
  const team = await dbGet<{ id: string; coach_id: string; name: string; sport: string; created_at: string }>(
    `SELECT id, coach_id, name, sport, created_at FROM teams WHERE id = ? AND coach_id = ?`,
    [teamId, coachId]
  );
  if (!team) return undefined;
  const members = await dbAll<TeamMemberRow>(
    `SELECT m.id as member_id, m.athlete_id, u.first_name, u.last_name, u.avatar_path, m.position
     FROM team_members m
     JOIN users u ON u.id = m.athlete_id
     WHERE m.team_id = ?
     ORDER BY m.created_at ASC`,
    [teamId]
  );
  return { ...team, members };
}

export interface AthleteTeamMembership {
  team_id: string;
  team_name: string;
  sport: string;
  position: string;
}

// Sens inverse de getTeamWithMembers : les équipes d'UN athlète, plutôt que
// les membres d'une équipe. Scopée par coach_id comme le reste des requêtes
// de la fiche athlète — un athlète peut en théorie être suivi par plusieurs
// coachs, on ne montre ici que les équipes du coach qui consulte.
export async function getTeamsForAthlete(athleteId: string, coachId: string): Promise<AthleteTeamMembership[]> {
  return dbAll(
    `SELECT t.id as team_id, t.name as team_name, t.sport, m.position
     FROM team_members m
     JOIN teams t ON t.id = m.team_id
     WHERE m.athlete_id = ? AND t.coach_id = ?
     ORDER BY t.created_at ASC`,
    [athleteId, coachId]
  );
}

/** Offre + essai en cours — cf. src/lib/billing.ts pour ce que chaque état permet. */
export async function getCoachPlanStatus(coachId: string): Promise<PlanStatus> {
  const row = await dbGet<{ plan: string; created_at: string; email: string }>(
    `SELECT plan, created_at, email FROM users WHERE id = ?`,
    [coachId]
  );
  return computePlanStatus(row?.plan ?? "free", row?.created_at ?? new Date().toISOString(), row?.email);
}

export interface AdminCoachRow {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  plan: string;
  created_at: string;
  athlete_count: number;
}

/** Tous les coachs, pour la page /admin — cf. src/lib/billing.ts (ADMIN_EMAIL). */
export async function getAllCoaches(): Promise<AdminCoachRow[]> {
  return dbAll(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.plan, u.created_at,
       (SELECT COUNT(*) FROM coach_athlete_links l WHERE l.coach_id = u.id AND l.status != 'revoked') as athlete_count
     FROM users u WHERE u.role = 'coach' ORDER BY u.created_at DESC`
  );
}

export interface AdminUserRow {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: "coach" | "athlete";
  created_at: string;
  athlete_trial_start: string | null;
  coach_names: string | null;
}

// Tous les comptes, pour l'espace admin (suppression d'un compte).
export async function getAllUsersForAdmin(): Promise<AdminUserRow[]> {
  return dbAll(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.role, u.created_at, u.athlete_trial_start,
       (SELECT GROUP_CONCAT(c.first_name, ', ') FROM coach_athlete_links l JOIN users c ON c.id = l.coach_id
         WHERE l.athlete_id = u.id AND l.status = 'active') as coach_names
     FROM users u ORDER BY u.last_name COLLATE NOCASE, u.first_name COLLATE NOCASE`
  );
}

export interface CoachLink {
  link_id: string;
  coach_id: string;
  first_name: string;
  last_name: string;
  email: string;
}

export async function getCoachesForAthlete(athleteId: string): Promise<CoachLink[]> {
  return dbAll(
    `SELECT l.id as link_id, l.coach_id, u.first_name, u.last_name, u.email
     FROM coach_athlete_links l
     JOIN users u ON u.id = l.coach_id
     WHERE l.athlete_id = ? AND l.status = 'active'
     ORDER BY l.created_at DESC`,
    [athleteId]
  );
}

export interface Workout {
  id: string;
  /** Séance « à placer » : lundi de la semaine proposée (null sinon). */
  flex_week?: string | null;
  /** 0 = encore dans le bac, 1 = placée par l'athlète, null = séance ordinaire. */
  flex_placed?: number | null;
  /** Période où l'athlète peut la placer (null : la semaine de flex_week). */
  flex_from?: string | null;
  flex_to?: string | null;
  coach_id: string;
  athlete_id: string;
  sport: string;
  category: string;
  priority: string | null;
  title: string;
  date: string;
  time: string | null;
  duration_minutes: number | null;
  description: string | null;
  color: string;
  intervals_json: string | null;
  links_json: string | null;
  completion_photo_path: string | null;
  is_draft: number;
  status: string;
  rpe: number | null;
  athlete_feedback: string | null;
  actual_duration_minutes: number | null;
  distance_km: number | null;
  avg_hr: number | null;
  elevation_gain_m: number | null;
  avg_power_w: number | null;
  elapsed_minutes?: number | null;
  route_url?: string | null;
  reported_by: string | null;
  planned_rpe?: number | null;
  plan_json?: string | null;
  coach_validated_at?: string | null;
  /** Auteur quand l'athlète a ajouté la séance lui-même (NULL : le coach). */
  created_by?: string | null;
  coach_first_name?: string;
  coach_last_name?: string;
}

/**
 * Séances d'un athlète. Les brouillons sont EXCLUS par défaut : ils ne doivent
 * jamais apparaître côté athlète. Seules les vues coach passent
 * includeDrafts = true.
 */
export async function getWorkoutsForAthlete(
  athleteId: string,
  fromDate?: string,
  toDate?: string,
  includeDrafts = false
): Promise<Workout[]> {
  // Les séances « à placer » encore dans le bac n'ont pas de vrai jour : elles
  // sont lues à part (getWorkoutsToPlace).
  const draftClause = (includeDrafts ? "" : " AND w.is_draft = 0") + " AND COALESCE(w.flex_placed, 1) = 1";
  if (fromDate && toDate) {
    return dbAll(
      `SELECT w.*, u.first_name as coach_first_name, u.last_name as coach_last_name
       FROM workouts w JOIN users u ON u.id = w.coach_id
       WHERE w.athlete_id = ? AND w.date BETWEEN ? AND ?${draftClause}
       ORDER BY w.date ASC, ${TIME_SORT_SQL} ASC`,
      [athleteId, fromDate, toDate]
    );
  }
  return dbAll(
    `SELECT w.*, u.first_name as coach_first_name, u.last_name as coach_last_name
     FROM workouts w JOIN users u ON u.id = w.coach_id
     WHERE w.athlete_id = ?${draftClause}
     ORDER BY w.date ASC, ${TIME_SORT_SQL} ASC`,
    [athleteId]
  );
}

// Prochain objectif/événement à venir (compte à rebours de l'écran d'accueil
// athlète) — priorité A avant B avant C à date égale, sinon la date la plus
// proche l'emporte.
export async function getNextGoalForAthlete(athleteId: string, fromDate: string): Promise<Workout | undefined> {
  return dbGet(
    `SELECT * FROM workouts
     WHERE athlete_id = ? AND category IN ('objectif','evenement') AND date >= ?
     ORDER BY date ASC, CASE priority WHEN 'A' THEN 0 WHEN 'B' THEN 1 WHEN 'C' THEN 2 ELSE 3 END ASC
     LIMIT 1`,
    [athleteId, fromDate]
  );
}

export async function getWorkoutById(id: string): Promise<Workout | undefined> {
  return dbGet(
    `SELECT w.*, u.first_name as coach_first_name, u.last_name as coach_last_name
     FROM workouts w JOIN users u ON u.id = w.coach_id
     WHERE w.id = ?`,
    [id]
  );
}

export async function getBlocksForWorkout(workoutId: string) {
  // Exercices et séries lus en parallèle (un seul aller-retour vers la base).
  const [blocks, sets] = await Promise.all([
    dbAll<any>(
      `SELECT b.*, r.title as resource_title, r.type as resource_type, r.mime_type as resource_mime_type, r.description as resource_description,
              r.file_path as resource_file_path
       FROM workout_blocks b
       LEFT JOIN resources r ON r.id = b.resource_id
       WHERE b.workout_id = ? ORDER BY b.order_index ASC`,
      [workoutId]
    ),
    dbAll<any>(
      `SELECT s.* FROM exercise_sets s JOIN workout_blocks b ON b.id = s.block_id
       WHERE b.workout_id = ? ORDER BY s.order_index ASC`,
      [workoutId]
    ),
  ]);
  return blocks.map((b) => ({ ...b, exerciseSets: sets.filter((x) => x.block_id === b.id) }));
}

// Versions groupées pour le calendrier coach : une requête pour toute la
// période affichée plutôt qu'une par séance.
export async function getCommentsForWorkouts(workoutIds: string[]) {
  if (workoutIds.length === 0) return [];
  const marks = workoutIds.map(() => "?").join(",");
  return dbAll<any>(
    `SELECT c.*, u.first_name, u.last_name, u.role
     FROM workout_comments c JOIN users u ON u.id = c.author_id
     WHERE c.workout_id IN (${marks}) ORDER BY c.created_at ASC`,
    workoutIds
  );
}

export async function getBlocksForWorkouts(workoutIds: string[]) {
  if (workoutIds.length === 0) return [];
  const marks = workoutIds.map(() => "?").join(",");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // Avec la démonstration de chaque exercice : le calendrier du coach montre
  // la séance comme l'athlète la voit (cf. StrengthSession).
  const blocks = await dbAll<any>(
    `SELECT b.*, r.title as resource_title, r.type as resource_type, r.mime_type as resource_mime_type, r.description as resource_description,
            r.file_path as resource_file_path
     FROM workout_blocks b
     LEFT JOIN resources r ON r.id = b.resource_id
     WHERE b.workout_id IN (${marks}) ORDER BY b.workout_id, b.order_index ASC`,
    workoutIds
  );
  if (blocks.length === 0) return [];
  const bMarks = blocks.map(() => "?").join(",");
  const sets = await dbAll<any>(
    `SELECT * FROM exercise_sets WHERE block_id IN (${bMarks}) ORDER BY order_index ASC`,
    blocks.map((b) => b.id)
  );
  return blocks.map((b) => ({ ...b, exerciseSets: sets.filter((x) => x.block_id === b.id) }));
}

export async function getCommentsForWorkout(workoutId: string) {
  return dbAll(
    `SELECT c.*, u.first_name, u.last_name, u.role
     FROM workout_comments c JOIN users u ON u.id = c.author_id
     WHERE c.workout_id = ? ORDER BY c.created_at ASC`,
    [workoutId]
  );
}

export interface AthleteMeasurement {
  id: string;
  athlete_id: string;
  metric: string;
  value: number;
  recorded_at: string;
  note: string | null;
  device: string | null;
  label?: string | null;
  unit?: string | null;
}

export async function getMeasurementsForAthlete(athleteId: string): Promise<AthleteMeasurement[]> {
  return dbAll(`SELECT * FROM athlete_measurements WHERE athlete_id = ? ORDER BY recorded_at DESC`, [athleteId]);
}

export async function getLatestMeasurements(athleteId: string) {
  const rows = await getMeasurementsForAthlete(athleteId);
  const latest: Record<string, { value: number; recorded_at: string }> = {};
  for (const row of rows as any[]) {
    if (!latest[row.metric]) latest[row.metric] = { value: row.value, recorded_at: row.recorded_at };
  }
  return latest;
}

export interface WorkoutTemplate {
  id: string;
  coach_id: string;
  name: string;
  sport: string;
  category: string;
  duration_minutes: number | null;
  description: string | null;
  color: string;
  blocks_json: string | null;
}

export async function getWorkoutTemplatesForCoach(coachId: string): Promise<WorkoutTemplate[]> {
  return dbAll(`SELECT * FROM workout_templates WHERE coach_id = ? ORDER BY name ASC`, [coachId]);
}

export interface ExerciseMax {
  id: string;
  athlete_id: string;
  exercise_name: string;
  value_kg: number;
  value_type: "charge" | "temps" | "repetitions";
  tested_at: string;
  note: string | null;
  /** Répétitions réalisées à cette charge : au-delà de 1, le 1RM est estimé (Epley). */
  reps: number | null;
}

export async function getExerciseMaxes(athleteId: string): Promise<ExerciseMax[]> {
  return dbAll(`SELECT * FROM exercise_maxes WHERE athlete_id = ? ORDER BY tested_at DESC`, [athleteId]);
}

// Dernier max connu par exercice — sert à convertir une charge prescrite en
// pourcentage ("80%") en kilos dans le générateur de séance musculation.
export async function getLatestExerciseMaxes(athleteId: string): Promise<Record<string, number>> {
  const rows = await getExerciseMaxes(athleteId);
  const latest: Record<string, number> = {};
  for (const r of rows) {
    // Le calcul "% du max" (StrengthBuilder) n'a de sens que pour une charge en
    // kg — un max en temps ou en répétitions ne s'y prête pas.
    if (r.value_type !== "charge") continue;
    if (!(r.exercise_name in latest)) latest[r.exercise_name] = estimateOneRm(r.value_kg, r.reps);
  }
  return latest;
}

export interface Injury {
  id: string;
  athlete_id: string;
  zone: string;
  description: string | null;
  date_start: string;
  date_end: string | null;
  created_at: string;
  body_part?: string | null;
  side?: string | null;
  injury_type?: string | null;
  pain?: number | null;
  return_date?: string | null;
  advice?: string | null;
  impact_json?: string | null;
}

export async function getInjuriesForAthlete(athleteId: string): Promise<Injury[]> {
  return dbAll(`SELECT * FROM injuries WHERE athlete_id = ? ORDER BY date_start DESC`, [athleteId]);
}

export interface InjuryFollowup {
  id: string;
  injury_id: string;
  follow_date: string;
  pain: number;
  note: string | null;
}

export async function getInjuryFollowupsForAthlete(athleteId: string): Promise<InjuryFollowup[]> {
  return dbAll(
    `SELECT f.id, f.injury_id, f.follow_date, f.pain, f.note FROM injury_followups f JOIN injuries i ON i.id = f.injury_id WHERE i.athlete_id = ? ORDER BY f.follow_date, f.created_at`,
    [athleteId]
  );
}

export interface PerformanceQuality {
  id: string;
  domain: string;
  name: string;
  level: number;
  athlete_level: number | null;
  importance: number;
  prev_level: number | null;
  plan: string | null;
}

export interface CoachProfileQuality {
  id: string;
  domain: string;
  name: string;
}

/** Bibliothèque de qualités créées par le coach, proposées pour tous ses athlètes. */
export async function getCoachProfileQualities(coachId: string): Promise<CoachProfileQuality[]> {
  return dbAll(`SELECT id, domain, name FROM coach_profile_qualities WHERE coach_id = ? ORDER BY name COLLATE NOCASE`, [coachId]);
}

export async function getPerformanceProfile(athleteId: string): Promise<{
  qualities: PerformanceQuality[];
  evalDate: string | null;
  prevEvalDate: string | null;
  selfRequestedAt: string | null;
  selfEvalDate: string | null;
}> {
  const [qualities, meta] = await Promise.all([
    dbAll<PerformanceQuality>(
      `SELECT id, domain, name, level, athlete_level, importance, prev_level, plan FROM performance_qualities WHERE athlete_id = ? ORDER BY created_at, name`,
      [athleteId]
    ),
    dbGet<{ eval_date: string | null; prev_eval_date: string | null; self_requested_at: string | null; self_eval_date: string | null }>(
      `SELECT eval_date, prev_eval_date, self_requested_at, self_eval_date FROM performance_profile_meta WHERE athlete_id = ?`,
      [athleteId]
    ),
  ]);
  return {
    qualities,
    evalDate: meta?.eval_date ?? null,
    prevEvalDate: meta?.prev_eval_date ?? null,
    selfRequestedAt: meta?.self_requested_at ?? null,
    selfEvalDate: meta?.self_eval_date ?? null,
  };
}

export interface CustomEffortTestRow {
  id: string;
  coach_id: string;
  name: string;
  sport: string;
  fields_json: string;
  created_at: string;
}

export async function getCustomEffortTestsForCoach(coachId: string): Promise<CustomEffortTestRow[]> {
  return dbAll(`SELECT * FROM custom_effort_tests WHERE coach_id = ? ORDER BY created_at DESC`, [coachId]);
}

export interface EffortTestResultRow {
  id: string;
  athlete_id: string;
  test_slug: string | null;
  custom_test_id: string | null;
  custom_label: string | null;
  test_date: string;
  data_json: string;
  result_metric: string;
  result_value: number;
  device: string | null;
  note: string | null;
  attachment_path: string | null;
  attachment_mime_type: string | null;
  attachment_name: string | null;
  batch_id: string | null;
  created_at: string;
  protocol?: string | null;
  extras_json?: string | null;
}

export async function getEffortTestResultsForAthlete(athleteId: string): Promise<EffortTestResultRow[]> {
  return dbAll(
    `SELECT * FROM effort_test_results WHERE athlete_id = ? ORDER BY test_date DESC, created_at DESC`,
    [athleteId]
  );
}

export interface EffortTestBatch {
  batchId: string;
  testSlug: string | null;
  customTestId: string | null;
  customLabel: string | null;
  testDate: string;
  device: string | null;
  note: string | null;
  attachmentPath: string | null;
  attachmentMimeType: string | null;
  attachmentName: string | null;
  ids: string[];
  metrics: { metric: string; value: number }[];
  /** Données brutes saisies (champs du test). */
  data: Record<string, number>;
  protocol: string | null;
  extras: { label: string; value: string; unit?: string }[];
}

/**
 * Regroupe les lignes d'une même soumission de test (cf. batch_id, une ligne
 * par indicateur calculé/mesure directe) en un seul objet — un test FTP
 * complet, par exemple, ne doit apparaître qu'une fois dans l'historique,
 * pas une fois par indicateur qu'il a produit. Une ligne sans batch_id
 * (saisie avant l'introduction de la colonne) forme son propre lot à elle
 * seule, identifié par son propre id.
 */
export async function getEffortTestBatchesForAthlete(athleteId: string): Promise<EffortTestBatch[]> {
  const rows = await getEffortTestResultsForAthlete(athleteId);
  const batches = new Map<string, EffortTestBatch>();
  for (const r of rows) {
    const key = r.batch_id ?? r.id;
    let batch = batches.get(key);
    if (!batch) {
      batch = {
        batchId: key,
        testSlug: r.test_slug,
        customTestId: r.custom_test_id,
        customLabel: r.custom_label,
        testDate: r.test_date,
        device: r.device,
        note: r.note,
        attachmentPath: r.attachment_path,
        attachmentMimeType: r.attachment_mime_type,
        attachmentName: r.attachment_name,
        ids: [],
        metrics: [],
        data: (() => { try { return JSON.parse(r.data_json || "{}"); } catch { return {}; } })(),
        protocol: r.protocol ?? null,
        extras: parseExtras(r.extras_json),
      };
      batches.set(key, batch);
    }
    batch.ids.push(r.id);
    if (r.result_metric) batch.metrics.push({ metric: r.result_metric, value: r.result_value });
  }
  // getEffortTestResultsForAthlete trie déjà par date/création décroissante —
  // l'ordre d'apparition des lots (premier id rencontré) le respecte.
  return Array.from(batches.values());
}

/** Texte complet d'une note du calendrier (titre + détail sans doublon). */
export const NOTE_CONTENT_SQL = `CASE WHEN notes IS NULL OR trim(notes) = '' THEN title WHEN substr(replace(notes, char(10), ' '), 1, length(rtrim(title, '…'))) = rtrim(title, '…') THEN notes ELSE title || char(10) || notes END`;

/**
 * Journal de bord = notes du calendrier de l'athlète (fusion des deux
 * fonctionnalités, notes de l'athlète comme du coach). Filtré par jour quand une date est fournie.
 */
export async function getJournalForAthlete(athleteId: string, entryDate?: string) {
  const base = `SELECT id, start_date AS entry_date, ${NOTE_CONTENT_SQL} AS content FROM calendar_events
                WHERE athlete_id = ? AND kind = 'note'`;
  if (entryDate) {
    return dbAll(`${base} AND start_date <= ? AND end_date >= ? ORDER BY start_date DESC`, [athleteId, entryDate, entryDate]);
  }
  return dbAll(`${base} ORDER BY start_date DESC, created_at DESC`, [athleteId]);
}

export async function profileCompletion(athleteId: string): Promise<number> {
  // Onboarding progressif (cf. prompt) : indicateur de complétion plutôt qu'un
  // formulaire bloquant à l'inscription.
  const latest = await getLatestMeasurements(athleteId);
  const journal = await getJournalForAthlete(athleteId);
  const fields = ["weight_kg", "height_cm", "fc_repos", "fc_max", "vo2max"];
  const filled = fields.filter((f) => latest[f]).length;
  let score = (filled / fields.length) * 80; // 80% pour les mesures
  if (journal.length > 0) score += 20; // 20% pour avoir amorcé le journal de bord
  return Math.round(Math.min(100, score));
}

// --- Connexions externes & activités importées (cf. résilience Garmin/Strava) ---

export interface ExternalConnection {
  provider: "garmin" | "strava";
  status: "disconnected" | "connected" | "error";
  last_sync_at: string | null;
  last_error: string | null;
}

export async function getExternalConnections(athleteId: string): Promise<ExternalConnection[]> {
  const providers: ("garmin" | "strava")[] = ["garmin", "strava"];
  const rows = await dbAll<any>(`SELECT * FROM external_connections WHERE athlete_id = ?`, [athleteId]);
  return providers.map(
    (p) =>
      rows.find((r) => r.provider === p) || {
        provider: p,
        status: "disconnected",
        last_sync_at: null,
        last_error: null,
      }
  );
}

export interface ImportedActivity {
  id: string;
  athlete_id: string;
  workout_id: string | null;
  source: "manual" | "garmin" | "strava";
  activity_date: string;
  activity_time: string | null;
  sport: string;
  duration_minutes: number | null;
  distance_km: number | null;
  avg_hr: number | null;
  elevation_gain_m: number | null;
  avg_power_w: number | null;
  rpe: number | null;
  notes: string | null;
  route_points: string | null;
  created_by?: string | null;
  discipline?: string | null;
  elapsed_minutes?: number | null;
  route_url?: string | null;
}

export interface PersonalRecord {
  sport: string;
  bestDistanceKm: number | null;
  bestDistanceDate: string | null;
  bestPaceMinPerKm: number | null; // minutes par km — plus bas = meilleur
  bestPaceDate: string | null;
  bestDurationMinutes: number | null;
  bestDurationDate: string | null;
}

// Records personnels par sport, dérivés des activités importées (donc
// réellement effectuées — contrairement aux séries de musculation
// planifiées par le coach, qui décrivent une charge prescrite et non ce que
// l'athlète a réellement soulevé, aucun record fiable n'en est tiré ici).
export async function getPersonalRecordsForAthlete(athleteId: string, since?: string): Promise<PersonalRecord[]> {
  const rows = await dbAll<{ sport: string; distance_km: number | null; duration_minutes: number | null; activity_date: string }>(
    `SELECT sport, distance_km, duration_minutes, activity_date FROM imported_activities WHERE athlete_id = ?${since ? " AND activity_date >= ?" : ""}`,
    since ? [athleteId, since] : [athleteId]
  );

  const bySport = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!bySport.has(r.sport)) bySport.set(r.sport, []);
    bySport.get(r.sport)!.push(r);
  }

  const records: PersonalRecord[] = [];
  for (const [sport, activities] of bySport) {
    let bestDistanceKm: number | null = null;
    let bestDistanceDate: string | null = null;
    let bestPace: number | null = null;
    let bestPaceDate: string | null = null;
    let bestDuration: number | null = null;
    let bestDurationDate: string | null = null;

    for (const a of activities) {
      if (a.distance_km && (bestDistanceKm === null || a.distance_km > bestDistanceKm)) {
        bestDistanceKm = a.distance_km;
        bestDistanceDate = a.activity_date;
      }
      if (a.duration_minutes && (bestDuration === null || a.duration_minutes > bestDuration)) {
        bestDuration = a.duration_minutes;
        bestDurationDate = a.activity_date;
      }
      // L'allure n'a de sens qu'à partir d'une distance significative (1 km)
      // — en dessous, le bruit de saisie (arrondis) fausse le résultat.
      if (a.distance_km && a.duration_minutes && a.distance_km >= 1) {
        const pace = a.duration_minutes / a.distance_km;
        if (bestPace === null || pace < bestPace) {
          bestPace = pace;
          bestPaceDate = a.activity_date;
        }
      }
    }

    records.push({ sport, bestDistanceKm, bestDistanceDate, bestPaceMinPerKm: bestPace, bestPaceDate, bestDurationMinutes: bestDuration, bestDurationDate });
  }

  return records.sort((a, b) => a.sport.localeCompare(b.sport));
}

export async function getImportedActivities(athleteId: string, limit = 15): Promise<ImportedActivity[]> {
  return dbAll(
    `SELECT * FROM imported_activities WHERE athlete_id = ? ORDER BY activity_date DESC, activity_time DESC LIMIT ?`,
    [athleteId, limit]
  );
}

// Utilisée par le calendrier (jour précis ou semaine) côté athlète et par la
// fiche athlète côté coach — les imports manuels/synchronisés n'apparaissaient
// nulle part ailleurs que la page de profil jusqu'ici.
export async function getImportedActivitiesForRange(
  athleteId: string,
  fromDate: string,
  toDate: string
): Promise<ImportedActivity[]> {
  return dbAll(
    `SELECT * FROM imported_activities WHERE athlete_id = ? AND activity_date BETWEEN ? AND ?
     ORDER BY activity_date ASC, activity_time ASC`,
    [athleteId, fromDate, toDate]
  );
}

// --- Indisponibilités personnelles de l'athlète (cf. calendrier) ---

export interface AvailabilityBlock {
  id: string;
  athlete_id: string;
  date: string;
  time_of_day: AvailabilitySlot;
  reason: string | null;
  created_by?: string | null;
  kind?: string | null;
  notes?: string | null;
}

export async function getAvailabilityBlocksForRange(
  athleteId: string,
  fromDate: string,
  toDate: string
): Promise<AvailabilityBlock[]> {
  return dbAll(
    `SELECT * FROM availability_blocks WHERE athlete_id = ? AND date BETWEEN ? AND ? ORDER BY date ASC`,
    [athleteId, fromDate, toDate]
  );
}

// --- Bibliothèque de ressources du coach (vidéos, photos, matériel) ---

export interface Resource {
  id: string;
  coach_id: string;
  type: "video" | "photo" | "equipment";
  title: string;
  description: string | null;
  sport: string | null;
  file_path: string | null;
  mime_type: string | null;
  file_size: number | null;
  created_at: string;
}

export async function getResourcesForCoach(coachId: string, type?: string): Promise<Resource[]> {
  if (type) {
    return dbAll(`SELECT * FROM resources WHERE coach_id = ? AND type = ? ORDER BY created_at DESC`, [coachId, type]);
  }
  return dbAll(`SELECT * FROM resources WHERE coach_id = ? ORDER BY created_at DESC`, [coachId]);
}

export async function getResourceById(id: string): Promise<Resource | undefined> {
  return dbGet(`SELECT * FROM resources WHERE id = ?`, [id]);
}

// Exercices déjà utilisés par ce coach, du plus fréquent au moins fréquent — mis en
// avant dans l'autocomplétion du constructeur musculation (cf. V2.2), avant la liste
// générique d'exercices courants.
export async function getCoachExerciseHistory(coachId: string, limit = 30): Promise<string[]> {
  const rows = await dbAll<any>(
    `SELECT b.exercise_name, COUNT(*) as freq
     FROM workout_blocks b
     JOIN workouts w ON w.id = b.workout_id
     WHERE w.coach_id = ?
     GROUP BY b.exercise_name
     ORDER BY freq DESC
     LIMIT ?`,
    [coachId, limit]
  );
  return rows.map((r) => r.exercise_name);
}

export async function getSetsForBlock(blockId: string) {
  return dbAll(`SELECT * FROM exercise_sets WHERE block_id = ? ORDER BY order_index ASC`, [blockId]);
}

// --- Objectifs et événements à venir (cf. V3 : décompte façon préparateur physique) ---
// Priorité A/B/C : convention standard en préparation physique (popularisée par
// TrainingPeaks/Joe Friel) pour distinguer l'objectif principal de la saison (A) des
// objectifs secondaires (B) et sorties de calage (C), afin de planifier l'affûtage
// autour de la bonne échéance plutôt que de traiter tous les objectifs à égalité.
export async function getUpcomingGoals(athleteId: string, limit = 5) {
  return dbAll(
    `SELECT * FROM workouts
     WHERE athlete_id = ? AND category IN ('objectif','evenement') AND date >= date('now') AND COALESCE(flex_placed, 1) = 1
     ORDER BY date ASC LIMIT ?`,
    [athleteId, limit]
  );
}

// --- Photo de profil ---

export async function getCalendarToken(userId: string): Promise<string | null> {
  const row = await dbGet<{ calendar_token: string | null }>(`SELECT calendar_token FROM users WHERE id = ?`, [userId]);
  return row?.calendar_token ?? null;
}

export async function getUserAvatar(
  userId: string
): Promise<{ avatar_path: string | null; avatar_mime_type: string | null; first_name: string } | undefined> {
  return dbGet(`SELECT avatar_path, avatar_mime_type, first_name FROM users WHERE id = ?`, [userId]);
}

// --- Messagerie coach <-> athlète ---

export async function getMessages(coachId: string, athleteId: string, limit = 100) {
  return dbAll(
    // Les `limit` derniers messages, remis dans l'ordre chronologique.
    `SELECT * FROM (
       SELECT m.*, u.first_name, u.last_name FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.coach_id = ? AND m.athlete_id = ?
       ORDER BY m.created_at DESC LIMIT ?
     ) ORDER BY created_at ASC`,
    [coachId, athleteId, limit]
  );
}

export async function getUnreadMessageCount(coachId: string, athleteId: string, forUserId: string): Promise<number> {
  const row = await dbGet<any>(
    `SELECT COUNT(*) as count FROM messages
     WHERE coach_id = ? AND athlete_id = ? AND sender_id != ? AND read_at IS NULL`,
    [coachId, athleteId, forUserId]
  );
  return row?.count ?? 0;
}

/** Dernier message non lu reçu par `forUserId` dans une conversation. */
export async function getLastUnreadMessage(
  coachId: string,
  athleteId: string,
  forUserId: string
): Promise<{ body: string; created_at: string } | undefined> {
  return dbGet(
    `SELECT body, created_at FROM messages
     WHERE coach_id = ? AND athlete_id = ? AND sender_id != ? AND read_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    [coachId, athleteId, forUserId]
  );
}

// Total des messages non lus d'un coach, tous athlètes confondus — pour la
// pastille de la barre latérale.
export async function getUnreadMessageCountForCoach(coachId: string): Promise<number> {
  const row = await dbGet<any>(
    `SELECT COUNT(*) as count FROM messages
     WHERE coach_id = ? AND sender_id != ? AND read_at IS NULL`,
    [coachId, coachId]
  );
  return row?.count ?? 0;
}

// --- Requêtes du tableau de bord coach ---

// Séances passées restées "planned" (jamais validées par l'athlète) ou
// explicitement marquées non réalisées — un signal au moins aussi important
// qu'une forme basse, mais invisible ailleurs dans l'app.
export async function getUnvalidatedWorkouts(coachId: string, sinceDate: string, limit = 10) {
  return dbAll<any>(
    `SELECT w.id, w.title, w.date, w.status, w.sport, w.color, w.athlete_id,
            u.first_name, u.last_name, u.avatar_path
     FROM workouts w JOIN users u ON u.id = w.athlete_id
     WHERE w.coach_id = ?
       AND w.date < date('now') AND w.date >= ?
       AND w.category NOT IN ('objectif','evenement') AND COALESCE(w.flex_placed, 1) = 1
       AND w.status IN ('planned','not_done')
     ORDER BY w.date DESC LIMIT ?`,
    [coachId, sinceDate, limit]
  );
}

// Derniers commentaires laissés par les athlètes sur leurs séances (pas ceux
// du coach lui-même) — ex. "j'ai eu mal au genou", qui n'apparaît nulle part
// ailleurs sur le tableau de bord.
export async function getRecentAthleteComments(coachId: string, limit = 5) {
  return dbAll<any>(
    `SELECT c.id, c.body, c.created_at, c.workout_id,
            w.title as workout_title, w.athlete_id,
            u.first_name, u.last_name, u.avatar_path
     FROM workout_comments c
     JOIN workouts w ON w.id = c.workout_id
     JOIN users u ON u.id = c.author_id
     WHERE w.coach_id = ? AND u.role = 'athlete'
     ORDER BY c.created_at DESC LIMIT ?`,
    [coachId, limit]
  );
}

// Date de la prochaine séance prévue par athlète — pour repérer les athlètes
// qui n'ont plus rien de programmé (trou dans la planification).
export async function getNextPlannedWorkoutDate(athleteId: string): Promise<string | null> {
  const row = await dbGet<any>(
    `SELECT date FROM workouts
     WHERE athlete_id = ? AND date >= date('now') AND category NOT IN ('objectif','evenement') AND COALESCE(flex_placed, 1) = 1
     ORDER BY date ASC LIMIT 1`,
    [athleteId]
  );
  return row?.date ?? null;
}

// --- Check-in quotidien de forme ---

export async function getUserGender(userId: string): Promise<string | null> {
  const row = await dbGet<any>(`SELECT gender FROM users WHERE id = ?`, [userId]);
  return row?.gender ?? null;
}

export async function getAthleteSports(userId: string): Promise<string[]> {
  const row = await dbGet<any>(`SELECT sports_json FROM users WHERE id = ?`, [userId]);
  if (!row?.sports_json) return [];
  try {
    return JSON.parse(row.sports_json);
  } catch {
    return [];
  }
}

// Notes privées d'un coach sur un athlète — jamais exposées à l'athlète, ni à
// un autre coach (cf. src/lib/db.ts pour la contrainte de propriété).
export interface CoachNotes {
  strengths: string | null;
  weaknesses: string | null;
  context?: string | null;
  objectives?: string | null;
  constraints?: string | null;
  interview_html?: string | null;
  updated_at: string;
}

// Rappels du coach, non terminés d'abord, échéance la plus proche en tête.
export interface CoachDeskNote {
  id: string;
  body: string;
  athlete_id: string | null;
  team_id: string | null;
  for_club: number;
  first_name: string | null;
  team_name: string | null;
  created_at: string;
}

export async function getCoachDeskNotes(coachId: string): Promise<CoachDeskNote[]> {
  return dbAll(
    `SELECT n.id, n.body, n.athlete_id, n.team_id, n.for_club, n.created_at, u.first_name, t.name AS team_name
     FROM coach_desk_notes n
     LEFT JOIN users u ON u.id = n.athlete_id
     LEFT JOIN teams t ON t.id = n.team_id
     WHERE n.coach_id = ?
     ORDER BY n.created_at DESC
     LIMIT 200`,
    [coachId]
  );
}

export async function getCoachReminders(coachId: string, limit = 200) {
  return dbAll<any>(
    `SELECT r.*, u.first_name, t.name AS team_name FROM coach_reminders r
     LEFT JOIN users u ON u.id = r.athlete_id
     LEFT JOIN teams t ON t.id = r.team_id
     WHERE r.coach_id = ?
     ORDER BY r.done_at IS NOT NULL, r.due_date IS NULL, r.due_date ASC, r.created_at DESC
     LIMIT ?`,
    [coachId, limit]
  );
}

export async function getCoachNotes(coachId: string, athleteId: string): Promise<CoachNotes | undefined> {
  return dbGet(`SELECT strengths, weaknesses, context, objectives, constraints, interview_html, updated_at FROM coach_athlete_notes WHERE coach_id = ? AND athlete_id = ?`, [
    coachId,
    athleteId,
  ]);
}

export async function getCheckinForDate(athleteId: string, date: string): Promise<Checkin | undefined> {
  return dbGet(`SELECT * FROM daily_checkins WHERE athlete_id = ? AND check_date = ?`, [athleteId, date]);
}

export async function getRecentCheckins(athleteId: string, limit = 7): Promise<Checkin[]> {
  return dbAll(`SELECT * FROM daily_checkins WHERE athlete_id = ? ORDER BY check_date DESC LIMIT ?`, [
    athleteId,
    limit,
  ]);
}

// --- Périodisation ---------------------------------------------------------

export interface TrainingPeriod {
  id: string;
  coach_id: string;
  athlete_id: string;
  parent_id: string | null;
  level: string;
  name: string;
  focus: string | null;
  start_date: string;
  end_date: string;
  load_pattern: string | null;
  volume: string | null;
  intensity: string | null;
  objective: string | null;
  notes: string | null;
  color: string | null;
  target_workout_id: string | null;
  created_at: string;
}

/** Toutes les périodes d'un athlète, du plus large au plus fin puis par date. */
export async function getTrainingPeriods(athleteId: string): Promise<TrainingPeriod[]> {
  return dbAll(
    `SELECT * FROM training_periods WHERE athlete_id = ?
     ORDER BY CASE level WHEN 'saison' THEN 0 WHEN 'bloc' THEN 1 ELSE 2 END, start_date ASC`,
    [athleteId]
  );
}

/** Périodes qui recouvrent, même partiellement, la fenêtre demandée. */
export async function getTrainingPeriodsForRange(
  athleteId: string,
  from: string,
  to: string
): Promise<TrainingPeriod[]> {
  return dbAll(
    `SELECT * FROM training_periods
     WHERE athlete_id = ? AND start_date <= ? AND end_date >= ?
     ORDER BY CASE level WHEN 'saison' THEN 0 WHEN 'bloc' THEN 1 ELSE 2 END, start_date ASC`,
    [athleteId, to, from]
  );
}

/**
 * Même chose pour plusieurs athlètes d'un coup — la page Planification affiche
 * tout le groupe, une requête par athlète y multipliait les allers-retours.
 */
export async function getTrainingPeriodsForAthletes(
  athleteIds: string[],
  from: string,
  to: string
): Promise<Map<string, TrainingPeriod[]>> {
  const map = new Map<string, TrainingPeriod[]>();
  if (athleteIds.length === 0) return map;
  const placeholders = athleteIds.map(() => "?").join(",");
  const rows = await dbAll<TrainingPeriod>(
    `SELECT * FROM training_periods
     WHERE athlete_id IN (${placeholders}) AND start_date <= ? AND end_date >= ?
     ORDER BY CASE level WHEN 'saison' THEN 0 WHEN 'bloc' THEN 1 ELSE 2 END, start_date ASC`,
    [...athleteIds, to, from]
  );
  for (const id of athleteIds) map.set(id, []);
  for (const r of rows) map.get(r.athlete_id)?.push(r);
  return map;
}

export async function getTrainingPeriod(id: string): Promise<TrainingPeriod | undefined> {
  return dbGet(`SELECT * FROM training_periods WHERE id = ?`, [id]);
}

/** Check-ins de forme sur une fenêtre, dans l'ordre chronologique. */
export async function getCheckinsForRange(athleteId: string, from: string, to: string): Promise<Checkin[]> {
  return dbAll(
    `SELECT * FROM daily_checkins WHERE athlete_id = ? AND check_date >= ? AND check_date <= ?
     ORDER BY check_date ASC`,
    [athleteId, from, to]
  );
}

export interface CoachNoteEntry {
  id: string;
  coach_id: string;
  athlete_id: string;
  entry_date: string;
  body: string;
  kind?: string | null;
  created_at: string;
  updated_at: string;
}

/** Notes journalières du coach, de la plus récente à la plus ancienne. */
export async function getCoachNoteEntries(coachId: string, athleteId: string): Promise<CoachNoteEntry[]> {
  return dbAll(
    `SELECT * FROM coach_note_entries WHERE coach_id = ? AND athlete_id = ?
     ORDER BY entry_date DESC, created_at DESC`,
    [coachId, athleteId]
  );
}

export interface ZoneOverrides {
  hr_json: string | null;
  pw_json: string | null;
  pace_json: string | null;
  updated_at: string;
}

export async function getZoneOverrides(athleteId: string): Promise<ZoneOverrides | null> {
  return (await dbGet<ZoneOverrides>(`SELECT hr_json, pw_json, pace_json, updated_at FROM athlete_zone_overrides WHERE athlete_id = ?`, [athleteId])) ?? null;
}


/**
 * Séances « à placer » dont la période touche les semaines [fromWeek, toWeek]
 * (lundis), placées ou non : le bac de chaque semaine montre celles qui
 * attendent, et les cases des jours celles déjà placées (déplaçables tant
 * qu'elles sont à faire). Cf. inWeekTray dans src/lib/flex-range.ts.
 */
export async function getFlexWorkouts(athleteId: string, fromWeek: string, toWeek: string, includeDrafts = false) {
  return dbAll<Workout>(
    `SELECT w.*, u.first_name as coach_first_name, u.last_name as coach_last_name
     FROM workouts w JOIN users u ON u.id = w.coach_id
     WHERE w.athlete_id = ? AND w.flex_week IS NOT NULL AND w.flex_week <= ?
       AND COALESCE(w.flex_to, date(w.flex_week, '+6 days')) >= ?${includeDrafts ? "" : " AND w.is_draft = 0"}
     ORDER BY COALESCE(w.flex_from, w.flex_week) ASC, w.created_at ASC`,
    [athleteId, toWeek, fromWeek]
  );
}
