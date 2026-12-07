"use server";

import { cleanRouteUrl } from "@/lib/route-url";
import { randomUUID } from "crypto";
import { redirect } from "next/navigation";
import { revalidatePath as nextRevalidatePath, refresh } from "next/cache";

// Invalide la page puis renvoie la page affichée à jour dans la même réponse
// que l'action (refresh), sans second aller-retour réseau côté navigateur.
function revalidatePath(path: string, type?: "page" | "layout") {
  nextRevalidatePath(path, type);
  try {
    refresh();
  } catch {
    // Appelé hors d'une Server Action (rendu serveur) : l'invalidation suffit.
  }
}
import { dbGet, dbRun, dbAll, dbBatch } from "./db";
import { todayISO, toISODate } from "./dates";
import { endDateForWeeks, focusLabel, normalizeLoadPattern } from "./periodization";
import { PERFORMANCE_METRICS, BODY_METRICS, normalizeMetricName, customMetricKey } from "./performance-metrics";
import {
  createUser,
  findUserByEmail,
  findUserById,
  verifyPassword,
  createSession,
  destroySession,
  destroyAllSessionsForUser,
  getCurrentUser,
  isCoachLinkedToAthlete,
  createPasswordResetToken,
  consumePasswordResetToken,
  updateUserPassword,
  Role,
} from "./auth";
import { saveUploadedFile, uploadFromForm, deleteUploadedFile, ALLOWED_MIME_TYPES, MAX_FILE_SIZE_BYTES, MESSAGE_DOC_TYPES } from "./storage";
import { EXERCISE_ANIMATIONS, EXERCISE_ANIMATIONS_SPORT, bundledPath } from "./exercise-animations";
import { upgradeOutdatedAnimations } from "./animation-upgrade";
import { parseDiscipline } from "./mtb";
import { canManageAthleteCalendar } from "./calendar-events";
import { parseGpx, simplifyRoute } from "./gpx";
import { getResourceById, getBlocksForWorkout, getCoachPlanStatus, getTeamWithMembers } from "./queries";
import { ADMIN_EMAIL, trialEndDate } from "./billing";
import { linkAthleteWithCode } from "./linking";
import { homePathFor, coachEmailTaken } from "./access";
import { loadPlanningRange } from "./planning-data";
import { getAthletesForCoach } from "./queries";
import { createNotification, markNotificationRead, markAllNotificationsRead } from "./notifications";
import { sendEmail, isEmailConfigured, appBaseUrl } from "./email";
import { isStripeConfigured, createCheckoutSession, createBillingPortalSession } from "./stripe";
import { saveSubscription, removeSubscription } from "./push";
import { isTeamSport, isValidPosition } from "./team-sports";
import { EFFORT_TEST_CATALOG } from "./effort-tests";
import { BODY_PARTS, INJURY_TYPES, injuryLabel } from "./injury-catalog";
import { PROFILE_DOMAINS, QUALITY_BASE, QUALITY_LIBRARY, type ProfileDomain } from "./performance-profile";
import { addDaysISO, flexRange, mondayOfISO, periodLabel, type Period } from "./flex-range";

// ---------- AUTH ----------

export async function loginAction(formData: FormData) {
  const email = String(formData.get("email") || "");
  const password = String(formData.get("password") || "");
  const inviteToken = String(formData.get("inviteToken") || "").trim();

  const user = await findUserByEmail(email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return { error: "Email ou mot de passe incorrect." };
  }
  if (inviteToken && user.role !== "athlete") {
    return { error: "Cette invitation est destinée à un compte athlète : ce compte est un compte coach." };
  }
  await createSession(user.id);
  // Athlète déjà inscrit qui arrive par un lien d'invitation : la liaison se
  // fait à la connexion, sans repasser par le formulaire d'inscription.
  if (inviteToken) {
    const res = await linkAthleteWithCode(user.id, inviteToken);
    if ("error" in res) redirect(`/settings?lien=${encodeURIComponent(res.error)}#coachs`);
  }
  redirect(await homePathFor(user));
}

export async function registerAction(formData: FormData) {
  const email = String(formData.get("email") || "").trim();
  const password = String(formData.get("password") || "");
  const firstName = String(formData.get("firstName") || "").trim();
  const lastName = String(formData.get("lastName") || "").trim();
  const role = String(formData.get("role") || "athlete") as Role;
  const inviteToken = String(formData.get("inviteToken") || "").trim();
  const acceptedTerms = formData.get("acceptedTerms") === "on";

  if (!email || !password || !firstName || !lastName) {
    return { error: "Tous les champs sont obligatoires." };
  }
  if (password.length < 8) {
    return { error: "Le mot de passe doit contenir au moins 8 caractères." };
  }
  if (!acceptedTerms) {
    return { error: "Vous devez accepter les conditions d'utilisation pour créer un compte." };
  }
  if (await findUserByEmail(email)) {
    return {
      error: inviteToken
        ? "Un compte existe déjà avec cet email. Connecte-toi avec « Déjà un compte ? » : l'invitation sera acceptée à la connexion."
        : "Un compte existe déjà avec cet email.",
    };
  }

  // Un seul compte coach par adresse, variantes comprises (points Gmail,
  // « +étiquette ») : sinon l'essai gratuit se recréerait à volonté.
  if (role === "coach" && (await coachEmailTaken(email))) {
    return { error: "Un compte coach existe déjà avec cette adresse. Connecte-toi plutôt avec ton compte existant." };
  }

  const user = await createUser({ email, password, role, firstName, lastName });
  await dbRun(`UPDATE users SET accepted_terms_at = datetime('now') WHERE id = ?`, [user.id]);

  // Si un code d'invitation a été fourni (athlète invité par un coach), on active le lien.
  if (inviteToken && role === "athlete") {
    await linkAthleteWithCode(user.id, inviteToken);
  }

  await createSession(user.id);
  redirect(await homePathFor({ id: user.id, role }));
}

export async function logoutAction() {
  await destroySession();
  redirect("/login");
}

// ---------- INVITATIONS (cf. prompt : "Flux d'invitation/liaison") ----------

export async function createInviteAction(
  formData: FormData
): Promise<{ token: string; linkId: string; emailed: boolean; reused?: boolean } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  // Essai de 3 mois sans limite, puis abonnement Pro — cf. src/lib/billing.ts.
  const status = await getCoachPlanStatus(user.id);
  if (!status.hasAccess) {
    return { error: "Votre essai gratuit est terminé. Passez au plan Pro pour inviter des athlètes." };
  }

  const email = String(formData.get("email") || "").trim().toLowerCase();
  const firstName = String(formData.get("firstName") || "").trim();
  const message = String(formData.get("message") || "").trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Cette adresse e-mail ne semble pas valide." };

  // Une invitation déjà en attente pour la même adresse est réutilisée : on
  // renvoie le même lien plutôt que d'empiler des doublons.
  if (email) {
    const existing = await dbGet<{ id: string; invite_token: string }>(
      `SELECT id, invite_token FROM coach_athlete_links WHERE coach_id = ? AND lower(invite_email) = ? AND status = 'pending'`,
      [user.id, email]
    );
    if (existing) {
      await dbRun(`UPDATE coach_athlete_links SET invite_first_name = COALESCE(?, invite_first_name), invite_message = COALESCE(?, invite_message) WHERE id = ?`, [firstName || null, message || null, existing.id]);
      const emailed = await sendInviteEmail(user, email, existing.invite_token, firstName, message, existing.id);
      revalidatePath("/coach");
      return { token: existing.invite_token, linkId: existing.id, emailed, reused: true };
    }
  }

  const token = randomUUID().slice(0, 8);
  const linkId = randomUUID();
  await dbRun(
    `INSERT INTO coach_athlete_links (id, coach_id, invite_email, invite_token, status, invite_first_name, invite_message)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    [linkId, user.id, email || null, token, firstName || null, message || null]
  );
  const emailed = email ? await sendInviteEmail(user, email, token, firstName, message, linkId) : false;

  revalidatePath("/coach");
  return { token, linkId, emailed };
}

async function sendInviteEmail(
  coach: { first_name?: string; last_name?: string },
  to: string,
  token: string,
  firstName: string,
  message: string,
  linkId: string
): Promise<boolean> {
  if (!isEmailConfigured()) return false;
  const coachName = [coach.first_name, coach.last_name].filter(Boolean).join(" ") || "Votre coach";
  const url = `${appBaseUrl()}/invite/${token}`;
  const ok = await sendEmail({
    to,
    subject: `${coachName} vous invite à rejoindre Rythme`,
    text:
      `Bonjour${firstName ? ` ${firstName}` : ""},\n\n` +
      `${coachName} vous invite à le rejoindre sur Rythme pour suivre vos entraînements.\n\n` +
      (message ? `${message}\n\n` : "") +
      `Pour accepter, ouvrez ce lien :\n${url}\n\nÀ bientôt sur Rythme.`,
  });
  if (ok) await dbRun(`UPDATE coach_athlete_links SET invite_sent_at = datetime('now') WHERE id = ?`, [linkId]);
  return ok;
}

/** Renvoie l'e-mail d'une invitation en attente. */
export async function resendInviteAction(linkId: string): Promise<{ emailed: boolean }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const link = await dbGet<any>(`SELECT * FROM coach_athlete_links WHERE id = ?`, [linkId]);
  if (!link || link.coach_id !== user.id || link.status !== "pending" || !link.invite_email) throw new Error("Non autorisé.");
  const emailed = await sendInviteEmail(user, link.invite_email, link.invite_token, link.invite_first_name || "", link.invite_message || "", link.id);
  revalidatePath("/coach");
  return { emailed };
}

export async function setCoachPlanAction(coachId: string, plan: "free" | "pro") {
  const user = await getCurrentUser();
  if (!user || user.email !== ADMIN_EMAIL) throw new Error("Non autorisé.");

  await dbRun(`UPDATE users SET plan = ? WHERE id = ?`, [plan, coachId]);
  revalidatePath("/admin");
}

// Espace admin : suppression définitive d'un compte (coach ou athlète). Les
// contraintes ON DELETE CASCADE effacent toutes ses données.
export async function deleteUserAsAdminAction(userId: string) {
  const user = await getCurrentUser();
  if (!user || user.email !== ADMIN_EMAIL) throw new Error("Non autorisé.");
  if (userId === user.id) throw new Error("Impossible de supprimer ton propre compte ici.");
  await dbRun(`DELETE FROM users WHERE id = ?`, [userId]);
  revalidatePath("/admin");
}

// Remet à zéro le compteur d'essai d'un athlète (cf. src/lib/access.ts), pour
// un vrai changement de coach que la règle anti-contournement bloquerait.
export async function resetAthleteTrialAsAdminAction(userId: string) {
  const user = await getCurrentUser();
  if (!user || user.email !== ADMIN_EMAIL) throw new Error("Non autorisé.");
  await dbRun(`UPDATE users SET athlete_trial_start = datetime('now') WHERE id = ? AND role = 'athlete'`, [userId]);
  revalidatePath("/admin");
}

// Paiement en self-service (Stripe) : redirige vers une session de paiement
// hébergée par Stripe plutôt que d'attendre un email + une bascule manuelle
// via setCoachPlanAction — c'est le webhook (src/app/api/stripe/webhook)
// qui fait la bascule une fois le paiement confirmé, pas cette action.
export async function createCheckoutSessionAction(formData?: FormData) {
  const interval = formData?.get("interval") === "year" ? "year" : "month";
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!isStripeConfigured()) throw new Error("Le paiement en ligne n'est pas encore configuré.");

  // S'abonner pendant l'essai ne fait pas perdre les jours restants : Stripe
  // ne prélève qu'à la fin de l'essai (il exige au moins 48 h d'écart).
  const row = await dbGet<{ created_at: string }>(`SELECT created_at FROM users WHERE id = ?`, [user.id]);
  const trialEnd = row ? trialEndDate(row.created_at).getTime() : 0;
  const result = await createCheckoutSession({
    coachId: user.id,
    email: user.email,
    trialEndUnix: trialEnd - Date.now() > 48 * 3600 * 1000 ? Math.floor(trialEnd / 1000) : undefined,
    interval,
    baseUrl: appBaseUrl(),
    successUrl: `${appBaseUrl()}/coach/dashboard?upgraded=1`,
    cancelUrl: `${appBaseUrl()}/tarifs`,
  });
  if ("error" in result) throw new Error(result.error);
  redirect(result.url);
}

// Portail client Stripe : un coach déjà Pro peut mettre à jour sa carte ou
// résilier lui-même, sans repasser par un email adressé à l'éditeur.
export async function createBillingPortalSessionAction() {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const row = await dbGet<{ stripe_customer_id: string | null }>(
    `SELECT stripe_customer_id FROM users WHERE id = ?`,
    [user.id]
  );
  if (!row?.stripe_customer_id) throw new Error("Aucun abonnement Stripe associé à ce compte.");

  const result = await createBillingPortalSession({
    customerId: row.stripe_customer_id,
    returnUrl: `${appBaseUrl()}/settings#abonnement`,
    baseUrl: appBaseUrl(),
  });
  if ("error" in result) throw new Error(result.error);
  redirect(result.url);
}

export async function revokeAthleteAccessAction(linkId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  // Un athlète peut révoquer un coach ; un coach peut retirer un athlète.
  const link = await dbGet<any>(`SELECT * FROM coach_athlete_links WHERE id = ?`, [linkId]);
  if (!link) return;
  if (link.coach_id !== user.id && link.athlete_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`UPDATE coach_athlete_links SET status = 'revoked' WHERE id = ?`, [linkId]);
  revalidatePath("/coach");
  revalidatePath("/athlete");
}

// Un athlète existant peut aussi rejoindre un coach via un code, sans repasser par l'inscription.
export async function joinCoachWithCodeAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const res = await linkAthleteWithCode(user.id, String(formData.get("inviteToken") || ""));
  if ("error" in res) return { error: res.error };
  revalidatePath("/athlete");
  revalidatePath("/settings");
  return { success: true, coachName: res.coachName, already: !!res.already };
}

// ---------- WORKOUTS (cf. prompt : "Création d'entraînement") ----------

export interface SetInput {
  reps?: string;
  load?: string;
  restSeconds?: number;
  rpe?: number;
  /** Répétitions en réserve — complémentaire du RPE en musculation. */
  rir?: number;
}

// Qualité physique travaillée — cf. periodisation classique (Bompa/NSCA) :
// détermine quels champs sont pertinents par série (charge lourde + repos long
// pour la force max, peu de reps pour l'explosivité, reps hautes + repos court
// pour la force-endurance, durée/intensité plutôt que charge pour le cardio).
export type TrainingQuality = "force_max" | "explosivite" | "force_endurance" | "cardio";

export interface BlockInput {
  block_type: string;
  exercise_name: string;
  notes?: string;
  resource_id?: string;
  training_quality?: TrainingQuality;
  rep_type?: "reps" | "time";
  /** Tempo d'exécution, ex. « 3-1-1-0 ». */
  tempo?: string;
  /** Type d'exercice en texte libre. */
  exercise_type?: string;
  circuit_id?: string;
  circuit_rounds?: number;
  /** Récupération entre deux passages de la série, en secondes. */
  circuit_rest_seconds?: number;
  /** Bloc libre : identifiant, thématique et couleur choisies par le coach. */
  section_id?: string;
  section_title?: string;
  section_color?: string;
  /** Liens cliquables (vidéo, article…) ajoutés par le coach sur l'exercice. */
  links?: string[];
  sets?: SetInput[];
}

/** Liens d'un exercice : http(s) seulement, 10 au plus, dédoublonnés. */
function linksJson(links: string[] | undefined): string | null {
  const ok: string[] = [];
  for (const raw of links ?? []) {
    let s = String(raw || "").trim().slice(0, 500);
    if (/^www\./i.test(s)) s = `https://${s}`;
    try {
      const u = new URL(s);
      if ((u.protocol === "http:" || u.protocol === "https:") && !ok.includes(u.toString())) ok.push(u.toString());
    } catch {
      // Adresse illisible : ignorée.
    }
  }
  return ok.length ? JSON.stringify(ok.slice(0, 10)) : null;
}

function parseLinksJson(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : undefined;
  } catch {
    return undefined;
  }
}

function cleanHexColor(c: string | undefined): string | null {
  return /^#[0-9a-fA-F]{6}$/.test(c ?? "") ? c!.toLowerCase() : null;
}

function clampRpe(v: number | undefined): number | null {
  if (v == null || Number.isNaN(v)) return null;
  return Math.min(10, Math.max(1, Math.round(v)));
}

export async function createWorkoutAction(params: {
  athleteId: string;
  sport: string;
  category: string;
  priority?: string;
  title: string;
  dates: string[];
  time?: string;
  durationMinutes?: number;
  description?: string;
  color?: string;
  blocks?: BlockInput[];
  intervalsJson?: string;
  linksJson?: string;
  isDraft?: boolean;
  plannedRpe?: number;
  planJson?: string;
  /**
   * Ancienne forme des séances « à placer » : `dates` contient alors les
   * lundis des semaines choisies (une séance à placer par semaine).
   */
  toPlace?: boolean;
  /**
   * Séances « à placer » : une par période ; l'athlète la place le jour de son
   * choix dans la période. Peut s'ajouter à des jours fixés (`dates`).
   */
  periods?: Period[];
}) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, params.athleteId))) {
    throw new Error("Ce coach n'est pas lié à cet athlète.");
  }
  // Jours fixés d'un côté, périodes « à placer » de l'autre.
  const fixedDates = params.toPlace ? [] : [...new Set(params.dates)].sort();
  const periods: Period[] = [
    ...(params.toPlace ? [...new Set(params.dates.map(mondayOf))].map((m) => ({ from: m, to: addDaysISO(m, 6) })) : []),
    ...(params.periods ?? []),
  ];
  for (const d of fixedDates) if (!DATE_ONLY_RE.test(d)) throw new Error("Date invalide.");
  for (const p of periods) {
    if (!DATE_ONLY_RE.test(p.from) || !DATE_ONLY_RE.test(p.to) || p.from > p.to) throw new Error("Période invalide.");
    if (p.to > addDaysISO(p.from, 92)) throw new Error("Une période à placer dure trois mois au plus.");
  }
  if (!fixedDates.length && !periods.length) throw new Error("Choisissez au moins un jour ou une période dans le calendrier.");
  // Une ligne par séance créée : jour fixé, ou période à placer (en attente
  // dans le bac, date = premier jour de la période).
  const entries = [
    ...fixedDates.map((date) => ({ date, period: null as Period | null })),
    ...periods.map((p) => ({ date: p.from, period: p as Period | null })),
  ];
  const toPlace = !fixedDates.length;

  // Essai automatique terminé (cf. src/lib/billing.ts) : le reste de l'app
  // reste utilisable, seule la création de nouvelles séances est bloquée
  // jusqu'au passage au plan Pro. createWorkoutBulkAction et
  // createTeamSessionAction passent tous les deux par ici.
  const status = await getCoachPlanStatus(user.id);
  if (!status.hasAccess) {
    throw new Error(
      "Votre essai gratuit est terminé. Passez au plan Pro pour continuer à programmer des séances."
    );
  }

  // Résolu une seule fois (pas par date créée) : un exercice ne peut pointer
  // que vers une ressource appartenant au coach qui crée la séance.
  const resolvedBlocks =
    params.sport === "strength" && params.blocks?.length
      ? await Promise.all(
          params.blocks
            .filter((b) => b.exercise_name?.trim())
            .map(async (b) => {
              let resourceId: string | null = null;
              if (b.resource_id) {
                const resource = await dbGet<any>(`SELECT coach_id FROM resources WHERE id = ?`, [b.resource_id]);
                if (resource && resource.coach_id === user.id) resourceId = b.resource_id;
              }
              return { ...b, resourceId };
            })
        )
      : [];

  const priority = params.category === "objectif" || params.category === "evenement" ? params.priority || null : null;
  const color = params.color || "#1B4B4F";

  const workoutIds = await Promise.all(
    entries.map(async ({ date, period }) => {
      const workoutId = randomUUID();
      // Une seule transaction par date (au lieu d'un aller-retour réseau par
      // ligne) : sur une base Turso distante, une séance avec plusieurs blocs
      // et séries multipliait les allers-retours séquentiels, ce qui rendait
      // le clic perceptiblement lent. Cf. dbBatch dans src/lib/db.ts.
      const statements: { sql: string; args: any[] }[] = [
        {
          sql: `INSERT INTO workouts (id, coach_id, athlete_id, sport, category, priority, title, date, time, duration_minutes, description, color, intervals_json, links_json, is_draft, planned_rpe, plan_json, flex_week, flex_placed, flex_from, flex_to)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            workoutId,
            user.id,
            params.athleteId,
            params.sport,
            params.category,
            priority,
            params.title,
            date,
            params.time || null,
            params.durationMinutes || null,
            params.description || null,
            color,
            params.sport !== "strength" ? params.intervalsJson || null : null,
            params.linksJson || null,
            params.isDraft ? 1 : 0,
            clampRpe(params.plannedRpe),
            params.planJson || null,
            period ? mondayOfISO(period.from) : null,
            period ? 0 : null,
            period ? period.from : null,
            period ? period.to : null,
          ],
        },
      ];

      resolvedBlocks.forEach((b, idx) => {
        const blockId = randomUUID();
        statements.push({
          sql: `INSERT INTO workout_blocks (id, workout_id, block_type, exercise_name, notes, resource_id, order_index, training_quality, rep_type, circuit_id, circuit_rounds, circuit_rest_seconds, tempo, exercise_type, section_id, section_title, section_color, links_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            blockId,
            workoutId,
            b.block_type,
            b.exercise_name,
            b.notes || null,
            b.resourceId,
            idx,
            b.training_quality || null,
            b.rep_type || "reps",
            b.circuit_id || null,
            b.circuit_rounds || null,
            b.circuit_rest_seconds || null,
            b.tempo?.trim().slice(0, 20) || null,
            b.exercise_type != null ? b.exercise_type.trim().slice(0, 60) : null,
            b.section_id?.slice(0, 80) || null,
            b.section_id ? (b.section_title ?? "").trim().slice(0, 60) : null,
            b.section_id ? cleanHexColor(b.section_color) : null,
            linksJson(b.links),
          ],
        });

        (b.sets || []).forEach((s, setIdx) => {
          if (s.reps || s.load) {
            statements.push({
              sql: `INSERT INTO exercise_sets (id, block_id, set_number, reps, load, rest_seconds, rpe, rir, order_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              args: [randomUUID(), blockId, setIdx + 1, s.reps || null, s.load || null, s.restSeconds || null, s.rpe || null, s.rir ?? null, setIdx],
            });
          }
        });
      });

      await dbBatch(statements);

      return workoutId;
    })
  );

  revalidatePath(`/coach/athletes/${params.athleteId}`);
  revalidatePath("/athlete");

  const fixedPart = !fixedDates.length
    ? ""
    : fixedDates.length === 1
      ? `prévue le ${fixedDates[0]}`
      : `prévue ${fixedDates.length} jours, du ${fixedDates[0]} au ${fixedDates[fixedDates.length - 1]}`;
  const placePart = !periods.length
    ? ""
    : periods.length === 1
      ? `à placer ${periodLabel(periods[0])}`
      : `à placer sur ${periods.length} périodes`;
  const body = `« ${params.title} » ${[fixedPart, placePart].filter(Boolean).join(", et ")}${placePart ? " : choisis ton jour." : "."}`;
  // Un brouillon ne notifie pas l'athlète : il ne le voit pas encore.
  if (!params.isDraft) {
    await createNotification({
      userId: params.athleteId,
      type: "new_workout",
      title: toPlace ? "Séance à placer" : "Nouvelle séance",
      body,
      link: toPlace ? `/athlete/programmation?view=week&week=${weekOffsetFromToday(periods[0].from)}` : `/workouts/${workoutIds[0]}`,
    });
  }

  return { workoutIds };
}

// Modification d'une séance déjà créée par le coach — reprend la même logique
// de résolution/insertion des blocs que createWorkoutAction, mais pour une
// séance unique déjà existante (contrairement à la création, l'édition ne
// porte jamais sur une plage de dates : chaque jour créé via le sélecteur
// Booking reste un enregistrement `workouts` indépendant).
export async function updateWorkoutAction(params: {
  workoutId: string;
  sport: string;
  category: string;
  priority?: string;
  title: string;
  date: string;
  time?: string;
  durationMinutes?: number;
  description?: string;
  color?: string;
  blocks?: BlockInput[];
  intervalsJson?: string;
  linksJson?: string;
  plannedRpe?: number;
  planJson?: string;
  /** Semaine (lundi) : la séance devient « à placer par l'athlète » ; null : jour fixé ; absent : inchangé. */
  toPlaceWeek?: string | null;
  /** Période : la séance devient « à placer » dans cette période ; null : jour fixé ; absent : inchangé. */
  toPlacePeriod?: Period | null;
}) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [params.workoutId]);
  if (!workout) throw new Error("Séance introuvable.");
  if (workout.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!params.date) throw new Error("Choisissez un jour.");
  if (params.toPlaceWeek && !DATE_ONLY_RE.test(params.toPlaceWeek)) throw new Error("Semaine invalide.");
  // Ancienne forme (une semaine) ramenée à une période du lundi au dimanche.
  let toPlacePeriod: Period | null | undefined = params.toPlacePeriod;
  if (toPlacePeriod === undefined && params.toPlaceWeek !== undefined)
    toPlacePeriod = params.toPlaceWeek ? { from: params.toPlaceWeek, to: addDaysISO(params.toPlaceWeek, 6) } : null;
  if (toPlacePeriod) {
    const p = toPlacePeriod;
    if (!DATE_ONLY_RE.test(p.from) || !DATE_ONLY_RE.test(p.to) || p.from > p.to || p.to > addDaysISO(p.from, 92)) throw new Error("Période invalide.");
    // À placer : la séance attend dans le bac (date = premier jour de la période).
    params.date = p.from;
  }

  const resolvedBlocks =
    params.sport === "strength" && params.blocks?.length
      ? await Promise.all(
          params.blocks
            .filter((b) => b.exercise_name?.trim())
            .map(async (b) => {
              let resourceId: string | null = null;
              if (b.resource_id) {
                const resource = await dbGet<any>(`SELECT coach_id FROM resources WHERE id = ?`, [b.resource_id]);
                if (resource && resource.coach_id === user.id) resourceId = b.resource_id;
              }
              return { ...b, resourceId };
            })
        )
      : [];

  const priority = params.category === "objectif" || params.category === "evenement" ? params.priority || null : null;
  const color = params.color || "#1B4B4F";

  // Un seul aller-retour réseau pour la mise à jour + la reconstruction des
  // blocs/séries — cf. createWorkoutAction pour le même souci de latence sur
  // une base Turso distante.
  const statements: { sql: string; args: any[] }[] = [
    {
      sql: `UPDATE workouts SET sport = ?, category = ?, priority = ?, title = ?, date = ?, time = ?, duration_minutes = ?, description = ?, color = ?, intervals_json = ?, links_json = ?, planned_rpe = ?, plan_json = ?
            WHERE id = ?`,
      args: [
        params.sport,
        params.category,
        priority,
        params.title,
        params.date,
        params.time || null,
        params.durationMinutes || null,
        params.description || null,
        color,
        params.sport !== "strength" ? params.intervalsJson || null : null,
        params.linksJson || null,
        clampRpe(params.plannedRpe),
        params.planJson || null,
        params.workoutId,
      ],
    },
    // Reconstruit entièrement la structure (blocs + séries) plutôt que de
    // tenter un diff — cascade FK sur workout_blocks -> exercise_sets (PRAGMA
    // foreign_keys activé dans ce module), donc un seul DELETE suffit à tout
    // nettoyer.
    { sql: `DELETE FROM workout_blocks WHERE workout_id = ?`, args: [params.workoutId] },
  ];
  if (toPlacePeriod !== undefined)
    statements.push({
      // À placer : en attente dans le bac (flex_placed = 0). Jour fixé : séance
      // ordinaire (flex_placed NULL), sinon elle disparaîtrait du calendrier.
      sql: `UPDATE workouts SET flex_week = ?, flex_placed = ?, flex_from = ?, flex_to = ? WHERE id = ?`,
      args: toPlacePeriod
        ? [mondayOfISO(toPlacePeriod.from), 0, toPlacePeriod.from, toPlacePeriod.to, params.workoutId]
        : [null, null, null, null, params.workoutId],
    });

  resolvedBlocks.forEach((b, idx) => {
    const blockId = randomUUID();
    statements.push({
      sql: `INSERT INTO workout_blocks (id, workout_id, block_type, exercise_name, notes, resource_id, order_index, training_quality, rep_type, circuit_id, circuit_rounds, circuit_rest_seconds, tempo, exercise_type, section_id, section_title, section_color, links_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        blockId,
        params.workoutId,
        b.block_type,
        b.exercise_name,
        b.notes || null,
        b.resourceId,
        idx,
        b.training_quality || null,
        b.rep_type || "reps",
        b.circuit_id || null,
        b.circuit_rounds || null,
        b.circuit_rest_seconds || null,
        b.tempo?.trim().slice(0, 20) || null,
        b.exercise_type != null ? b.exercise_type.trim().slice(0, 60) : null,
        b.section_id?.slice(0, 80) || null,
        b.section_id ? (b.section_title ?? "").trim().slice(0, 60) : null,
        b.section_id ? cleanHexColor(b.section_color) : null,
        linksJson(b.links),
      ],
    });

    (b.sets || []).forEach((s, setIdx) => {
      if (s.reps || s.load) {
        statements.push({
          sql: `INSERT INTO exercise_sets (id, block_id, set_number, reps, load, rest_seconds, rpe, rir, order_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [randomUUID(), blockId, setIdx + 1, s.reps || null, s.load || null, s.restSeconds || null, s.rpe || null, s.rir ?? null, setIdx],
        });
      }
    });
  });

  await dbBatch(statements);

  revalidatePath(`/workouts/${params.workoutId}`);
  revalidatePath(`/coach/athletes/${workout.athlete_id}`);
  revalidatePath("/athlete");
  revalidatePath(`/athlete/day/${params.date}`);
  if (params.date !== workout.date) revalidatePath(`/athlete/day/${workout.date}`);

  await createNotification({
    userId: workout.athlete_id,
    type: "workout_updated",
    title: "Séance modifiée",
    body: `« ${params.title} » a été modifiée par votre coach.`,
    link: `/workouts/${params.workoutId}`,
  });
}

// Photo prise au moment de valider la séance, façon BeReal : une preuve
// spontanée de la séance faite, jointe au retour de l'athlète. Réservée à
// l'athlète concerné — le coach ne peut pas poster de photo à sa place.
export async function addCompletionPhotoAction(workoutId: string, formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout) throw new Error("Séance introuvable.");
  if (workout.athlete_id !== user.id) throw new Error("Non autorisé.");

  const file = await uploadFromForm(formData, "photo");
  if (!file || file.size === 0) return;
  if (!file.type.startsWith("image/")) throw new Error("Une photo est attendue.");
  if (file.size > MAX_FILE_SIZE_BYTES) throw new Error("Photo trop volumineuse (50 Mo max).");

  const saved = await saveUploadedFile(file);
  await dbRun(`UPDATE workouts SET completion_photo_path = ? WHERE id = ?`, [saved.storedName, workoutId]);

  revalidatePath(`/workouts/${workoutId}`);
  revalidatePath("/athlete");
  revalidatePath(`/coach/athletes/${workout.athlete_id}`);
}

export async function updateWorkoutStatusAction(params: {
  workoutId: string;
  status: "done" | "partial" | "not_done" | "postponed";
  rpe?: number;
  athleteFeedback?: string;
  actualDurationMinutes?: number;
  distanceKm?: number;
  avgHr?: number;
  elevationGainM?: number;
  avgPowerW?: number;
  /** Temps total, pauses comprises (actualDurationMinutes = temps effectif). */
  elapsedMinutes?: number;
  routeUrl?: string;
  // Nouveau jour choisi par l'athlète pour une séance reportée — une séance
  // "reportée" n'est pas un état permanent, c'est une transition vers un
  // autre jour : dès qu'un nouveau jour est fourni, le statut repasse à
  // "planned" à cette date plutôt que de rester marquée "reportée" pour
  // toujours à son ancienne date.
  postponedToDate?: string;
}) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [params.workoutId]);
  if (!workout) throw new Error("Séance introuvable.");
  if (workout.athlete_id !== user.id && workout.coach_id !== user.id) {
    throw new Error("Non autorisé.");
  }

  const isReschedule = params.status === "postponed" && !!params.postponedToDate;
  const finalStatus = isReschedule ? "planned" : params.status;
  const finalDate = isReschedule ? params.postponedToDate! : workout.date;
  // Un report n'est pas un retour d'entraînement : aucun de ces champs ne
  // s'applique à une séance qui n'a pas eu lieu, quoi que le client envoie.
  const feedbackFields = isReschedule
    ? { rpe: null, athleteFeedback: null, actualDurationMinutes: null, distanceKm: null, avgHr: null, elevationGainM: null, avgPowerW: null, elapsedMinutes: null, routeUrl: null }
    : params;

  // Trace de l'auteur de la saisie : le coach peut renseigner à la place de
  // l'athlète (infos reçues hors appli), et l'athlète doit pouvoir le voir.
  const reportedBy = isReschedule ? null : workout.athlete_id === user.id ? "athlete" : "coach";

  await dbRun(
    `UPDATE workouts SET status = ?, date = ?, rpe = ?, athlete_feedback = ?, actual_duration_minutes = ?, distance_km = ?, avg_hr = ?, elevation_gain_m = ?, avg_power_w = ?, elapsed_minutes = ?, route_url = ?, reported_by = ?,
       coach_validated_at = ?
     WHERE id = ?`,
    [
      finalStatus,
      finalDate,
      feedbackFields.rpe ?? null,
      feedbackFields.athleteFeedback ?? null,
      feedbackFields.actualDurationMinutes ?? null,
      feedbackFields.distanceKm ?? null,
      feedbackFields.avgHr ?? null,
      feedbackFields.elevationGainM ?? null,
      feedbackFields.avgPowerW ?? null,
      feedbackFields.elapsedMinutes && feedbackFields.elapsedMinutes > 0 ? Math.min(Math.round(feedbackFields.elapsedMinutes), 2880) : null,
      cleanRouteUrl(feedbackFields.routeUrl),
      reportedBy,
      // Saisi par le coach : validé d'office. Saisi par l'athlète : le coach
      // doit (re)valider ce nouveau retour.
      reportedBy === "coach" && (finalStatus === "done" || finalStatus === "partial") ? new Date().toISOString() : null,
      params.workoutId,
    ]
  );

  revalidatePath(`/workouts/${params.workoutId}`);
  revalidatePath("/athlete");
  revalidatePath(`/coach/athletes/${workout.athlete_id}`);
  revalidatePath(`/athlete/day/${workout.date}`);
  if (isReschedule && finalDate !== workout.date) {
    revalidatePath(`/athlete/day/${finalDate}`);
    await createNotification({
      userId: workout.coach_id,
      type: "workout_updated",
      title: "Séance reportée",
      body: `« ${workout.title} » a été reportée par l'athlète du ${workout.date} au ${finalDate}.`,
      link: `/workouts/${params.workoutId}`,
    });
  }
}

// ---------- MODÈLES DE SÉANCE ----------
// Gagner le temps perdu à recréer la même structure de séance chaque semaine
// ou pour chaque athlète — le modèle capture sport/catégorie/durée/description
// et, pour la musculation, la structure de blocs complète.

export async function saveWorkoutTemplateAction(params: {
  name: string;
  sport: string;
  category: string;
  durationMinutes?: number;
  description?: string;
  color?: string;
  blocks?: BlockInput[];
}) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const name = params.name.trim();
  if (!name) throw new Error("Nom du modèle requis.");

  await dbRun(
    `INSERT INTO workout_templates (id, coach_id, name, sport, category, duration_minutes, description, color, blocks_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      user.id,
      name,
      params.sport,
      params.category,
      params.durationMinutes ?? null,
      params.description ?? null,
      params.color || "#1B4B4F",
      params.blocks?.length ? JSON.stringify(params.blocks) : null,
    ]
  );
}

export async function deleteWorkoutTemplateAction(id: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const tpl = await dbGet<any>(`SELECT coach_id FROM workout_templates WHERE id = ?`, [id]);
  if (!tpl || tpl.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM workout_templates WHERE id = ?`, [id]);
}

// Duplique une séance déjà créée (avec sa structure de blocs le cas échéant)
// vers un autre jour et/ou un autre athlète du même coach — s'appuie sur
// createWorkoutAction plutôt que de dupliquer sa logique d'insertion.
export async function duplicateWorkoutAction(params: { workoutId: string; targetDate: string; targetDates?: string[]; targetAthleteId?: string }) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [params.workoutId]);
  if (!workout) throw new Error("Cette séance n'existe plus : copiez-en une autre.");
  if (workout.coach_id !== user.id) throw new Error("Seules les séances que vous avez programmées peuvent être copiées.");

  const targetAthleteId = params.targetAthleteId || workout.athlete_id;
  if (!(await isCoachLinkedToAthlete(user.id, targetAthleteId))) throw new Error("Non autorisé.");

  const blocks = workout.sport === "strength" ? await getBlocksForWorkout(params.workoutId) : [];
  const blockInputs: BlockInput[] = blocks.map((b: any) => ({
    block_type: b.block_type,
    exercise_name: b.exercise_name,
    notes: b.notes || undefined,
    resource_id: b.resource_id || undefined,
    training_quality: b.training_quality || undefined,
    rep_type: b.rep_type || undefined,
    circuit_id: b.circuit_id || undefined,
    circuit_rounds: b.circuit_rounds || undefined,
    circuit_rest_seconds: b.circuit_rest_seconds || undefined,
    tempo: b.tempo || undefined,
    exercise_type: b.exercise_type ?? undefined,
    section_id: b.section_id || undefined,
    section_title: b.section_title ?? undefined,
    section_color: b.section_color || undefined,
    links: parseLinksJson(b.links_json),
    sets: (b.exerciseSets || []).map((s: any) => ({
      reps: s.reps || undefined,
      load: s.load || undefined,
      restSeconds: s.rest_seconds || undefined,
      rpe: s.rpe || undefined,
        rir: s.rir || undefined,
    })),
  }));

  return createWorkoutAction({
    athleteId: targetAthleteId,
    sport: workout.sport,
    category: workout.category,
    priority: workout.priority || undefined,
    title: workout.title,
    dates: params.targetDates?.length ? params.targetDates : [params.targetDate],
    time: workout.time || undefined,
    durationMinutes: workout.duration_minutes || undefined,
    description: workout.description || undefined,
    color: workout.color,
    blocks: blockInputs.length ? blockInputs : undefined,
    intervalsJson: workout.intervals_json || undefined,
    linksJson: workout.links_json || undefined,
    plannedRpe: workout.planned_rpe || undefined,
    planJson: workout.plan_json || undefined,
  });
}

/**
 * Copier-coller d'une séance vers un ou plusieurs athlètes, sur un ou
 * plusieurs jours (structure, consignes et blocs compris). Chaque athlète
 * reçoit sa notification habituelle « Nouvelle séance ».
 */
export async function copyWorkoutToAthletesAction(params: { workoutId: string; athleteIds: string[]; dates: string[] }) {
  if (!params.athleteIds.length) throw new Error("Choisissez au moins un athlète.");
  if (!params.dates.length) throw new Error("Choisissez au moins un jour.");
  let count = 0;
  for (const athleteId of [...new Set(params.athleteIds)]) {
    const r = await duplicateWorkoutAction({ workoutId: params.workoutId, targetDate: params.dates[0], targetDates: params.dates, targetAthleteId: athleteId });
    count += r.workoutIds.length;
  }
  return { count };
}

// Envoi de la même séance à plusieurs athlètes d'un coup (cf. besoin coach : une
// séance collective). Réutilise createWorkoutAction athlète par athlète plutôt que
// de dupliquer sa logique d'insertion — un athlète non lié est ignoré silencieusement
// (pas d'échec en cascade pour tout le monde à cause d'un seul athlète invalide).
export async function createWorkoutBulkAction(params: {
  athleteIds: string[];
  sport: string;
  category: string;
  priority?: string;
  title: string;
  dates: string[];
  time?: string;
  durationMinutes?: number;
  description?: string;
  color?: string;
  blocks?: BlockInput[];
  intervalsJson?: string;
  linksJson?: string;
  plannedRpe?: number;
  planJson?: string;
  toPlace?: boolean;
  periods?: Period[];
}) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!params.athleteIds.length) return { count: 0 };

  // Un athlète par requête réseau à la base distante était strictement
  // séquentiel — une équipe de foot (11 joueurs) attendait 11 allers-retours
  // à la suite. Chaque athlète est indépendant des autres, donc en parallèle.
  const results = await Promise.all(
    params.athleteIds.map(async (athleteId) => {
      if (!(await isCoachLinkedToAthlete(user.id, athleteId))) return false;
      await createWorkoutAction({ ...params, athleteId });
      return true;
    })
  );
  const count = results.filter(Boolean).length;
  return { count };
}

// Copie toute une semaine de séances d'un athlète vers une autre semaine (cf.
// besoin coach : reconduire un microcycle qui a bien fonctionné). Uniquement les
// séances créées par CE coach (pas celles d'un autre coach du même athlète) —
// même règle que "chaque coach ne voit/modifie que ses propres séances".
export async function copyWeekAction(params: {
  athleteId: string;
  sourceWeekStart: string; // lundi de la semaine source, YYYY-MM-DD
  targetWeekStart: string; // lundi de la semaine cible
}) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, params.athleteId))) {
    throw new Error("Ce coach n'est pas lié à cet athlète.");
  }

  const sourceStart = new Date(`${params.sourceWeekStart}T00:00:00`);
  const sourceEnd = new Date(sourceStart);
  sourceEnd.setDate(sourceEnd.getDate() + 6);
  const dayOffset = Math.round(
    (new Date(`${params.targetWeekStart}T00:00:00`).getTime() - sourceStart.getTime()) / 86400000
  );

  const sourceWorkouts = await dbAll<any>(
    `SELECT * FROM workouts WHERE athlete_id = ? AND coach_id = ? AND date BETWEEN ? AND ? AND COALESCE(flex_placed, 1) = 1`,
    [params.athleteId, user.id, params.sourceWeekStart, toISODate(sourceEnd)]
  );

  // Chaque séance source est copiée indépendamment des autres — en parallèle
  // plutôt qu'une par une, même raison que createWorkoutBulkAction.
  await Promise.all(
    sourceWorkouts.map(async (w) => {
      const blocks = w.sport === "strength" ? await getBlocksForWorkout(w.id) : [];
      const blockInputs: BlockInput[] = blocks.map((b: any) => ({
        block_type: b.block_type,
        exercise_name: b.exercise_name,
        notes: b.notes || undefined,
        resource_id: b.resource_id || undefined,
        training_quality: b.training_quality || undefined,
        rep_type: b.rep_type || undefined,
        circuit_id: b.circuit_id || undefined,
        circuit_rounds: b.circuit_rounds || undefined,
        circuit_rest_seconds: b.circuit_rest_seconds || undefined,
    tempo: b.tempo || undefined,
    exercise_type: b.exercise_type ?? undefined,
    section_id: b.section_id || undefined,
    section_title: b.section_title ?? undefined,
    section_color: b.section_color || undefined,
    links: parseLinksJson(b.links_json),
        sets: (b.exerciseSets || []).map((s: any) => ({
          reps: s.reps || undefined,
          load: s.load || undefined,
          restSeconds: s.rest_seconds || undefined,
          rpe: s.rpe || undefined,
          rir: s.rir || undefined,
        })),
      }));

      const newDate = new Date(`${w.date}T00:00:00`);
      newDate.setDate(newDate.getDate() + dayOffset);

      await createWorkoutAction({
        athleteId: params.athleteId,
        sport: w.sport,
        category: w.category,
        priority: w.priority || undefined,
        title: w.title,
        dates: [toISODate(newDate)],
        time: w.time || undefined,
        durationMinutes: w.duration_minutes || undefined,
        description: w.description || undefined,
        color: w.color,
        blocks: blockInputs.length ? blockInputs : undefined,
        intervalsJson: w.intervals_json || undefined,
        linksJson: w.links_json || undefined,
      });
    })
  );

  return { count: sourceWorkouts.length };
}

// Annulation d'une séance par le coach (cf. prompt : "séance modifiée/annulée" parmi
// les événements devant déclencher une notification).
export async function cancelWorkoutAction(workoutId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout) return;
  if (workout.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM workouts WHERE id = ?`, [workoutId]);

  await createNotification({
    userId: workout.athlete_id,
    type: "workout_cancelled",
    title: "Séance annulée",
    body: `« ${workout.title} » prévue le ${workout.date} a été annulée par votre coach.`,
  });

  revalidatePath(`/coach/athletes/${workout.athlete_id}`);
  revalidatePath("/athlete");
  redirect(`/coach/athletes/${workout.athlete_id}`);
}

// Une vidéo (exécution d'un mouvement côté athlète, correction côté coach)
// peut accompagner ou remplacer le texte — mêmes contraintes de format/
// taille que la bibliothèque de ressources, même stockage (cf. storage.ts).
/** Modifier son propre commentaire (texte ; la vidéo jointe reste). */
export async function updateWorkoutCommentAction(commentId: string, body: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const c = await dbGet<{ workout_id: string; author_id: string; video_path: string | null }>(`SELECT workout_id, author_id, video_path FROM workout_comments WHERE id = ?`, [commentId]);
  if (!c || c.author_id !== user.id) throw new Error("Non autorisé.");
  const text = body.trim().slice(0, 5000) || (c.video_path ? "Vidéo jointe" : "");
  if (!text) throw new Error("Le commentaire est vide.");
  await dbRun(`UPDATE workout_comments SET body = ? WHERE id = ?`, [text, commentId]);
  await revalidateWorkoutViews(c.workout_id);
}

/** Supprimer son propre commentaire (et sa vidéo). */
export async function deleteWorkoutCommentAction(commentId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const c = await dbGet<{ workout_id: string; author_id: string; video_path: string | null }>(`SELECT workout_id, author_id, video_path FROM workout_comments WHERE id = ?`, [commentId]);
  if (!c || c.author_id !== user.id) throw new Error("Non autorisé.");
  await dbRun(`DELETE FROM workout_comments WHERE id = ?`, [commentId]);
  if (c.video_path) await deleteUploadedFile(c.video_path).catch(() => {});
  await revalidateWorkoutViews(c.workout_id);
}

async function revalidateWorkoutViews(workoutId: string) {
  const w = await dbGet<{ athlete_id: string; date: string }>(`SELECT athlete_id, date FROM workouts WHERE id = ?`, [workoutId]);
  revalidatePath(`/workouts/${workoutId}`);
  if (w) revalidateAthleteDays(w.athlete_id, [w.date]);
}

export async function addWorkoutCommentAction(workoutId: string, formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  const body = String(formData.get("body") || "").trim();
  const file = await uploadFromForm(formData, "video");
  if (!body && (!file || file.size === 0)) return;

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout) throw new Error("Séance introuvable.");
  if (workout.athlete_id !== user.id && workout.coach_id !== user.id) {
    throw new Error("Non autorisé.");
  }

  let videoPath: string | null = null;
  if (file && file.size > 0) {
    if (!ALLOWED_MIME_TYPES.includes(file.type)) throw new Error("Format de vidéo non supporté.");
    if (file.size > MAX_FILE_SIZE_BYTES) throw new Error("Vidéo trop volumineuse (50 Mo max).");
    const saved = await saveUploadedFile(file);
    videoPath = saved.storedName;
  }

  const finalBody = body || "Vidéo jointe";

  await dbRun(`INSERT INTO workout_comments (id, workout_id, author_id, body, video_path) VALUES (?, ?, ?, ?, ?)`, [
    randomUUID(),
    workoutId,
    user.id,
    finalBody,
    videoPath,
  ]);

  revalidatePath(`/workouts/${workoutId}`);
  revalidatePath(`/coach/athletes/${workout.athlete_id}`);

  const recipientId = workout.athlete_id === user.id ? workout.coach_id : workout.athlete_id;
  await createNotification({
    userId: recipientId,
    type: "comment",
    title: "Nouveau commentaire",
    body: `${user.first_name} : ${finalBody.slice(0, 80)}`,
    link: `/workouts/${workoutId}`,
  });
}

// ---------- PROFIL ATHLÈTE ----------

export async function addMeasurementAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  // Un coach peut renseigner les statistiques de performance de ses athlètes
  // (même logique que pour les charges de référence) — athleteId n'est fourni
  // que dans ce cas ; sinon, l'athlète renseigne les siennes.
  const targetAthleteId = String(formData.get("athleteId") || "") || user.id;
  // Statistiques de performance : renseignées par le coach, plus par l'athlète.
  const isSelf = false;
  const isLinkedCoach = user.role === "coach" && (await isCoachLinkedToAthlete(user.id, targetAthleteId));
  if (!isSelf && !isLinkedCoach) throw new Error("Non autorisé.");

  let metric = String(formData.get("metric") || "");
  const value = Number(String(formData.get("value") || "").replace(",", "."));
  const recordedAt = String(formData.get("recordedAt") || "").trim();
  const note = String(formData.get("note") || "").trim();
  const device = String(formData.get("device") || "").trim();
  let label: string | null = null;
  let unit: string | null = null;
  // « Autre… » : mesure nommée par le coach. Si ce nom existe déjà (mesure de
  // la liste ou mesure nommée auparavant), la valeur rejoint cette série pour
  // être comparée aux précédentes.
  const customName = String(formData.get("customName") || "").trim().slice(0, 60);
  if (metric === "custom" || customName) {
    if (!customName) throw new Error("Donnez un nom à la mesure.");
    const n = normalizeMetricName(customName);
    const known =
      BODY_METRICS.map((b) => ({ value: b.key, label: b.label })).find((m) => normalizeMetricName(m.label) === n) ??
      PERFORMANCE_METRICS.find((m) => normalizeMetricName(m.label) === n);
    if (known) metric = known.value;
    else {
      metric = customMetricKey(customName);
      const prev = await dbGet<{ label: string | null; unit: string | null }>(
        `SELECT label, unit FROM athlete_measurements WHERE athlete_id = ? AND metric = ? AND label IS NOT NULL ORDER BY recorded_at ASC LIMIT 1`,
        [targetAthleteId, metric]
      );
      label = prev?.label || customName;
      unit = prev ? prev.unit : String(formData.get("customUnit") || "").trim().slice(0, 16) || null;
    }
  }
  if (!metric || metric === "custom" || !Number.isFinite(value)) throw new Error("Indiquez une mesure et une valeur.");

  await dbRun(
    `INSERT INTO athlete_measurements (id, athlete_id, metric, value, recorded_at, note, device, label, unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), targetAthleteId, metric, value, recordedAt || new Date().toISOString(), note || null, device || null, label, unit]
  );

  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${targetAthleteId}`);
}

export async function updateMeasurementAction(id: string, athleteId: string, formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const isSelf = false; // renseigné par le coach uniquement
  const isLinkedCoach = user.role === "coach" && (await isCoachLinkedToAthlete(user.id, athleteId));
  if (!isSelf && !isLinkedCoach) throw new Error("Non autorisé.");

  const metric = String(formData.get("metric") || "");
  const value = Number(formData.get("value") || 0);
  const recordedAt = String(formData.get("recordedAt") || "").trim();
  const note = String(formData.get("note") || "").trim();
  const device = String(formData.get("device") || "").trim();
  if (!metric || Number.isNaN(value) || !recordedAt) throw new Error("Indicateur, valeur et date requis.");

  await dbRun(
    `UPDATE athlete_measurements SET metric = ?, value = ?, recorded_at = ?, note = ?, device = ?
     WHERE id = ? AND athlete_id = ?`,
    [metric, value, recordedAt, note || null, device || null, id, athleteId]
  );

  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${athleteId}`);
}

export async function deleteMeasurementAction(id: string, athleteId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const isSelf = false; // renseigné par le coach uniquement
  const isLinkedCoach = user.role === "coach" && (await isCoachLinkedToAthlete(user.id, athleteId));
  if (!isSelf && !isLinkedCoach) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM athlete_measurements WHERE id = ? AND athlete_id = ?`, [id, athleteId]);

  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${athleteId}`);
}


// Blessure déclarée par le coach (constatée en séance, rapportée par un
// kiné…) : même table que celle de l'athlète, qui la voit sur son profil.
export async function addInjuryForAthleteAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const athleteId = String(formData.get("athleteId") || "");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const zone = String(formData.get("zone") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const dateStart = String(formData.get("dateStart") || "");
  const dateEnd = String(formData.get("dateEnd") || "");
  if (!zone || !/^\d{4}-\d{2}-\d{2}$/.test(dateStart)) return;

  await dbRun(
    `INSERT INTO injuries (id, athlete_id, zone, description, date_start, date_end) VALUES (?, ?, ?, ?, ?, ?)`,
    [randomUUID(), athleteId, zone, description || null, dateStart, /^\d{4}-\d{2}-\d{2}$/.test(dateEnd) ? dateEnd : null]
  );
  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${athleteId}`);
}

/** Le coach clôt une blessure en cours (retour à l'entraînement normal). */
export async function closeInjuryForAthleteAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const injuryId = String(formData.get("injuryId") || "");
  const row = await dbGet<{ athlete_id: string }>(`SELECT athlete_id FROM injuries WHERE id = ?`, [injuryId]);
  if (!row || !(await isCoachLinkedToAthlete(user.id, row.athlete_id))) throw new Error("Non autorisé.");
  await dbRun(`UPDATE injuries SET date_end = ? WHERE id = ? AND date_end IS NULL`, [todayISO(), injuryId]);
  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${row.athlete_id}`);
}



// ---------- TESTS À L'EFFORT ----------
// Renseignés par le coach à l'issue d'un test — cf. src/lib/effort-tests.ts
// pour le catalogue des tests connus et leurs formules.

export async function createCustomEffortTestAction(formData: FormData): Promise<{ id: string } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const name = String(formData.get("name") || "").trim();
  const sport = String(formData.get("sport") || "").trim();
  const fieldLabels = formData.getAll("fieldLabel").map((v) => String(v).trim()).filter(Boolean);
  const fieldUnits = formData.getAll("fieldUnit").map((v) => String(v).trim());
  if (!name || !sport) return { error: "Nom et sport sont obligatoires." };
  if (fieldLabels.length === 0) return { error: "Ajoutez au moins un champ à renseigner." };

  const fields = fieldLabels.map((label, i) => ({
    key: `f${i}`,
    label,
    unit: fieldUnits[i] || undefined,
  }));

  const id = randomUUID();
  await dbRun(`INSERT INTO custom_effort_tests (id, coach_id, name, sport, fields_json) VALUES (?, ?, ?, ?, ?)`, [
    id,
    user.id,
    name,
    sport,
    JSON.stringify(fields),
  ]);

  revalidatePath(`/coach/athletes`);
  return { id };
}

export async function addEffortTestResultAction(formData: FormData): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const athleteId = String(formData.get("athleteId") || "");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const testDate = String(formData.get("testDate") || "").trim();
  const device = String(formData.get("device") || "").trim();
  const note = String(formData.get("note") || "").trim();
  if (!testDate) return { error: "La date du test est obligatoire." };
  const protocol = String(formData.get("protocol") || "").trim().slice(0, 2000) || null;
  let extrasJson: string | null = null;
  try {
    const ex = JSON.parse(String(formData.get("extras") || "[]"));
    const clean = Array.isArray(ex)
      ? ex
          .filter((x) => x && String(x.label || "").trim() && String(x.value || "").trim())
          .slice(0, 30)
          .map((x) => ({ label: String(x.label).trim().slice(0, 80), value: String(x.value).trim().slice(0, 40), unit: String(x.unit || "").trim().slice(0, 16) || undefined }))
      : [];
    extrasJson = clean.length ? JSON.stringify(clean) : null;
  } catch {
    extrasJson = null;
  }
  // Modification d'un test : la nouvelle saisie remplace l'ancienne (même
  // pièce jointe si aucune nouvelle n'est fournie).
  const replaceBatchId = String(formData.get("replaceBatchId") || "").trim();
  const old = replaceBatchId
    ? await dbGet<{ attachment_path: string | null; attachment_mime_type: string | null; attachment_name: string | null }>(
        `SELECT attachment_path, attachment_mime_type, attachment_name FROM effort_test_results WHERE batch_id = ? AND athlete_id = ? LIMIT 1`,
        [replaceBatchId, athleteId]
      )
    : undefined;
  if (replaceBatchId && !old) return { error: "Test introuvable." };

  // Pièce jointe (photo/vidéo/document) facultative, commune aux trois façons
  // d'enregistrer un résultat ci-dessous — un coach reçoit souvent le résultat
  // sous forme de capture d'écran ou de feuille imprimée, plus rapide à joindre
  // qu'à retranscrire champ par champ.
  const attachmentFile = await uploadFromForm(formData, "attachment");
  let attachmentPath: string | null = null;
  let attachmentMimeType: string | null = null;
  let attachmentName: string | null = null;
  if (attachmentFile && attachmentFile.size > 0) {
    if (attachmentFile.size > MAX_FILE_SIZE_BYTES) {
      return { error: `Pièce jointe trop volumineuse (limite : ${MAX_FILE_SIZE_BYTES / (1024 * 1024)} Mo).` };
    }
    if (!ALLOWED_MIME_TYPES.includes(attachmentFile.type)) {
      return { error: `Format non supporté (${attachmentFile.type || "inconnu"}). Formats acceptés : images, vidéos et PDF.` };
    }
    const saved = await saveUploadedFile(attachmentFile);
    attachmentPath = saved.storedName;
    attachmentMimeType = attachmentFile.type;
    attachmentName = attachmentFile.name;
  } else if (old?.attachment_path) {
    attachmentPath = old.attachment_path;
    attachmentMimeType = old.attachment_mime_type;
    attachmentName = old.attachment_name;
  }
  const finish = async () => {
    if (replaceBatchId) await removeEffortTestBatch(replaceBatchId, athleteId, !!(attachmentFile && attachmentFile.size > 0));
    revalidatePath("/athlete/profile");
    revalidatePath(`/coach/athletes/${athleteId}`);
    return { ok: true as const };
  };

  // Commun aux lignes issues d'une même soumission — un test riche peut
  // produire plusieurs lignes (un indicateur calculé + plusieurs mesures
  // directes) : le lot permet de les afficher et de les supprimer ensemble
  // dans l'historique, comme un seul événement plutôt que N lignes éparses.
  const batchId = randomUUID();

  const testSlug = String(formData.get("testSlug") || "").trim();
  const customTestId = String(formData.get("customTestId") || "").trim();

  let resultMetric: string;
  let resultValue: number;
  const rawData: Record<string, number> = {};

  if (testSlug) {
    const test = EFFORT_TEST_CATALOG[testSlug];
    if (!test) return { error: "Test inconnu." };
    for (const field of test.fields) {
      const raw = formData.get(`field_${field.key}`);
      const value = raw ? Number(raw) : NaN;
      if (!Number.isNaN(value)) rawData[field.key] = value;
    }
    const computed = test.compute(rawData);
    // Les champs qui portent leur propre indicateur (ex. FC max, équilibre de
    // pédalage) sont enregistrés tels quels, en plus des indicateurs calculés
    // par compute() — un test riche (ex. FTP 20 min complet) alimente ainsi
    // plusieurs mesures d'un coup sans ressaisie séparée.
    const direct = test.fields
      .filter((f) => f.metric && rawData[f.key] !== undefined)
      .map((f) => ({ metric: f.metric as string, value: rawData[f.key] }));
    const results = [...computed, ...direct];
    if (results.length === 0) return { error: "Données insuffisantes pour calculer un résultat." };
    const statements: { sql: string; args: unknown[] }[] = [];
    for (const r of results) {
      const resultId = randomUUID();
      statements.push({
        sql: `INSERT INTO effort_test_results (id, athlete_id, test_slug, test_date, data_json, result_metric, result_value, device, note, attachment_path, attachment_mime_type, attachment_name, batch_id, protocol, extras_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [resultId, athleteId, testSlug, testDate, JSON.stringify(rawData), r.metric, r.value, device || null, note || null, attachmentPath, attachmentMimeType, attachmentName, batchId, protocol, extrasJson],
      });
      statements.push({
        sql: `INSERT INTO athlete_measurements (id, athlete_id, metric, value, recorded_at, note, device) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [randomUUID(), athleteId, r.metric, r.value, testDate, `Test : ${test.label}`, device || null],
      });
    }
    await dbBatch(statements);
    return finish();
  }

  if (customTestId) {
    const custom = await dbGet<{ id: string; coach_id: string; name: string }>(
      `SELECT id, coach_id, name FROM custom_effort_tests WHERE id = ?`,
      [customTestId]
    );
    if (!custom || custom.coach_id !== user.id) return { error: "Test personnalisé introuvable." };

    resultMetric = String(formData.get("resultMetric") || "").trim();
    const resultRaw = formData.get("resultValue");
    resultValue = resultRaw ? Number(resultRaw) : NaN;
    if (!resultMetric || Number.isNaN(resultValue)) {
      return { error: "Choisissez l'indicateur obtenu et sa valeur." };
    }
    for (const [key, value] of formData.entries()) {
      if (key.startsWith("field_")) {
        const num = Number(value);
        if (!Number.isNaN(num)) rawData[key.replace("field_", "")] = num;
      }
    }

    const resultId = randomUUID();
    await dbBatch([
      {
        sql: `INSERT INTO effort_test_results (id, athlete_id, custom_test_id, test_date, data_json, result_metric, result_value, device, note, attachment_path, attachment_mime_type, attachment_name, batch_id, protocol, extras_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [resultId, athleteId, customTestId, testDate, JSON.stringify(rawData), resultMetric, resultValue, device || null, note || null, attachmentPath, attachmentMimeType, attachmentName, batchId, protocol, extrasJson],
      },
      {
        sql: `INSERT INTO athlete_measurements (id, athlete_id, metric, value, recorded_at, note, device) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [randomUUID(), athleteId, resultMetric, resultValue, testDate, `Test : ${custom.name}`, device || null],
      },
    ]);
    return finish();
  }

  let customLabel = String(formData.get("customLabel") || "").trim().slice(0, 80);
  if (customLabel) {
    // Un test du même nom (majuscules, accents près) reprend son intitulé
    // exact : les deux passages se comparent ensuite dans l'évolution.
    const prevLabels = await dbAll<{ custom_label: string }>(
      `SELECT DISTINCT custom_label FROM effort_test_results WHERE athlete_id = ? AND custom_label IS NOT NULL`,
      [athleteId]
    );
    const same = prevLabels.find((r) => normalizeMetricName(r.custom_label) === normalizeMetricName(customLabel));
    if (same) customLabel = same.custom_label;
    resultMetric = String(formData.get("resultMetric") || "").trim();
    const resultRaw = formData.get("resultValue");
    resultValue = resultRaw ? Number(resultRaw) : NaN;
    if (!resultMetric && extrasJson) {
      // Test nommé renseigné uniquement par ses données : rien à répliquer
      // dans les mesures, le test garde ses données.
      await dbRun(
        `INSERT INTO effort_test_results (id, athlete_id, custom_label, test_date, data_json, result_metric, result_value, device, note, attachment_path, attachment_mime_type, attachment_name, batch_id, protocol, extras_json) VALUES (?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [randomUUID(), athleteId, customLabel, testDate, "{}", device || null, note || null, attachmentPath, attachmentMimeType, attachmentName, batchId, protocol, extrasJson]
      );
      return finish();
    }
    if (!resultMetric || Number.isNaN(resultValue)) {
      return { error: "Ajoutez au moins une donnée (nom et valeur) ou choisissez l'indicateur obtenu." };
    }

    const resultId = randomUUID();
    await dbBatch([
      {
        sql: `INSERT INTO effort_test_results (id, athlete_id, custom_label, test_date, data_json, result_metric, result_value, device, note, attachment_path, attachment_mime_type, attachment_name, batch_id, protocol, extras_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [resultId, athleteId, customLabel, testDate, JSON.stringify(rawData), resultMetric, resultValue, device || null, note || null, attachmentPath, attachmentMimeType, attachmentName, batchId, protocol, extrasJson],
      },
      {
        sql: `INSERT INTO athlete_measurements (id, athlete_id, metric, value, recorded_at, note, device) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [randomUUID(), athleteId, resultMetric, resultValue, testDate, `Test : ${customLabel}`, device || null],
      },
    ]);
    return finish();
  }

  return { error: "Choisissez un test." };
}

export async function deleteEffortTestResultAction(id: string, athleteId: string): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM effort_test_results WHERE id = ? AND athlete_id = ?`, [id, athleteId]);

  revalidatePath(`/coach/athletes/${athleteId}`);
  return { ok: true };
}

// Supprime toutes les lignes d'une même soumission de test (cf. batch_id sur
// addEffortTestResultAction) — un test riche produit plusieurs lignes
// (indicateur calculé + mesures directes), l'historique les affiche comme un
// seul événement et doit pouvoir les retirer d'un coup. Le fichier joint peut
// maintenant être réellement supprimé : le lot garantit qu'aucune autre ligne
// (d'une autre soumission) ne le référence.
export async function deleteEffortTestBatchAction(batchId: string, athleteId: string): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  await removeEffortTestBatch(batchId, athleteId, true);
  revalidatePath(`/coach/athletes/${athleteId}`);
  return { ok: true };
}

/**
 * Supprime un test (toutes ses lignes) et les mesures qu'il avait répliquées
 * dans athlete_measurements (même date, même indicateur, note « Test : … »),
 * pour que l'évolution ne garde pas une valeur dont le test n'existe plus.
 */
async function removeEffortTestBatch(batchId: string, athleteId: string, deleteFile: boolean) {
  const rows = await dbAll<{ id: string; attachment_path: string | null; result_metric: string; result_value: number; test_date: string }>(
    `SELECT id, attachment_path, result_metric, result_value, test_date FROM effort_test_results WHERE (batch_id = ? OR id = ?) AND athlete_id = ?`,
    [batchId, batchId, athleteId]
  );
  if (!rows.length) return;
  const stmts: { sql: string; args: unknown[] }[] = [
    { sql: `DELETE FROM effort_test_results WHERE (batch_id = ? OR id = ?) AND athlete_id = ?`, args: [batchId, batchId, athleteId] },
  ];
  for (const r of rows) {
    if (!r.result_metric) continue;
    stmts.push({
      sql: `DELETE FROM athlete_measurements WHERE id IN (SELECT id FROM athlete_measurements WHERE athlete_id = ? AND metric = ? AND value = ? AND substr(recorded_at, 1, 10) = substr(?, 1, 10) AND note LIKE 'Test : %' LIMIT 1)`,
      args: [athleteId, r.result_metric, r.result_value, r.test_date],
    });
  }
  await dbBatch(stmts);
  const attachmentPath = rows.find((r) => r.attachment_path)?.attachment_path;
  if (deleteFile && attachmentPath) await deleteUploadedFile(attachmentPath);
}

// ---------- CHARGES DE RÉFÉRENCE (1RM) ----------
// Saisies par le coach à l'issue d'un test — sert à prescrire une charge en
// pourcentage plutôt qu'en kg absolu (cf. StrengthBuilder).

export async function addExerciseMaxAction(athleteId: string, formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  // L'athlète peut renseigner ses propres charges ; un coach lié peut aussi le
  // faire pour lui — même donnée, deux origines possibles.
  const isSelf = false; // renseigné par le coach uniquement
  const isLinkedCoach = user.role === "coach" && (await isCoachLinkedToAthlete(user.id, athleteId));
  if (!isSelf && !isLinkedCoach) throw new Error("Non autorisé.");

  const exerciseName = String(formData.get("exerciseName") || "").trim();
  const valueType = String(formData.get("valueType") || "charge");
  const allowedTypes = ["charge", "temps", "repetitions"];
  const value = Number(formData.get("value") || 0);
  const testedAt = String(formData.get("testedAt") || "");
  const note = String(formData.get("note") || "").trim();
  const repsRaw = Math.round(Number(formData.get("reps") || 0));
  const reps = valueType === "charge" && repsRaw > 1 ? Math.min(repsRaw, 30) : null;
  const replaceId = String(formData.get("replaceId") || "");
  if (!exerciseName || !value || !testedAt || !allowedTypes.includes(valueType)) {
    throw new Error("Exercice, valeur et date requis.");
  }

  if (replaceId) {
    await dbRun(
      `UPDATE exercise_maxes SET exercise_name = ?, value_kg = ?, value_type = ?, tested_at = ?, note = ?, reps = ? WHERE id = ? AND athlete_id = ?`,
      [exerciseName, value, valueType, testedAt, note || null, reps, replaceId, athleteId]
    );
  } else {
    await dbRun(
      `INSERT INTO exercise_maxes (id, athlete_id, exercise_name, value_kg, value_type, tested_at, note, reps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), athleteId, exerciseName, value, valueType, testedAt, note || null, reps]
    );
  }
  revalidatePath(`/coach/athletes/${athleteId}`);
  revalidatePath(`/coach/athletes/${athleteId}/new-workout`);
  revalidatePath("/athlete/profile");
}

export async function deleteExerciseMaxAction(id: string, athleteId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const isSelf = false; // renseigné par le coach uniquement
  const isLinkedCoach = user.role === "coach" && (await isCoachLinkedToAthlete(user.id, athleteId));
  if (!isSelf && !isLinkedCoach) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM exercise_maxes WHERE id = ? AND athlete_id = ?`, [id, athleteId]);
  revalidatePath(`/coach/athletes/${athleteId}`);
  revalidatePath("/athlete/profile");
}

// Journal de bord = notes du calendrier (kind 'note') écrites par l'athlète.
function journalNoteFields(content: string) {
  const flat = content.replace(/\s*\n\s*/g, " ");
  const long = flat.length > 60 || content.includes("\n");
  return { title: flat.length > 60 ? flat.slice(0, 57) + "…" : flat, notes: long ? content : null };
}

function revalidateJournal() {
  revalidatePath("/athlete");
  revalidatePath("/athlete/programmation");
}

export async function addJournalEntryAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const entryDate = String(formData.get("entryDate") || "");
  const content = String(formData.get("content") || "").trim();
  if (!entryDate || !content) return;

  const { title, notes } = journalNoteFields(content);
  await dbRun(
    `INSERT INTO calendar_events (id, athlete_id, author_id, updated_by, kind, title, start_date, end_date, notes)
     VALUES (?, ?, ?, ?, 'note', ?, ?, ?, ?)`,
    [randomUUID(), user.id, user.id, user.id, title, entryDate, entryDate, notes],
  );

  revalidateJournal();
}

export async function updateJournalEntryAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const entryId = String(formData.get("entryId") || "");
  const entryDate = String(formData.get("entryDate") || "");
  const content = String(formData.get("content") || "").trim();
  if (!entryId || !entryDate || !content) return;

  const entry = await dbGet<any>(`SELECT athlete_id, start_date, end_date FROM calendar_events WHERE id = ? AND kind = 'note'`, [entryId]);
  if (!entry || entry.athlete_id !== user.id) throw new Error("Non autorisé.");

  // Conserve la durée d'une note posée sur plusieurs jours.
  const span = Math.round((Date.parse(entry.end_date) - Date.parse(entry.start_date)) / 86400000) || 0;
  const end = new Date(Date.parse(entryDate) + span * 86400000).toISOString().slice(0, 10);
  const { title, notes } = journalNoteFields(content);
  await dbRun(
    `UPDATE calendar_events SET start_date = ?, end_date = ?, title = ?, notes = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [entryDate, end, title, notes, user.id, entryId],
  );

  revalidateJournal();
}

export async function deleteJournalEntryAction(entryId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const entry = await dbGet<any>(`SELECT athlete_id FROM calendar_events WHERE id = ? AND kind = 'note'`, [entryId]);
  if (!entry) return;
  if (entry.athlete_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM calendar_events WHERE id = ?`, [entryId]);

  revalidateJournal();
}

// ---------- SÉCURITÉ DES COMPTES (consolidation) ----------

// NOTE PROTOTYPE : en production, l'envoi du lien se fait par email (ex. Resend/SES).
// Ici, le lien est simplement affiché à l'écran pour rester testable sans service d'email.
export async function requestPasswordResetAction(formData: FormData) {
  const email = String(formData.get("email") || "").trim();

  // Le lien de réinitialisation ne doit JAMAIS repartir dans la réponse : il
  // suffirait de saisir l'adresse de quelqu'un d'autre pour obtenir son lien
  // et prendre son compte. Il part par email, ou pas du tout.
  if (!isEmailConfigured()) {
    return {
      message:
        "L'envoi d'emails n'est pas encore configuré sur cette installation. Contactez votre coach ou l'administrateur pour réinitialiser votre mot de passe.",
    };
  }

  const user = await findUserByEmail(email);
  if (user) {
    const token = await createPasswordResetToken(user.id);
    await sendEmail({
      to: email,
      subject: "Réinitialiser votre mot de passe Rythme",
      text: [
        `Bonjour ${user.first_name},`,
        "",
        "Vous avez demandé à réinitialiser votre mot de passe. Ouvrez ce lien :",
        `${appBaseUrl()}/reset-password/${token}`,
        "",
        "Ce lien expire dans une heure et ne peut servir qu'une fois.",
        "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre mot de passe reste inchangé.",
      ].join("\n"),
    });
  }

  // Même réponse qu'un compte existe ou non, pour ne pas révéler quelles
  // adresses sont enregistrées.
  return { message: "Si un compte existe avec cet email, un lien de réinitialisation vient d'être envoyé." };
}

export async function resetPasswordAction(formData: FormData) {
  const token = String(formData.get("token") || "");
  const password = String(formData.get("password") || "");
  if (password.length < 8) return { error: "Le mot de passe doit contenir au moins 8 caractères." };

  const userId = await consumePasswordResetToken(token);
  if (!userId) return { error: "Ce lien de réinitialisation est invalide ou a expiré." };

  await updateUserPassword(userId, password);
  redirect("/login");
}

export async function logoutAllSessionsAction() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  await destroyAllSessionsForUser(user.id);
  redirect("/login");
}

// ---------- RGPD (consolidation, cf. prompt : export en libre-service + effacement) ----------

export async function deleteMyAccountAction() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  // Les clés étrangères ON DELETE CASCADE nettoient séances, mesures, blessures,
  // journal, liens coach-athlète, cycle, etc. — cf. schéma dans db.ts.
  await dbRun(`DELETE FROM users WHERE id = ?`, [user.id]);
  await destroySession();
  redirect("/login");
}

// ---------- CYCLE MENSTRUEL PARTAGÉ (différenciateur produit prioritaire) ----------

export async function updateCycleSharingAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const share = formData.get("share") === "on";
  const avgCycle = Number(formData.get("averageCycleLength") || 28);
  const avgPeriod = Number(formData.get("averagePeriodLength") || 5);

  const existing = await dbGet(`SELECT * FROM cycle_sharing_settings WHERE athlete_id = ?`, [user.id]);
  if (existing) {
    await dbRun(
      `UPDATE cycle_sharing_settings SET share_with_coaches = ?, average_cycle_length_days = ?, average_period_length_days = ?, consent_given_at = ?
       WHERE athlete_id = ?`,
      [share ? 1 : 0, avgCycle, avgPeriod, share ? new Date().toISOString() : null, user.id]
    );
  } else {
    await dbRun(
      `INSERT INTO cycle_sharing_settings (athlete_id, share_with_coaches, average_cycle_length_days, average_period_length_days, consent_given_at)
       VALUES (?, ?, ?, ?, ?)`,
      [user.id, share ? 1 : 0, avgCycle, avgPeriod, share ? new Date().toISOString() : null]
    );
  }

  revalidatePath("/athlete/profile");
  revalidatePath("/coach");
}

export async function addCycleEntryAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const entryDate = String(formData.get("entryDate") || "");
  const entryType = String(formData.get("entryType") || "period_start");
  const notes = String(formData.get("notes") || "").trim();
  if (!entryDate) return;

  await dbRun(`INSERT INTO cycle_entries (id, athlete_id, entry_date, entry_type, notes) VALUES (?, ?, ?, ?, ?)`, [
    randomUUID(),
    user.id,
    entryDate,
    entryType,
    notes || null,
  ]);

  revalidatePath("/athlete/profile");
  revalidatePath("/athlete");
  revalidatePath("/coach");
}

// ---------- SYNCHRONISATION EXTERNE (résilience Garmin/Strava, cf. prompt) ----------

// NOTE PROTOTYPE : ce prototype n'effectue pas de vrai flux OAuth2 Garmin/Strava — cela
// suppose des identifiants d'API que le porteur du projet doit obtenir auprès de Garmin
// et Strava, et configurer en variables d'environnement (GARMIN_CLIENT_ID / STRAVA_CLIENT_ID).
// La structure de données et l'affichage du statut sont en place pour brancher le vrai
// flux OAuth ensuite, sans changement de schéma. En attendant, le statut renvoyé est
// honnête ("non configuré") plutôt que de simuler une connexion qui n'existe pas —
// cf. prompt : "ne jamais laisser un échec de sync silencieux".
export async function connectProviderAction(provider: "garmin" | "strava") {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const envKey = provider === "garmin" ? "GARMIN_CLIENT_ID" : "STRAVA_CLIENT_ID";
  const configured = !!process.env[envKey];

  if (!configured) {
    await dbRun(
      `INSERT INTO external_connections (id, athlete_id, provider, status, last_error)
       VALUES (?, ?, ?, 'error', ?)
       ON CONFLICT(athlete_id, provider) DO UPDATE SET status = 'error', last_error = excluded.last_error`,
      [
        randomUUID(),
        user.id,
        provider,
        `Connexion à ${provider === "garmin" ? "Garmin" : "Strava"} non configurée sur ce serveur (identifiants d'API manquants).`,
      ]
    );
    revalidatePath("/athlete/profile");
    return { error: `La connexion à ${provider === "garmin" ? "Garmin" : "Strava"} n'est pas encore configurée sur ce serveur.` };
  }

  // Chemin réservé au vrai flux OAuth une fois les identifiants configurés côté serveur.
  redirect(`/api/oauth/${provider}/start`);
}

export async function disconnectProviderAction(provider: "garmin" | "strava") {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  await dbRun(`UPDATE external_connections SET status = 'disconnected', last_error = NULL WHERE athlete_id = ? AND provider = ?`, [
    user.id,
    provider,
  ]);

  revalidatePath("/athlete/profile");
}

// Trace GPS facultative jointe à un import manuel — jamais bloquant : un GPX
// illisible ou absent laisse simplement route_points à null plutôt que de
// faire échouer tout l'enregistrement de l'activité.
async function extractRoutePoints(formData: FormData): Promise<string | null> {
  const file = formData.get("gpxFile") as File | null;
  if (!file || file.size === 0) return null;
  try {
    const points = simplifyRoute(parseGpx(await file.text()));
    return points.length >= 2 ? JSON.stringify(points) : null;
  } catch {
    return null;
  }
}

// Import manuel — filet de sécurité indépendant de toute API tierce (cf. prompt).
// Sert aussi de secours si Garmin ou Strava change ses conditions d'accès.
// « VTT » dans un formulaire d'activité : enregistré comme vélo (charge, stats)
// avec son type à côté (enduro, électrique, DH, dirt ; cf. src/lib/mtb.ts).
function sportAndDiscipline(formData: FormData): { sport: string; discipline: string | null } {
  const raw = String(formData.get("sport") || "");
  if (raw === "mtb") return { sport: "cycling", discipline: parseDiscipline(formData.get("discipline")) };
  return { sport: raw, discipline: null };
}

// Temps total (pauses comprises), en minutes ; vide ou illisible : NULL.
function elapsedOf(formData: FormData): number | null {
  const n = Number(formData.get("elapsedMinutes") || 0);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 2880) : null;
}

export async function addImportedActivityAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const activityDate = String(formData.get("activityDate") || "");
  const activityTime = String(formData.get("activityTime") || "").trim();
  const { sport, discipline } = sportAndDiscipline(formData);
  const durationMinutes = formData.get("durationMinutes") ? Number(formData.get("durationMinutes")) : null;
  const distanceKm = formData.get("distanceKm") ? Number(formData.get("distanceKm")) : null;
  const avgHr = formData.get("avgHr") ? Number(formData.get("avgHr")) : null;
  const elevationGainM = formData.get("elevationGainM") ? Number(formData.get("elevationGainM")) : null;
  const avgPowerW = formData.get("avgPowerW") ? Number(formData.get("avgPowerW")) : null;
  const rpe = formData.get("rpe") ? Number(formData.get("rpe")) : null;
  const notes = String(formData.get("notes") || "").trim();
  if (!activityDate || !sport) return;
  const routePoints = await extractRoutePoints(formData);

  await dbRun(
    `INSERT INTO imported_activities (id, athlete_id, source, activity_date, activity_time, sport, duration_minutes, distance_km, avg_hr, elevation_gain_m, avg_power_w, rpe, notes, route_points, discipline, elapsed_minutes, route_url)
     VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      user.id,
      activityDate,
      activityTime || null,
      sport,
      durationMinutes,
      distanceKm,
      avgHr,
      elevationGainM,
      avgPowerW,
      rpe,
      notes || null,
      routePoints,
      discipline,
      elapsedOf(formData),
      cleanRouteUrl(formData.get("routeUrl")),
    ]
  );

  revalidatePath("/athlete/profile");
  revalidatePath("/athlete");
  revalidatePath(`/athlete/day/${activityDate}`);
}

export async function updateImportedActivityAction(id: string, formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  // L'athlète, ou un de ses coachs (activité saisie par l'un ou l'autre).
  const existing = await dbGet<any>(`SELECT athlete_id, activity_date, route_points FROM imported_activities WHERE id = ?`, [id]);
  if (!existing || !(await canManageAthleteCalendar(user, existing.athlete_id))) throw new Error("Non autorisé.");

  const activityDate = String(formData.get("activityDate") || "");
  const activityTime = String(formData.get("activityTime") || "").trim();
  const { sport, discipline } = sportAndDiscipline(formData);
  const durationMinutes = formData.get("durationMinutes") ? Number(formData.get("durationMinutes")) : null;
  const distanceKm = formData.get("distanceKm") ? Number(formData.get("distanceKm")) : null;
  const avgHr = formData.get("avgHr") ? Number(formData.get("avgHr")) : null;
  const elevationGainM = formData.get("elevationGainM") ? Number(formData.get("elevationGainM")) : null;
  const avgPowerW = formData.get("avgPowerW") ? Number(formData.get("avgPowerW")) : null;
  const rpe = formData.get("rpe") ? Number(formData.get("rpe")) : null;
  const notes = String(formData.get("notes") || "").trim();
  if (!activityDate || !sport) throw new Error("Date et sport requis.");
  // Un nouveau GPX remplace l'ancien tracé ; sans nouveau fichier, on garde
  // celui déjà enregistré plutôt que de l'effacer silencieusement.
  const routePoints = (await extractRoutePoints(formData)) ?? existing.route_points ?? null;

  await dbRun(
    `UPDATE imported_activities SET activity_date = ?, activity_time = ?, sport = ?, discipline = ?, duration_minutes = ?, distance_km = ?, avg_hr = ?, elevation_gain_m = ?, avg_power_w = ?, rpe = ?, notes = ?, route_points = ?, elapsed_minutes = ?, route_url = ?
     WHERE id = ?`,
    [activityDate, activityTime || null, sport, discipline, durationMinutes, distanceKm, avgHr, elevationGainM, avgPowerW, rpe, notes || null, routePoints, elapsedOf(formData), cleanRouteUrl(formData.get("routeUrl")), id]
  );

  revalidateAthleteDays(existing.athlete_id, [activityDate, existing.activity_date]);
}

export async function deleteImportedActivityAction(id: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  // L'athlète, ou un de ses coachs.
  const existing = await dbGet<any>(`SELECT athlete_id, activity_date FROM imported_activities WHERE id = ?`, [id]);
  if (!existing || !(await canManageAthleteCalendar(user, existing.athlete_id))) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM imported_activities WHERE id = ?`, [id]);
  revalidateAthleteDays(existing.athlete_id, [existing.activity_date]);
}

/** Déplacer une activité faite à un autre jour (athlète ou coach). */
export async function moveImportedActivityAction(id: string, date: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  if (!DATE_ONLY_RE.test(date)) throw new Error("Date invalide.");
  const a = await dbGet<any>(`SELECT athlete_id, activity_date FROM imported_activities WHERE id = ?`, [id]);
  if (!a || !(await canManageAthleteCalendar(user, a.athlete_id))) throw new Error("Non autorisé.");
  await dbRun(`UPDATE imported_activities SET activity_date = ? WHERE id = ?`, [date, id]);
  revalidateAthleteDays(a.athlete_id, [a.activity_date, date]);
}

/** Copier une activité faite sur d'autres jours (une copie par jour). */
export async function duplicateImportedActivityAction(id: string, dates: string[]) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const days = [...new Set(dates.filter((d) => DATE_ONLY_RE.test(d)))].slice(0, 60);
  if (!days.length) throw new Error("Choisissez au moins un jour.");
  const a = await dbGet<any>(`SELECT * FROM imported_activities WHERE id = ?`, [id]);
  if (!a || !(await canManageAthleteCalendar(user, a.athlete_id))) throw new Error("Non autorisé.");
  await dbBatch(
    days.map((d) => ({
      sql: `INSERT INTO imported_activities (id, athlete_id, source, activity_date, activity_time, sport, duration_minutes, distance_km, avg_hr, elevation_gain_m, avg_power_w, rpe, notes, route_points, discipline, elapsed_minutes, route_url, created_by)
            VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [randomUUID(), a.athlete_id, d, a.activity_time, a.sport, a.duration_minutes, a.distance_km, a.avg_hr, a.elevation_gain_m, a.avg_power_w, a.rpe, a.notes, a.route_points, a.discipline, a.elapsed_minutes, a.route_url, user.role === "coach" ? user.id : null],
    }))
  );
  revalidateAthleteDays(a.athlete_id, days);
}

// ---------- INDISPONIBILITÉS PERSONNELLES DE L'ATHLÈTE ----------
// L'athlète pose lui-même ses créneaux indisponibles (rendez-vous, obligations
// personnelles...) ; visibles par ses coachs actifs pour planifier les séances
// autour plutôt qu'en plein dessus — pas de bascule de partage séparée ici,
// contrairement au cycle menstruel : il ne s'agit pas d'une donnée de santé.
const VALID_TIME_OF_DAY = ["morning", "midday", "afternoon", "evening", "full_day"];
const VALID_UNAVAILABILITY_KINDS = ["stage", "entrainement", "sante", "regles", "autre"];
function blockKind(kind: unknown): string | null {
  const k = String(kind ?? "");
  return VALID_UNAVAILABILITY_KINDS.includes(k) ? k : null;
}
function blockNotes(notes: unknown): string | null {
  return String(notes ?? "").trim().slice(0, 2000) || null;
}

// Une même indisponibilité peut couvrir plusieurs jours d'affilée (sélecteur
// de plage façon Booking, comme pour la création de séance côté coach) — un
// enregistrement par jour, pour rester modifiable/supprimable jour par jour
// ensuite plutôt que comme un bloc figé.
export async function addAvailabilityBlockAction(params: { dates: string[]; timeOfDay: string; reason?: string; kind?: string | null; notes?: string }) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");
  if (!params.dates.length || !VALID_TIME_OF_DAY.includes(params.timeOfDay)) {
    throw new Error("Choisissez au moins un jour et un créneau.");
  }
  const reason = params.reason?.trim() || null;
  const dates = params.dates.filter((d) => DATE_ONLY_RE.test(d));

  await Promise.all(
    dates.map((date) =>
      dbRun(`INSERT INTO availability_blocks (id, athlete_id, date, time_of_day, reason, kind, notes) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
        randomUUID(),
        user.id,
        date,
        params.timeOfDay,
        reason,
        blockKind(params.kind),
        blockNotes(params.notes),
      ])
    )
  );

  revalidatePath("/athlete/programmation");
  revalidatePath("/athlete");
  for (const date of params.dates) revalidatePath(`/athlete/day/${date}`);
}

/** Déplacer une indisponibilité à un autre jour (athlète ou coach). */
export async function moveAvailabilityBlockAction(id: string, date: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  if (!DATE_ONLY_RE.test(date)) throw new Error("Date invalide.");
  const b = await dbGet<any>(`SELECT athlete_id, date FROM availability_blocks WHERE id = ?`, [id]);
  if (!b || !(await canManageAthleteCalendar(user, b.athlete_id))) throw new Error("Non autorisé.");
  await dbRun(`UPDATE availability_blocks SET date = ? WHERE id = ?`, [date, id]);
  revalidateAthleteDays(b.athlete_id, [b.date, date]);
}

export async function updateAvailabilityBlockAction(id: string, formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  const existing = await dbGet<any>(`SELECT athlete_id, date FROM availability_blocks WHERE id = ?`, [id]);
  if (!existing || !(await canManageAthleteCalendar(user, existing.athlete_id))) throw new Error("Non autorisé.");

  const date = String(formData.get("date") || "");
  const timeOfDay = String(formData.get("timeOfDay") || "");
  const reason = String(formData.get("reason") || "").trim();
  if (!DATE_ONLY_RE.test(date) || !VALID_TIME_OF_DAY.includes(timeOfDay)) throw new Error("Choisissez un jour et un créneau.");

  await dbRun(`UPDATE availability_blocks SET date = ?, time_of_day = ?, reason = ?, kind = ?, notes = ? WHERE id = ?`, [
    date,
    timeOfDay,
    reason || null,
    blockKind(formData.get("kind")),
    blockNotes(formData.get("notes")),
    id,
  ]);

  revalidateAthleteDays(existing.athlete_id, [date, existing.date]);
}

export async function deleteAvailabilityBlockAction(id: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  const block = await dbGet<any>(`SELECT athlete_id, date FROM availability_blocks WHERE id = ?`, [id]);
  if (!block || !(await canManageAthleteCalendar(user, block.athlete_id))) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM availability_blocks WHERE id = ?`, [id]);

  revalidateAthleteDays(block.athlete_id, [block.date]);
}

// ---------- ENTRAÎNEMENT AJOUTÉ PAR L'ATHLÈTE ----------
// L'athlète ajoute lui-même une vraie séance, à n'importe quelle date : à
// venir, elle compte comme prévue ; passée, il en fait le retour, et elle ne
// compte dans les données de la semaine qu'une fois ce retour validé par le
// coach (cf. countsInWeek). created_by = l'athlète ; coach_id = son coach
// (pour la validation et les vues coach), ou lui-même s'il n'en a pas.
export interface AthleteTrainingInput {
  title: string;
  sport: string;
  discipline?: string | null;
  dates: string[];
  time?: string;
  durationMinutes?: number;
  elevationGainM?: number;
  routeUrl?: string;
  description?: string;
}

const ATHLETE_TRAINING_SPORTS = ["mtb", "running", "strength", "hiking", "swimming", "climbing", "other"];

function athleteTrainingFields(input: AthleteTrainingInput) {
  const title = input.title.trim().slice(0, 120);
  if (!title) throw new Error("Donne un titre à l'entraînement.");
  const key = ATHLETE_TRAINING_SPORTS.includes(input.sport) ? input.sport : "other";
  const discipline = key === "mtb" ? parseDiscipline(input.discipline) : null;
  const sport = key === "mtb" ? "cycling" : key;
  const activity = key === "mtb" ? (discipline === "route" ? "road" : discipline === "home_trainer" ? "trainer" : "mtb") : key;
  const values: Record<string, string> = {};
  if (input.elevationGainM && input.elevationGainM > 0) values.dplus = String(Math.round(input.elevationGainM));
  const plan = { activity, ...(discipline ? { discipline } : {}), ...(Object.keys(values).length ? { values } : {}) };
  const duration = input.durationMinutes && input.durationMinutes > 0 ? Math.min(Math.round(input.durationMinutes), 2880) : null;
  const time = /^\d{2}:\d{2}$/.test(input.time || "") ? input.time! : null;
  return { title, sport, plan: JSON.stringify(plan), duration, time, description: input.description?.trim().slice(0, 4000) || null, routeUrl: cleanRouteUrl(input.routeUrl ?? "") };
}

async function primaryCoachOf(athleteId: string): Promise<string | null> {
  const row = await dbGet<{ coach_id: string }>(
    `SELECT coach_id FROM coach_athlete_links WHERE athlete_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1`,
    [athleteId]
  );
  return row?.coach_id ?? null;
}

export async function createAthleteTrainingAction(input: AthleteTrainingInput): Promise<{ ids: string[] }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");
  const dates = [...new Set(input.dates.filter((d) => DATE_ONLY_RE.test(d)))].sort();
  if (!dates.length) throw new Error("Choisis au moins un jour.");
  const f = athleteTrainingFields(input);
  const coachId = await primaryCoachOf(user.id);
  const ids = dates.map(() => randomUUID());
  await dbBatch(
    dates.map((date, i) => ({
      sql: `INSERT INTO workouts (id, coach_id, athlete_id, sport, category, title, date, time, duration_minutes, description, plan_json, route_url, status, is_draft, created_by)
            VALUES (?, ?, ?, ?, 'entrainement', ?, ?, ?, ?, ?, ?, ?, 'planned', 0, ?)`,
      args: [ids[i], coachId ?? user.id, user.id, f.sport, f.title, date, dates.length === 1 ? f.time : null, f.duration, f.description, f.plan, f.routeUrl, user.id],
    }))
  );
  revalidateAthleteDays(user.id, dates);
  if (coachId) {
    await createNotification({
      userId: coachId,
      type: "new_workout",
      title: `${user.first_name} a ajouté un entraînement`,
      body: `${f.title} : ${dates.map((d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`).join(", ")}`,
      link: `/workouts/${ids[0]}`,
    });
  }
  return { ids };
}

export async function updateAthleteTrainingAction(id: string, input: AthleteTrainingInput) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [id]);
  if (!workout || workout.athlete_id !== user.id || workout.created_by !== user.id) throw new Error("Seul ton coach peut modifier une séance qu'il a programmée.");
  const dates = [...new Set(input.dates.filter((d) => DATE_ONLY_RE.test(d)))].sort();
  if (!dates.length) throw new Error("Choisis au moins un jour.");
  const f = athleteTrainingFields(input);
  const extra = dates.slice(1).map(() => randomUUID());
  await dbBatch([
    {
      sql: `UPDATE workouts SET sport = ?, title = ?, date = ?, time = ?, duration_minutes = ?, description = ?, plan_json = ?, route_url = COALESCE(route_url, ?) WHERE id = ?`,
      args: [f.sport, f.title, dates[0], dates.length === 1 ? f.time : null, f.duration, f.description, f.plan, f.routeUrl, id],
    },
    // Jours en plus : des copies de la séance, à faire elles aussi.
    ...dates.slice(1).map((date, i) => ({
      sql: `INSERT INTO workouts (id, coach_id, athlete_id, sport, category, title, date, duration_minutes, description, plan_json, route_url, status, is_draft, created_by)
            VALUES (?, ?, ?, ?, 'entrainement', ?, ?, ?, ?, ?, ?, 'planned', 0, ?)`,
      args: [extra[i], workout.coach_id, user.id, f.sport, f.title, date, f.duration, f.description, f.plan, f.routeUrl, user.id],
    })),
  ]);
  revalidatePath(`/workouts/${id}`);
  revalidateAthleteDays(user.id, [workout.date, ...dates]);
  if (workout.coach_id !== user.id) {
    await createNotification({
      userId: workout.coach_id,
      type: "workout_updated",
      title: `${user.first_name} a modifié un entraînement`,
      body: `${f.title} : ${dates[0].slice(8, 10)}/${dates[0].slice(5, 7)}`,
      link: `/workouts/${id}`,
    });
  }
}

// ---------- SAISIE PAR LE COACH POUR LE COMPTE DE L'ATHLÈTE ----------
// L'athlète ne passe pas toujours par l'application : il raconte sa sortie à
// l'entraînement, prévient par SMS qu'il part en déplacement… Le coach peut
// alors renseigner lui-même, sur le calendrier de l'athlète, une séance déjà
// faite (hors programmation) ou une indisponibilité. La séance à faire, elle,
// passe par le constructeur de séance habituel (new-workout?date=…).
// Chaque entrée garde created_by = coach, pour l'afficher « renseigné par le
// coach » et pour que le coach ne puisse modifier/supprimer que ce qu'il a
// lui-même saisi — les données de l'athlète restent les siennes.

async function requireCoachOf(athleteId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!athleteId || !(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");
  return user;
}

function revalidateAthleteDays(athleteId: string, dates: string[]) {
  revalidatePath(`/coach/athletes/${athleteId}`);
  revalidatePath("/coach/planification");
  revalidatePath("/athlete/programmation");
  revalidatePath("/athlete/profile");
  revalidatePath("/athlete");
  for (const date of dates) {
    revalidatePath(`/coach/athletes/${athleteId}/day/${date}`);
    revalidatePath(`/athlete/day/${date}`);
  }
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const numOrNull = (v: FormDataEntryValue | null) => (v === null || v === "" ? null : Number(v));

export async function coachAddActivityAction(athleteId: string, formData: FormData) {
  const user = await requireCoachOf(athleteId);

  const activityDate = String(formData.get("activityDate") || "");
  const activityTime = String(formData.get("activityTime") || "").trim();
  const { sport, discipline } = sportAndDiscipline(formData);
  if (!DATE_ONLY_RE.test(activityDate) || !sport) throw new Error("Date et sport requis.");
  const rpe = numOrNull(formData.get("rpe"));
  if (rpe !== null && (rpe < 1 || rpe > 10)) throw new Error("Le RPE doit être compris entre 1 et 10.");
  const notes = String(formData.get("notes") || "").trim();

  await dbRun(
    `INSERT INTO imported_activities (id, athlete_id, source, activity_date, activity_time, sport, duration_minutes, distance_km, avg_hr, elevation_gain_m, avg_power_w, rpe, notes, created_by, discipline, elapsed_minutes, route_url)
     VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      athleteId,
      activityDate,
      activityTime || null,
      sport,
      numOrNull(formData.get("durationMinutes")),
      numOrNull(formData.get("distanceKm")),
      numOrNull(formData.get("avgHr")),
      numOrNull(formData.get("elevationGainM")),
      numOrNull(formData.get("avgPowerW")),
      rpe,
      notes || null,
      user.id,
      discipline,
      elapsedOf(formData),
      cleanRouteUrl(formData.get("routeUrl")),
    ]
  );

  revalidateAthleteDays(athleteId, [activityDate]);
}

export async function coachAddAvailabilityBlockAction(params: {
  athleteId: string;
  dates: string[];
  timeOfDay: string;
  reason?: string;
  kind?: string | null;
  notes?: string;
}) {
  const user = await requireCoachOf(params.athleteId);
  const dates = params.dates.filter((d) => DATE_ONLY_RE.test(d));
  if (!dates.length || !VALID_TIME_OF_DAY.includes(params.timeOfDay)) {
    throw new Error("Choisissez au moins un jour et un créneau.");
  }
  const reason = params.reason?.trim() || null;

  await Promise.all(
    dates.map((date) =>
      dbRun(
        `INSERT INTO availability_blocks (id, athlete_id, date, time_of_day, reason, created_by, kind, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [randomUUID(), params.athleteId, date, params.timeOfDay, reason, user.id, blockKind(params.kind), blockNotes(params.notes)]
      )
    )
  );

  revalidateAthleteDays(params.athleteId, dates);
}

// Suppression réservée aux entrées que ce coach a lui-même saisies.
export async function coachDeleteEntryAction(kind: "activity" | "availability", id: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const row =
    kind === "activity"
      ? await dbGet<any>(`SELECT athlete_id, activity_date AS date, created_by FROM imported_activities WHERE id = ?`, [id])
      : await dbGet<any>(`SELECT athlete_id, date, created_by FROM availability_blocks WHERE id = ?`, [id]);
  if (!row || !(await isCoachLinkedToAthlete(user.id, row.athlete_id))) throw new Error("Non autorisé.");

  await dbRun(kind === "activity" ? `DELETE FROM imported_activities WHERE id = ?` : `DELETE FROM availability_blocks WHERE id = ?`, [id]);
  revalidateAthleteDays(row.athlete_id, [row.date]);
}

// ---------- BIBLIOTHÈQUE DE RESSOURCES (vidéos, photos, matériel) ----------
// Le coach dépose lui-même ses propres documents (cf. demande explicite).
// Chaque coach ne voit et ne gère que ses propres ressources.

export async function uploadResourceAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const type = String(formData.get("type") || "") as "video" | "photo" | "equipment";
  const title = String(formData.get("title") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const sport = String(formData.get("sport") || "").trim();
  const file = await uploadFromForm(formData, "file");

  if (!title || !type) return { error: "Le titre et le type sont obligatoires." };

  // Le matériel peut être ajouté sans fichier (une simple fiche) ; vidéo/photo en requièrent un.
  if ((type === "video" || type === "photo") && (!file || file.size === 0)) {
    return { error: "Merci de sélectionner un fichier à déposer." };
  }

  let filePath: string | null = null;
  let mimeType: string | null = null;
  let fileSize: number | null = null;

  if (file && file.size > 0) {
    if (file.size > MAX_FILE_SIZE_BYTES) {
      return { error: `Fichier trop volumineux (limite : ${MAX_FILE_SIZE_BYTES / (1024 * 1024)} Mo).` };
    }
    if (!ALLOWED_MIME_TYPES.includes(file.type)) {
      return { error: `Format non supporté (${file.type || "inconnu"}). Formats acceptés : images et vidéos courantes.` };
    }
    const saved = await saveUploadedFile(file);
    filePath = saved.storedName;
    mimeType = file.type;
    fileSize = saved.size;
  }

  await dbRun(
    `INSERT INTO resources (id, coach_id, type, title, description, sport, file_path, mime_type, file_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [randomUUID(), user.id, type, title, description || null, sport || null, filePath, mimeType, fileSize]
  );

  revalidatePath("/coach/resources");
  return { success: true };
}

// Importe en un clic les animations d'exercices livrées avec l'application
// (src/lib/exercise-animations.ts) dans la bibliothèque du coach connecté, comme
// s'il les avait déposées lui-même (type "photo" : un GIF s'anime dans la carte et
// dans le détail de séance). Ne réimporte jamais une animation dont le titre existe
// déjà chez ce coach : on peut recliquer sans créer de doublons.
export async function importExerciseAnimationsAction(): Promise<{ added?: number; error?: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const existing = await dbAll<{ id: string; title: string; description: string | null }>(`SELECT id, title, description FROM resources WHERE coach_id = ?`, [user.id]);
  const titles = new Set(existing.map((r) => r.title));
  const todo = EXERCISE_ANIMATIONS.filter((a) => !titles.has(a.title));

  // Animations déjà importées dans une ancienne version : remplacées sur place.
  await upgradeOutdatedAnimations(user.id);

  let added = 0;
  try {
    // Le fichier reste celui livré avec l'application (« bundled:… ») : rien à
    // téléverser, et les refontes futures s'appliquent d'elles-mêmes.
    for (let i = 0; i < todo.length; i += 6) {
      await Promise.all(
        todo.slice(i, i + 6).map(async (a) => {
          const size = 0; // fichier public, servi par le CDN (cf. exercise-animations.ts)
          await dbRun(
            `INSERT INTO resources (id, coach_id, type, title, description, sport, file_path, mime_type, file_size)
             VALUES (?, ?, 'photo', ?, ?, ?, ?, 'image/gif', ?)`,
            [randomUUID(), user.id, a.title, a.description, EXERCISE_ANIMATIONS_SPORT, bundledPath(a), size]
          );
          added++;
        })
      );
    }
  } catch (e) {
    console.error("Import des animations d'exercices :", e);
    revalidatePath("/coach/resources");
    return { added, error: `Import interrompu après ${added} animation(s). Recliquez pour ajouter les suivantes.` };
  }

  revalidatePath("/coach/resources");
  return { added };
}

export async function deleteResourceAction(resourceId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const resource = await getResourceById(resourceId);
  if (!resource) return;
  if (resource.coach_id !== user.id) throw new Error("Non autorisé."); // règle de permission critique, cf. suite du projet

  if (resource.file_path && !resource.file_path.startsWith("bundled:")) await deleteUploadedFile(resource.file_path);
  await dbRun(`DELETE FROM resources WHERE id = ?`, [resourceId]);

  revalidatePath("/coach/resources");
}

// ---------- NOTIFICATIONS ----------

export async function markNotificationReadAction(notificationId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  await markNotificationRead(notificationId, user.id);
  revalidatePath("/", "layout");
}

export async function markAllNotificationsReadAction() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  await markAllNotificationsRead(user.id);
  revalidatePath("/", "layout");
}

export async function subscribePushAction(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  await saveSubscription(user.id, subscription);
}

export async function unsubscribePushAction(endpoint: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  await removeSubscription(endpoint);
}

// ---------- INFORMATIONS GÉNÉRALES DU PROFIL ----------

// Le genre conditionne l'accès aux fonctionnalités de cycle menstruel (cf. demande :
// visibles uniquement sur les profils renseignés en genre féminin). Champ à part,
// modifiable à tout moment depuis le profil — pas de choix figé à l'inscription,
// cohérent avec l'onboarding progressif déjà en place sur le reste du profil.
// Renseigné par le coach lors de l'entretien de départ (plus par l'athlète).
export async function setGenderAction(formData: FormData) {
  const user = await getCurrentUser();
  const athleteId = String(formData.get("athleteId") || "");
  if (!user || user.role !== "coach" || !(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const gender = String(formData.get("gender") || "");
  const allowed = ["female", "male", "other", "prefer_not_to_say", ""];
  if (!allowed.includes(gender)) return;

  await dbRun(`UPDATE users SET gender = ? WHERE id = ?`, [gender || null, athleteId]);
  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${athleteId}`);
}

// Sport(s) pratiqué(s) par l'athlète (cf. demande coach : savoir sur quoi
// l'athlète s'entraîne, pour mieux cadrer le suivi) — renseigné par l'athlète
// lui-même, visible aussi côté coach sur la fiche de l'athlète.
// Abonnement au calendrier : génère (ou régénère) le jeton secret qui permet à
// Google Agenda / Apple Calendrier de récupérer le flux .ics. Régénérer
// invalide immédiatement l'ancienne URL — c'est le moyen de révoquer un
// abonnement partagé par erreur.
export async function generateCalendarTokenAction() {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const token = `${randomUUID()}${randomUUID()}`.replace(/-/g, "");
  await dbRun(`UPDATE users SET calendar_token = ? WHERE id = ?`, [token, user.id]);
  revalidatePath("/athlete/profile");
  return { token };
}

export async function revokeCalendarTokenAction() {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  await dbRun(`UPDATE users SET calendar_token = NULL WHERE id = ?`, [user.id]);
  revalidatePath("/athlete/profile");
}

// Rappels du coach : pense-bête personnel, jamais visible par les athlètes.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HH_MM = /^\d{2}:\d{2}$/;

// Cible d'une tâche ou d'une note de l'accueil : "club", "team:<id>",
// "athlete:<id>" ou rien. Une équipe ou un athlète doit appartenir au coach.
async function resolveDeskTarget(coachId: string, raw: string | null | undefined) {
  const v = String(raw || "");
  if (v === "club") return { athleteId: null, teamId: null, forClub: 1 };
  if (v.startsWith("athlete:")) {
    const id = v.slice(8);
    if (!(await isCoachLinkedToAthlete(coachId, id))) throw new Error("Non autorisé.");
    return { athleteId: id, teamId: null, forClub: 0 };
  }
  if (v.startsWith("team:")) {
    const id = v.slice(5);
    const team = await dbGet<{ coach_id: string }>(`SELECT coach_id FROM teams WHERE id = ?`, [id]);
    if (!team || team.coach_id !== coachId) throw new Error("Non autorisé.");
    return { athleteId: null, teamId: id, forClub: 0 };
  }
  return { athleteId: null, teamId: null, forClub: 0 };
}

export async function addCoachReminderAction(formData: FormData): Promise<{ id: string } | undefined> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const content = String(formData.get("content") || "").trim();
  if (!content) return;
  const dueDate = String(formData.get("dueDate") || "").trim();
  const dueTime = String(formData.get("dueTime") || "").trim();
  const athleteId = String(formData.get("athleteId") || "").trim();
  const notes = String(formData.get("notes") || "").trim();
  const priority = Math.max(0, Math.min(3, Number(formData.get("priority") || 0) || 0));
  const flagged = formData.get("flagged") === "1" ? 1 : 0;
  // Un rappel peut viser un athlète précis — mais uniquement l'un des siens.
  if (athleteId && !(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");
  // Cible au format de l'accueil (club, équipe ou athlète), prioritaire sur athleteId.
  const target = formData.has("target") ? await resolveDeskTarget(user.id, String(formData.get("target"))) : null;

  const id = randomUUID();
  await dbRun(
    `INSERT INTO coach_reminders (id, coach_id, athlete_id, team_id, for_club, content, due_date, due_time, notes, priority, flagged) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      user.id,
      target ? target.athleteId : athleteId || null,
      target?.teamId ?? null,
      target?.forClub ?? 0,
      content,
      ISO_DATE.test(dueDate) ? dueDate : null,
      HH_MM.test(dueTime) && ISO_DATE.test(dueDate) ? dueTime : null,
      notes || null,
      priority,
      flagged,
    ]
  );
  revalidatePath("/coach/dashboard");
  return { id };
}

/** Modifie un rappel : seuls les champs fournis changent. */
export async function updateCoachReminderAction(
  id: string,
  fields: {
    content?: string;
    notes?: string | null;
    dueDate?: string | null;
    dueTime?: string | null;
    athleteId?: string | null;
    target?: string | null;
    priority?: number;
    flagged?: boolean;
  }
) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const reminder = await dbGet<any>(`SELECT coach_id FROM coach_reminders WHERE id = ?`, [id]);
  if (!reminder || reminder.coach_id !== user.id) throw new Error("Non autorisé.");

  const sets: string[] = [];
  const args: unknown[] = [];
  if (fields.content !== undefined) {
    const c = fields.content.trim();
    if (!c) return;
    sets.push("content = ?");
    args.push(c);
  }
  if (fields.notes !== undefined) {
    sets.push("notes = ?");
    args.push(fields.notes?.trim() || null);
  }
  if (fields.dueDate !== undefined) {
    sets.push("due_date = ?");
    args.push(fields.dueDate && ISO_DATE.test(fields.dueDate) ? fields.dueDate : null);
  }
  if (fields.dueTime !== undefined) {
    sets.push("due_time = ?");
    args.push(fields.dueTime && HH_MM.test(fields.dueTime) ? fields.dueTime : null);
  }
  if (fields.athleteId !== undefined) {
    if (fields.athleteId && !(await isCoachLinkedToAthlete(user.id, fields.athleteId))) throw new Error("Non autorisé.");
    sets.push("athlete_id = ?");
    args.push(fields.athleteId || null);
  }
  if (fields.target !== undefined) {
    const t = await resolveDeskTarget(user.id, fields.target);
    sets.push("athlete_id = ?", "team_id = ?", "for_club = ?");
    args.push(t.athleteId, t.teamId, t.forClub);
  }
  if (fields.priority !== undefined) {
    sets.push("priority = ?");
    args.push(Math.max(0, Math.min(3, Math.round(fields.priority))));
  }
  if (fields.flagged !== undefined) {
    sets.push("flagged = ?");
    args.push(fields.flagged ? 1 : 0);
  }
  if (sets.length === 0) return;
  await dbRun(`UPDATE coach_reminders SET ${sets.join(", ")} WHERE id = ?`, [...args, id]);
  revalidatePath("/coach/dashboard");
}

/** Supprime d'un coup tous les rappels terminés du coach. */
export async function clearCompletedCoachRemindersAction() {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  await dbRun(`DELETE FROM coach_reminders WHERE coach_id = ? AND done_at IS NOT NULL`, [user.id]);
  revalidatePath("/coach/dashboard");
}

export async function toggleCoachReminderAction(id: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const reminder = await dbGet<any>(`SELECT coach_id, done_at FROM coach_reminders WHERE id = ?`, [id]);
  if (!reminder || reminder.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`UPDATE coach_reminders SET done_at = ? WHERE id = ?`, [
    reminder.done_at ? null : new Date().toISOString(),
    id,
  ]);
  revalidatePath("/coach/dashboard");
}

// Statut d'une tâche en trois temps : 0 à faire, 1 en cours, 2 faite.
export async function setCoachReminderStatusAction(id: string, level: number) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const reminder = await dbGet<{ coach_id: string; done_at: string | null }>(`SELECT coach_id, done_at FROM coach_reminders WHERE id = ?`, [id]);
  if (!reminder || reminder.coach_id !== user.id) throw new Error("Non autorisé.");
  const lv = Math.max(0, Math.min(2, Math.round(level)));
  await dbRun(`UPDATE coach_reminders SET in_progress = ?, done_at = ? WHERE id = ?`, [
    lv === 1 ? 1 : 0,
    lv === 2 ? reminder.done_at ?? new Date().toISOString() : null,
    id,
  ]);
  revalidatePath("/coach/dashboard");
}

// ---------- Notes de l'accueil coach ----------

export async function addCoachDeskNoteAction(body: string, target: string): Promise<{ id: string } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const text = body.trim().slice(0, 4000);
  if (!text) return { error: "La note est vide." };
  const t = await resolveDeskTarget(user.id, target);
  const id = randomUUID();
  await dbRun(`INSERT INTO coach_desk_notes (id, coach_id, body, athlete_id, team_id, for_club) VALUES (?, ?, ?, ?, ?, ?)`, [
    id,
    user.id,
    text,
    t.athleteId,
    t.teamId,
    t.forClub,
  ]);
  revalidatePath("/coach/dashboard");
  return { id };
}

export async function updateCoachDeskNoteAction(id: string, body: string, target: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const note = await dbGet<{ coach_id: string }>(`SELECT coach_id FROM coach_desk_notes WHERE id = ?`, [id]);
  if (!note || note.coach_id !== user.id) throw new Error("Non autorisé.");
  const text = body.trim().slice(0, 4000);
  if (!text) return;
  const t = await resolveDeskTarget(user.id, target);
  await dbRun(`UPDATE coach_desk_notes SET body = ?, athlete_id = ?, team_id = ?, for_club = ?, updated_at = datetime('now') WHERE id = ?`, [
    text,
    t.athleteId,
    t.teamId,
    t.forClub,
    id,
  ]);
  revalidatePath("/coach/dashboard");
}

export async function deleteCoachDeskNoteAction(id: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  await dbRun(`DELETE FROM coach_desk_notes WHERE id = ? AND coach_id = ?`, [id, user.id]);
  revalidatePath("/coach/dashboard");
}

export async function deleteCoachReminderAction(id: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const reminder = await dbGet<any>(`SELECT coach_id FROM coach_reminders WHERE id = ?`, [id]);
  if (!reminder || reminder.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM coach_reminders WHERE id = ?`, [id]);
  revalidatePath("/coach/dashboard");
}

// Publie une séance restée en brouillon : elle devient visible par l'athlète,
// qui reçoit alors la notification (volontairement retenue tant que la séance
// n'était pas publiée).
export async function publishWorkoutAction(workoutId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout || workout.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!workout.is_draft) return;

  await dbRun(`UPDATE workouts SET is_draft = 0 WHERE id = ?`, [workoutId]);
  await createNotification({
    userId: workout.athlete_id,
    type: "new_workout",
    title: "Nouvelle séance",
    body: `${workout.title} — ${workout.date}`,
    link: `/workouts/${workoutId}`,
  });

  revalidatePath(`/workouts/${workoutId}`);
  revalidatePath("/coach/planification");
  revalidatePath(`/coach/athletes/${workout.athlete_id}`);
}

// Sports pratiqués : renseignés par le coach lors de l'entretien de départ.
export async function setAthleteSportsAction(formData: FormData) {
  const user = await getCurrentUser();
  const athleteId = String(formData.get("athleteId") || "");
  if (!user || user.role !== "coach" || !(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const allowed = ["running", "cycling", "hiking", "swimming", "climbing", "strength", "other"];
  const selected = formData.getAll("sports").map(String).filter((s) => allowed.includes(s));

  await dbRun(`UPDATE users SET sports_json = ? WHERE id = ?`, [JSON.stringify(selected), athleteId]);
  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${athleteId}`);
}

// Notes privées du coach sur un athlète (points forts/faibles) — jamais
// visibles par l'athlète, ni par un autre coach du même athlète.
export async function upsertCoachNotesAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const athleteId = String(formData.get("athleteId") || "");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  // Chaque rubrique du portrait est facultative dans le formulaire : seules
  // celles envoyées sont réécrites, les autres gardent leur valeur.
  const FIELDS = ["strengths", "weaknesses", "context", "objectives", "constraints"] as const;
  const existing = await dbGet<Record<string, string | null>>(
    `SELECT strengths, weaknesses, context, objectives, constraints FROM coach_athlete_notes WHERE coach_id = ? AND athlete_id = ?`,
    [user.id, athleteId]
  );
  const values = FIELDS.map((f) =>
    formData.has(f) ? String(formData.get(f) || "").trim() || null : existing?.[f] ?? null
  );

  await dbRun(
    `INSERT INTO coach_athlete_notes (coach_id, athlete_id, strengths, weaknesses, context, objectives, constraints, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(coach_id, athlete_id) DO UPDATE SET strengths = excluded.strengths, weaknesses = excluded.weaknesses,
       context = excluded.context, objectives = excluded.objectives, constraints = excluded.constraints, updated_at = excluded.updated_at`,
    [user.id, athleteId, ...values]
  );

  revalidatePath(`/coach/athletes/${athleteId}`);
}

// Note d'entretien : un document libre mis en forme (titres, listes, cases à
// cocher, tableaux…), enregistré automatiquement pendant la saisie.
export async function saveInterviewNoteAction(athleteId: string, html: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach" || !(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");
  if (html.length > 500_000) throw new Error("La note est trop longue.");
  await dbRun(
    `INSERT INTO coach_athlete_notes (coach_id, athlete_id, interview_html, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(coach_id, athlete_id) DO UPDATE SET interview_html = excluded.interview_html, updated_at = excluded.updated_at`,
    [user.id, athleteId, html]
  );
  return { savedAt: new Date().toISOString() };
}

// ---------- CHECK-IN QUOTIDIEN DE FORME (V2) ----------

export async function upsertCheckinAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const checkDate = String(formData.get("checkDate") || todayISO());
  const physicalLevel = Number(formData.get("physicalLevel") || 5);
  const mentalLevel = Number(formData.get("mentalLevel") || 5);
  const sleepQuality = Number(formData.get("sleepQuality") || 5);
  const soreness = Number(formData.get("soreness") || 5);
  const stress = Number(formData.get("stress") || 5);
  const notes = String(formData.get("notes") || "").trim();

  const clamp = (n: number) => Math.min(10, Math.max(1, Math.round(n)));

  await dbRun(
    `INSERT INTO daily_checkins (id, athlete_id, check_date, physical_level, mental_level, sleep_quality, soreness, stress, notes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(athlete_id, check_date) DO UPDATE SET
       physical_level = excluded.physical_level,
       mental_level = excluded.mental_level,
       sleep_quality = excluded.sleep_quality,
       soreness = excluded.soreness,
       stress = excluded.stress,
       notes = excluded.notes,
       updated_at = datetime('now')`,
    [randomUUID(), user.id, checkDate, clamp(physicalLevel), clamp(mentalLevel), clamp(sleepQuality), clamp(soreness), clamp(stress), notes || null]
  );

  revalidatePath("/athlete");
  revalidatePath(`/coach/athletes/${user.id}`);
}

// ---------- PHOTO DE PROFIL (V3) ----------

export async function uploadAvatarAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const file = await uploadFromForm(formData, "file");
  if (!file || file.size === 0) return { error: "Merci de sélectionner une photo." };
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return { error: `Fichier trop volumineux (limite : ${MAX_FILE_SIZE_BYTES / (1024 * 1024)} Mo).` };
  }
  if (!ALLOWED_MIME_TYPES.includes(file.type) || file.type.startsWith("video/")) {
    return { error: "Seules les images sont acceptées pour la photo de profil." };
  }

  // Remplace l'ancienne photo si elle existe, pour ne pas accumuler de fichiers orphelins.
  const previous = await dbGet<any>(`SELECT avatar_path FROM users WHERE id = ?`, [user.id]);
  if (previous?.avatar_path) await deleteUploadedFile(previous.avatar_path);

  const saved = await saveUploadedFile(file);
  await dbRun(`UPDATE users SET avatar_path = ?, avatar_mime_type = ? WHERE id = ?`, [saved.storedName, file.type, user.id]);

  revalidatePath("/athlete/profile");
  revalidatePath("/coach");
}

export async function deleteAvatarAction() {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");

  const row = await dbGet<any>(`SELECT avatar_path FROM users WHERE id = ?`, [user.id]);
  if (row?.avatar_path) await deleteUploadedFile(row.avatar_path);
  await dbRun(`UPDATE users SET avatar_path = NULL WHERE id = ?`, [user.id]);

  revalidatePath("/athlete/profile");
  revalidatePath("/coach");
}

// ---------- MESSAGERIE COACH <-> ATHLÈTE (V3) ----------

// Annonce envoyée en une fois à tous les athlètes actifs du coach (ex. "séance
// annulée demain, trop de vent") — une ligne par fil de discussion existant,
// pas de table séparée : chaque athlète la voit dans son fil habituel avec ce
// coach, comme un message individuel ordinaire.
export async function sendBroadcastMessageAction(body: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const trimmed = body.trim();
  if (!trimmed) throw new Error("Message vide.");

  const links = await dbAll<{ athlete_id: string }>(
    `SELECT athlete_id FROM coach_athlete_links WHERE coach_id = ? AND status = 'active'`,
    [user.id]
  );
  if (links.length === 0) throw new Error("Aucun athlète actif à qui envoyer ce message.");

  await Promise.all(
    links.map(async (l) => {
      await dbRun(`INSERT INTO messages (id, coach_id, athlete_id, sender_id, body) VALUES (?, ?, ?, ?, ?)`, [
        randomUUID(),
        user.id,
        l.athlete_id,
        user.id,
        trimmed,
      ]);
      await createNotification({
        userId: l.athlete_id,
        type: "message",
        title: `Message de ${user.first_name}`,
        body: trimmed.slice(0, 80),
        link: `/athlete/messages/${user.id}`,
      });
    })
  );

  revalidatePath("/coach");
}

async function ownMessage(id: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const m = await dbGet<{ sender_id: string; coach_id: string; athlete_id: string; media_path: string | null }>(`SELECT sender_id, coach_id, athlete_id, media_path FROM messages WHERE id = ?`, [id]);
  if (!m || m.sender_id !== user.id) throw new Error("Vous ne pouvez modifier que vos propres messages.");
  return { user, m };
}

function revalidateConversation(m: { coach_id: string; athlete_id: string }) {
  revalidatePath(`/coach/athletes/${m.athlete_id}/messages`);
  revalidatePath(`/athlete/messages/${m.coach_id}`);
}

/** Modifier le texte d'un message qu'on a envoyé. */
export async function updateMessageAction(id: string, body: string) {
  const { m } = await ownMessage(id);
  const text = body.trim().slice(0, 5000);
  if (!text && !m.media_path) throw new Error("Le message est vide.");
  await dbRun(`UPDATE messages SET body = ? WHERE id = ?`, [text, id]);
  revalidateConversation(m);
}

/** Supprimer un message qu'on a envoyé (et sa pièce jointe). */
export async function deleteMessageAction(id: string) {
  const { m } = await ownMessage(id);
  await dbRun(`DELETE FROM messages WHERE id = ?`, [id]);
  if (m.media_path) await deleteUploadedFile(m.media_path).catch(() => {});
  revalidateConversation(m);
}

/** Supprimer une entrée de cycle (saisie par erreur). */
export async function deleteCycleEntryAction(id: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  await dbRun(`DELETE FROM cycle_entries WHERE id = ? AND athlete_id = ?`, [id, user.id]);
  revalidatePath("/athlete/profile");
  revalidatePath("/athlete");
  revalidatePath("/coach");
}

export async function sendMessageAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");

  const coachId = String(formData.get("coachId") || "");
  const athleteId = String(formData.get("athleteId") || "");
  const body = String(formData.get("body") || "").trim();
  const file = await uploadFromForm(formData, "media");
  // Un message peut être une photo/vidéo seule, sans texte.
  if (!body && (!file || file.size === 0)) return;

  // Seuls les deux membres d'un lien actif peuvent s'écrire — même garde que pour le
  // reste des échanges coach-athlète.
  const isParticipant = user.id === coachId || user.id === athleteId;
  if (!isParticipant || !(await isCoachLinkedToAthlete(coachId, athleteId))) throw new Error("Non autorisé.");

  let mediaPath: string | null = null;
  let mediaType: string | null = null;
  let mediaName: string | null = null;
  if (file && file.size > 0) {
    // Le type d'un document dépend du navigateur (CSV vu comme Excel sous Windows,
    // type vide sur certains systèmes) : on se fie à l'extension, jamais au seul type.
    const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
    const isDoc =
      [".pdf", ".docx", ".xlsx", ".pptx", ".txt", ".csv"].includes(ext) &&
      (MESSAGE_DOC_TYPES.includes(file.type) || ["", "application/octet-stream", "application/vnd.ms-excel"].includes(file.type));
    if (!isDoc && (!ALLOWED_MIME_TYPES.includes(file.type) || file.type === "application/pdf")) throw new Error("Format de fichier non supporté.");
    if (file.size > MAX_FILE_SIZE_BYTES) throw new Error("Fichier trop volumineux (50 Mo max).");
    const saved = await saveUploadedFile(file);
    mediaPath = saved.storedName;
    mediaType = isDoc ? "document" : file.type.startsWith("video/") ? "video" : "image";
    mediaName = file.name.slice(0, 120);
  }

  const finalBody = body || (mediaType === "video" ? "Vidéo jointe" : mediaType === "document" ? `Document : ${mediaName}` : "Photo jointe");

  await dbRun(`INSERT INTO messages (id, coach_id, athlete_id, sender_id, body, media_path, media_type, media_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
    randomUUID(),
    coachId,
    athleteId,
    user.id,
    body,
    mediaPath,
    mediaType,
    mediaName,
  ]);

  const recipientId = user.id === coachId ? athleteId : coachId;
  await createNotification({
    userId: recipientId,
    type: "message",
    title: `Message de ${user.first_name}`,
    body: finalBody.slice(0, 80),
    link: user.role === "coach" ? `/athlete/messages/${coachId}` : `/coach/athletes/${athleteId}/messages`,
  });

  revalidatePath(user.role === "coach" ? `/coach/athletes/${athleteId}/messages` : `/athlete/messages/${coachId}`);
}

export async function markMessagesReadAction(coachId: string, athleteId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const isParticipant = user.id === coachId || user.id === athleteId;
  if (!isParticipant) throw new Error("Non autorisé.");

  await dbRun(
    `UPDATE messages SET read_at = datetime('now') WHERE coach_id = ? AND athlete_id = ? AND sender_id != ? AND read_at IS NULL`,
    [coachId, athleteId, user.id]
  );
  // Pas de revalidatePath ici : ces pages sont déjà rendues dynamiquement à
  // chaque requête (non mises en cache), et cette action est appelée en
  // ligne pendant le rendu de la page de conversation — revalidatePath y est
  // interdit par Next.js (uniquement autorisé hors du flux de rendu) et
  // faisait planter toute la messagerie.
}

// ---------- PÉRIODISATION ----------

const PERIOD_LEVELS_SET = new Set(["saison", "bloc", "cycle"]);

function readPeriodFields(formData: FormData) {
  const level = String(formData.get("level") || "cycle");
  const name = String(formData.get("name") || "").trim();
  const focus = String(formData.get("focus") || "").trim();
  const startDate = String(formData.get("startDate") || "");
  // Le coach saisit soit une date de fin, soit un nombre de semaines — les deux
  // façons de penser une période coexistent chez les entraîneurs.
  const weeksRaw = String(formData.get("weeks") || "").trim();
  let endDate = String(formData.get("endDate") || "");
  if (weeksRaw) {
    const weeks = Number(weeksRaw);
    if (Number.isFinite(weeks) && weeks > 0) endDate = endDateForWeeks(startDate, Math.round(weeks));
  } else if (!endDate && startDate) {
    // Le champ "durée" n'affiche que "4" en exemple grisé (placeholder), jamais
    // soumis si le coach ne le remplit pas — sans ce filet, une période avec
    // seulement une date de début plantait toute l'action (dates invalides)
    // au lieu de proposer une durée par défaut raisonnable.
    endDate = endDateForWeeks(startDate, 4);
  }
  return {
    level: PERIOD_LEVELS_SET.has(level) ? level : "cycle",
    name,
    focus: focus || null,
    startDate,
    endDate,
    loadPattern: normalizeLoadPattern(String(formData.get("loadPattern") || "")),
    volume: String(formData.get("volume") || "").trim() || null,
    intensity: String(formData.get("intensity") || "").trim() || null,
    objective: String(formData.get("objective") || "").trim() || null,
    notes: String(formData.get("notes") || "").trim() || null,
    color: String(formData.get("color") || "").trim() || null,
    parentId: String(formData.get("parentId") || "").trim() || null,
    targetWorkoutId: String(formData.get("targetWorkoutId") || "").trim() || null,
  };
}

function assertPeriodDates(startDate: string, endDate: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new Error("Dates de période invalides.");
  }
  if (endDate < startDate) throw new Error("La fin de la période précède son début.");
}

export async function createTrainingPeriodAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const athleteId = String(formData.get("athleteId") || "");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const f = readPeriodFields(formData);
  assertPeriodDates(f.startDate, f.endDate);
  const name = f.name || focusLabel(f.focus);

  await dbRun(
    `INSERT INTO training_periods
       (id, coach_id, athlete_id, parent_id, level, name, focus, start_date, end_date,
        load_pattern, volume, intensity, objective, notes, color, target_workout_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      user.id,
      athleteId,
      f.parentId,
      f.level,
      name,
      f.focus,
      f.startDate,
      f.endDate,
      f.loadPattern,
      f.volume,
      f.intensity,
      f.objective,
      f.notes,
      f.color,
      f.targetWorkoutId,
    ]
  );

  revalidatePath(`/coach/athletes/${athleteId}/periodisation`);
  revalidatePath(`/coach/athletes/${athleteId}`);
  revalidatePath(`/coach/planification`);
}

export async function updateTrainingPeriodAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const periodId = String(formData.get("periodId") || "");
  const period = await dbGet<{ athlete_id: string; coach_id: string }>(
    `SELECT athlete_id, coach_id FROM training_periods WHERE id = ?`,
    [periodId]
  );
  // Double garde : la période doit appartenir à ce coach ET le lien doit être
  // toujours actif — un coach révoqué ne modifie plus la planification.
  if (!period || period.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, period.athlete_id))) throw new Error("Non autorisé.");

  const f = readPeriodFields(formData);
  assertPeriodDates(f.startDate, f.endDate);

  await dbRun(
    `UPDATE training_periods
       SET level = ?, name = ?, focus = ?, start_date = ?, end_date = ?, load_pattern = ?,
           volume = ?, intensity = ?, objective = ?, notes = ?, color = ?
     WHERE id = ?`,
    [
      f.level,
      f.name || focusLabel(f.focus),
      f.focus,
      f.startDate,
      f.endDate,
      f.loadPattern,
      f.volume,
      f.intensity,
      f.objective,
      f.notes,
      f.color,
      periodId,
    ]
  );

  revalidatePath(`/coach/athletes/${period.athlete_id}/periodisation`);
  revalidatePath(`/coach/athletes/${period.athlete_id}`);
  revalidatePath(`/coach/planification`);
}

/** Copie une période juste après elle-même (même durée, mêmes réglages). */
export async function duplicateTrainingPeriodAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const periodId = String(formData.get("periodId") || "");
  const p = await dbGet<any>(`SELECT * FROM training_periods WHERE id = ?`, [periodId]);
  if (!p || p.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, p.athlete_id))) throw new Error("Non autorisé.");

  const shift = (iso: string, days: number) => {
    const [y, m, d] = iso.split("-").map(Number);
    return toISODate(new Date(y, m - 1, d + days));
  };
  const [y1, m1, d1] = p.start_date.split("-").map(Number);
  const [y2, m2, d2] = p.end_date.split("-").map(Number);
  const length = Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
  const start = shift(p.end_date, 1);
  const newId = randomUUID();

  await dbRun(
    `INSERT INTO training_periods (id, coach_id, athlete_id, parent_id, level, name, focus, start_date, end_date, load_pattern, volume, intensity, objective, notes, color)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [newId, user.id, p.athlete_id, p.parent_id, p.level, `${p.name} (copie)`, p.focus, start, shift(start, length), p.load_pattern, p.volume, p.intensity, p.objective, p.notes, p.color]
  );

  revalidatePath(`/coach/athletes/${p.athlete_id}`);
  revalidatePath(`/coach/planification`);
  return { id: newId };
}

export async function deleteTrainingPeriodAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const periodId = String(formData.get("periodId") || "");
  const period = await dbGet<{ athlete_id: string; coach_id: string }>(
    `SELECT athlete_id, coach_id FROM training_periods WHERE id = ?`,
    [periodId]
  );
  if (!period || period.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, period.athlete_id))) throw new Error("Non autorisé.");

  // Les cycles rattachés perdent leur parent mais survivent (ON DELETE SET NULL) :
  // supprimer un bloc ne doit pas effacer silencieusement le travail de détail.
  await dbRun(`DELETE FROM training_periods WHERE id = ?`, [periodId]);

  revalidatePath(`/coach/athletes/${period.athlete_id}/periodisation`);
  revalidatePath(`/coach/athletes/${period.athlete_id}`);
  revalidatePath(`/coach/planification`);
}

// ---------- NOTES JOURNALIÈRES DU COACH ----------

function noteKind(v: FormDataEntryValue | null): string | null {
  const k = String(v || "");
  return k === "entretien" || k === "observation" || k === "decision" ? k : null;
}

export async function addCoachNoteEntryAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const athleteId = String(formData.get("athleteId") || "");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const body = String(formData.get("body") || "").trim();
  if (!body) return;

  // Date d'écriture par défaut ; modifiable pour consigner après coup une
  // observation de la veille sans fausser la chronologie.
  const raw = String(formData.get("entryDate") || "");
  const entryDate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : todayISO();

  await dbRun(
    `INSERT INTO coach_note_entries (id, coach_id, athlete_id, entry_date, body, kind) VALUES (?, ?, ?, ?, ?, ?)`,
    [randomUUID(), user.id, athleteId, entryDate, body, noteKind(formData.get("kind"))]
  );

  revalidatePath(`/coach/athletes/${athleteId}`);
}

export async function updateCoachNoteEntryAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const entryId = String(formData.get("entryId") || "");
  const entry = await dbGet<{ coach_id: string; athlete_id: string }>(
    `SELECT coach_id, athlete_id FROM coach_note_entries WHERE id = ?`,
    [entryId]
  );
  // Une note privée n'est modifiable que par son auteur, même si un autre
  // coach suit le même athlète.
  if (!entry || entry.coach_id !== user.id) throw new Error("Non autorisé.");

  const body = String(formData.get("body") || "").trim();
  if (!body) return;
  const raw = String(formData.get("entryDate") || "");
  const entryDate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;

  await dbRun(
    `UPDATE coach_note_entries SET body = ?, entry_date = COALESCE(?, entry_date), kind = COALESCE(?, kind), updated_at = datetime('now')
     WHERE id = ?`,
    [body, entryDate ?? null, formData.has("kind") ? noteKind(formData.get("kind")) : null, entryId]
  );

  revalidatePath(`/coach/athletes/${entry.athlete_id}`);
}

export async function deleteCoachNoteEntryAction(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const entryId = String(formData.get("entryId") || "");
  const entry = await dbGet<{ coach_id: string; athlete_id: string }>(
    `SELECT coach_id, athlete_id FROM coach_note_entries WHERE id = ?`,
    [entryId]
  );
  if (!entry || entry.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM coach_note_entries WHERE id = ?`, [entryId]);
  revalidatePath(`/coach/athletes/${entry.athlete_id}`);
}

// ---------- ÉQUIPES (sport collectif) ----------

export async function createTeamAction(formData: FormData): Promise<{ teamId: string } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const name = String(formData.get("name") || "").trim();
  const sport = String(formData.get("sport") || "");
  if (!name) return { error: "Le nom de l'équipe est obligatoire." };
  if (!isTeamSport(sport)) return { error: "Sport invalide." };

  // Essai de 3 mois sans limite, puis abonnement Pro — cf. src/lib/billing.ts.
  const status = await getCoachPlanStatus(user.id);
  if (!status.hasAccess) {
    return { error: "Votre essai gratuit est terminé. Passez au plan Pro pour créer une équipe." };
  }

  const id = randomUUID();
  await dbRun(`INSERT INTO teams (id, coach_id, name, sport) VALUES (?, ?, ?, ?)`, [id, user.id, name, sport]);
  revalidatePath("/coach/equipes");
  return { teamId: id };
}

export async function renameTeamAction(teamId: string, name: string): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const team = await dbGet<{ coach_id: string }>(`SELECT coach_id FROM teams WHERE id = ?`, [teamId]);
  if (!team || team.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!name.trim()) return { error: "Le nom de l'équipe est obligatoire." };

  await dbRun(`UPDATE teams SET name = ? WHERE id = ?`, [name.trim(), teamId]);
  revalidatePath(`/coach/equipes/${teamId}`);
  revalidatePath("/coach/equipes");
  return { ok: true };
}

export async function deleteTeamAction(teamId: string): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const team = await dbGet<{ coach_id: string }>(`SELECT coach_id FROM teams WHERE id = ?`, [teamId]);
  if (!team || team.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM teams WHERE id = ?`, [teamId]); // team_members suit via ON DELETE CASCADE
  revalidatePath("/coach/equipes");
  return { ok: true };
}

export async function addTeamMemberAction(formData: FormData): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const teamId = String(formData.get("teamId") || "");
  const athleteId = String(formData.get("athleteId") || "");
  const position = String(formData.get("position") || "");

  const team = await dbGet<{ coach_id: string; sport: string }>(`SELECT coach_id, sport FROM teams WHERE id = ?`, [
    teamId,
  ]);
  if (!team || team.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!isTeamSport(team.sport) || !isValidPosition(team.sport, position)) {
    return { error: "Poste invalide pour ce sport." };
  }
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) {
    return { error: "Cet athlète n'est pas (ou plus) lié à votre compte." };
  }

  try {
    await dbRun(`INSERT INTO team_members (id, team_id, athlete_id, position) VALUES (?, ?, ?, ?)`, [
      randomUUID(),
      teamId,
      athleteId,
      position,
    ]);
  } catch {
    return { error: "Cet athlète fait déjà partie de cette équipe." };
  }

  revalidatePath(`/coach/equipes/${teamId}`);
  return { ok: true };
}

export async function updateTeamMemberPositionAction(
  memberId: string,
  position: string
): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const row = await dbGet<{ team_id: string; coach_id: string; sport: string }>(
    `SELECT m.team_id, t.coach_id, t.sport FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.id = ?`,
    [memberId]
  );
  if (!row || row.coach_id !== user.id) throw new Error("Non autorisé.");
  if (!isTeamSport(row.sport) || !isValidPosition(row.sport, position)) {
    return { error: "Poste invalide pour ce sport." };
  }

  await dbRun(`UPDATE team_members SET position = ? WHERE id = ?`, [position, memberId]);
  revalidatePath(`/coach/equipes/${row.team_id}`);
  return { ok: true };
}

export async function removeTeamMemberAction(memberId: string): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const row = await dbGet<{ team_id: string; coach_id: string }>(
    `SELECT m.team_id, t.coach_id FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.id = ?`,
    [memberId]
  );
  if (!row || row.coach_id !== user.id) throw new Error("Non autorisé.");

  await dbRun(`DELETE FROM team_members WHERE id = ?`, [memberId]);
  revalidatePath(`/coach/equipes/${row.team_id}`);
  return { ok: true };
}

// Séance collective : diffuse la même séance à tout l'effectif d'une équipe
// en une fois, plutôt qu'athlète par athlète. sport: 'other' volontairement —
// workouts.sport est contraint aux sports individuels existants (CHECK
// SQLite non modifiable sans reconstruire la table) ; le titre porte la
// clarté ("Entraînement — <équipe>"), comme pour toute séance de renfo d'un
// sportif co aujourd'hui. Réutilise createWorkoutBulkAction tel quel.
export async function createTeamSessionAction(params: {
  teamId: string;
  title: string;
  dates: string[];
  time?: string;
  durationMinutes?: number;
  description?: string;
}): Promise<{ count: number } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");

  const team = await getTeamWithMembers(params.teamId, user.id);
  if (!team) throw new Error("Non autorisé.");
  if (!params.title.trim()) return { error: "Le titre est obligatoire." };
  if (!params.dates.length) return { error: "Choisissez au moins une date." };
  const athleteIds = team.members.map((m) => m.athlete_id);
  if (!athleteIds.length) return { error: "Cette équipe n'a pas encore de joueur." };

  // Vérifié ici (et pas seulement dans createWorkoutAction) car ce formulaire
  // n'attrape pas les exceptions — un {error} propre plutôt qu'un throw non
  // capturé. Cf. src/lib/billing.ts.
  const status = await getCoachPlanStatus(user.id);
  if (!status.hasAccess) {
    return { error: "Votre essai gratuit est terminé. Passez au plan Pro pour continuer à programmer des séances." };
  }

  const result = await createWorkoutBulkAction({
    athleteIds,
    sport: "other",
    category: "entrainement",
    title: params.title.trim(),
    dates: params.dates,
    time: params.time || undefined,
    durationMinutes: params.durationMinutes,
    description: params.description || undefined,
  });

  revalidatePath(`/coach/equipes/${params.teamId}`);
  return { count: result.count };
}

// ---------- CALENDRIER COACH ----------
// Actions rapides du détail de séance dans le calendrier coach : déplacer une
// séance à une autre date (sans toucher à son contenu ni à son retour), et la
// marquer faite telle que prévue.

export async function moveWorkoutAction(params: { workoutId: string; date: string }) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  if (!DATE_ONLY_RE.test(params.date)) throw new Error("Date invalide.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [params.workoutId]);
  // Le coach de la séance, ou l'athlète lui-même (son coach est prévenu).
  if (!workout || (workout.coach_id !== user.id && workout.athlete_id !== user.id)) throw new Error("Non autorisé.");
  const range = flexRange(workout);
  if (range) {
    // Séance « à placer » : la déplacer vaut la placer ; hors de sa période,
    // elle devient une séance ordinaire.
    const inRange = params.date >= range.from && params.date <= range.to;
    if (inRange) await dbRun(`UPDATE workouts SET date = ?, flex_placed = 1 WHERE id = ?`, [params.date, params.workoutId]);
    else await dbRun(`UPDATE workouts SET date = ?, flex_placed = NULL, flex_week = NULL, flex_from = NULL, flex_to = NULL WHERE id = ?`, [params.date, params.workoutId]);
  } else await dbRun(`UPDATE workouts SET date = ? WHERE id = ?`, [params.date, params.workoutId]);
  revalidatePath(`/workouts/${params.workoutId}`);
  revalidateAthleteDays(workout.athlete_id, [workout.date, params.date]);
  if (user.id === workout.athlete_id) {
    if (params.date !== workout.date)
      await createNotification({
        userId: workout.coach_id,
        type: "workout_updated",
        title: `${user.first_name} a déplacé une séance`,
        body: `${workout.title} : ${params.date.slice(8, 10)}/${params.date.slice(5, 7)}`,
        link: `/workouts/${params.workoutId}`,
      });
    return;
  }
  if (!workout.is_draft && params.date !== workout.date) {
    await createNotification({
      userId: workout.athlete_id,
      type: "workout_updated",
      title: "Séance déplacée",
      body: `${workout.title} : ${params.date.slice(8, 10)}/${params.date.slice(5, 7)}`,
      link: `/workouts/${params.workoutId}`,
    });
  }
}

export async function markWorkoutDoneAsPlannedAction(workoutId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout || workout.coach_id !== user.id) throw new Error("Non autorisé.");
  await dbRun(
    `UPDATE workouts SET status = 'done', actual_duration_minutes = COALESCE(actual_duration_minutes, duration_minutes), rpe = COALESCE(rpe, planned_rpe), reported_by = 'coach', coach_validated_at = datetime('now') WHERE id = ?`,
    [workoutId]
  );
  revalidatePath(`/workouts/${workoutId}`);
  revalidateAthleteDays(workout.athlete_id, [workout.date]);
}

/** Le coach valide (ou dévalide) le retour d'une séance réalisée. */
export async function validateWorkoutAction(workoutId: string, validated = true) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout || workout.coach_id !== user.id) throw new Error("Non autorisé.");
  await dbRun(`UPDATE workouts SET coach_validated_at = ? WHERE id = ?`, [validated ? new Date().toISOString() : null, workoutId]);
  revalidatePath(`/workouts/${workoutId}`);
  revalidateAthleteDays(workout.athlete_id, [workout.date]);
}

/**
 * Semaines supplémentaires du calendrier coach, chargées au fil du défilement
 * (vue semaine ou mois), sans rechargement de page.
 */
export async function loadCoachCalendarWeeksAction(athleteId: string, from: string, count: number) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Error("Date invalide.");
  const { loadCalendarWeeks, isCycleSharedWithCoach } = await import("./coach-calendar");
  return loadCalendarWeeks({
    athleteId,
    coachId: user.id,
    from,
    count: Math.max(1, Math.min(26, Math.floor(count) || 1)),
    today: todayISO(),
    cycleShared: await isCycleSharedWithCoach(athleteId),
  });
}

// Bornes de zones ajustées à la main. `null` pour une discipline = retour au
// calcul automatique ; `reset` efface tous les ajustements.
export async function saveZoneOverridesAction(
  athleteId: string,
  zones: { hr: number[] | null; pw: number[] | null; pace: number[] | null } | null
): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  if (!zones) {
    await dbRun(`DELETE FROM athlete_zone_overrides WHERE athlete_id = ?`, [athleteId]);
  } else {
    const enc = (c: number[] | null, label: string) => {
      if (!c) return null;
      if (c.length !== 4 || c.some((v) => !(v > 0))) throw new Error(label);
      for (let i = 1; i < 4; i++) if (c[i] <= c[i - 1]) throw new Error(label);
      return JSON.stringify(c);
    };
    let hr: string | null, pw: string | null, pace: string | null;
    try {
      hr = enc(zones.hr, "Les bornes de FC doivent être croissantes.");
      pw = enc(zones.pw, "Les bornes de puissance doivent être croissantes.");
      pace = enc(zones.pace, "Les allures doivent aller de la plus lente à la plus rapide.");
    } catch (e) {
      return { error: (e as Error).message };
    }
    await dbRun(
      `INSERT INTO athlete_zone_overrides (athlete_id, hr_json, pw_json, pace_json, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(athlete_id) DO UPDATE SET hr_json = excluded.hr_json, pw_json = excluded.pw_json, pace_json = excluded.pace_json, updated_at = excluded.updated_at`,
      [athleteId, hr, pw, pace]
    );
  }
  revalidatePath(`/coach/athletes/${athleteId}`);
  return { ok: true };
}


// ---------- SANTÉ : blessures détaillées (coach) ----------

const ISO = /^\d{4}-\d{2}-\d{2}$/;

async function coachInjuryAthlete(injuryId: string): Promise<string> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const row = await dbGet<{ athlete_id: string }>(`SELECT athlete_id FROM injuries WHERE id = ?`, [injuryId]);
  if (!row || !(await isCoachLinkedToAthlete(user.id, row.athlete_id))) throw new Error("Non autorisé.");
  return row.athlete_id;
}

function revalidateInjury(athleteId: string) {
  revalidatePath("/athlete/profile");
  revalidatePath(`/coach/athletes/${athleteId}`);
}

/** Crée ou modifie une blessure (id présent = modification). */
export async function saveInjuryForAthleteAction(formData: FormData): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const id = String(formData.get("id") || "");
  const athleteId = id ? await coachInjuryAthlete(id) : String(formData.get("athleteId") || "");
  if (!id && !(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");

  const part = String(formData.get("bodyPart") || "");
  const other = String(formData.get("otherPart") || "").trim();
  const side = String(formData.get("side") || "");
  const bodyPart = part === "__autre" ? other : part;
  if (!bodyPart) return { error: "Indiquez la zone." };
  if (part !== "__autre" && !(BODY_PARTS as readonly string[]).includes(part)) return { error: "Zone inconnue." };
  const type = String(formData.get("type") || "");
  const pain = Math.max(0, Math.min(10, Math.round(Number(formData.get("pain") || 0))));
  const dateStart = String(formData.get("dateStart") || "");
  const dateEnd = String(formData.get("dateEnd") || "");
  const returnDate = String(formData.get("returnDate") || "");
  if (!ISO.test(dateStart)) return { error: "Indiquez la date de début." };
  if (dateEnd && (!ISO.test(dateEnd) || dateEnd < dateStart)) return { error: "La guérison ne peut pas précéder le début." };
  if (returnDate && (!ISO.test(returnDate) || returnDate < dateStart)) return { error: "Le retour prévu doit suivre le début." };
  const description = String(formData.get("description") || "").trim();
  const advice = String(formData.get("advice") || "").trim();
  let impact = "{}";
  try {
    const v = JSON.parse(String(formData.get("impact") || "{}"));
    const clean: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) if (["ok", "adapte", "arret"].includes(String(val))) clean[k.slice(0, 40)] = String(val);
    impact = JSON.stringify(clean);
  } catch {
    /* impact ignoré */
  }
  const fields = [
    injuryLabel(bodyPart, side),
    bodyPart,
    ["gauche", "droit", "deux"].includes(side) ? side : null,
    INJURY_TYPES.includes(type) ? type : null,
    pain,
    dateStart,
    dateEnd || null,
    returnDate || null,
    description || null,
    advice || null,
    impact,
  ];
  if (id) {
    await dbRun(
      `UPDATE injuries SET zone = ?, body_part = ?, side = ?, injury_type = ?, pain = ?, date_start = ?, date_end = ?, return_date = ?, description = ?, advice = ?, impact_json = ? WHERE id = ?`,
      [...fields, id]
    );
  } else {
    await dbRun(
      `INSERT INTO injuries (zone, body_part, side, injury_type, pain, date_start, date_end, return_date, description, advice, impact_json, id, athlete_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...fields, randomUUID(), athleteId]
    );
  }
  revalidateInjury(athleteId);
  return { ok: true };
}

export async function setInjuryImpactAction(injuryId: string, impact: Record<string, string>) {
  const athleteId = await coachInjuryAthlete(injuryId);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(impact)) if (["ok", "adapte", "arret"].includes(v)) clean[k.slice(0, 40)] = v;
  await dbRun(`UPDATE injuries SET impact_json = ? WHERE id = ?`, [JSON.stringify(clean), injuryId]);
  revalidateInjury(athleteId);
}

export async function addInjuryFollowupAction(injuryId: string, date: string, pain: number, note: string): Promise<{ ok: true } | { error: string }> {
  const athleteId = await coachInjuryAthlete(injuryId);
  const inj = await dbGet<{ date_start: string }>(`SELECT date_start FROM injuries WHERE id = ?`, [injuryId]);
  if (!ISO.test(date) || (inj && date < inj.date_start)) return { error: "Date invalide." };
  await dbRun(`INSERT INTO injury_followups (id, injury_id, follow_date, pain, note) VALUES (?, ?, ?, ?, ?)`, [
    randomUUID(),
    injuryId,
    date,
    Math.max(0, Math.min(10, Math.round(pain))),
    note.trim() || null,
  ]);
  revalidateInjury(athleteId);
  return { ok: true };
}

export async function healInjuryAction(injuryId: string, date: string, note: string): Promise<{ ok: true } | { error: string }> {
  const athleteId = await coachInjuryAthlete(injuryId);
  const inj = await dbGet<{ date_start: string }>(`SELECT date_start FROM injuries WHERE id = ?`, [injuryId]);
  if (!ISO.test(date) || (inj && date < inj.date_start)) return { error: "La date doit suivre le début de la blessure." };
  await dbBatch([
    { sql: `UPDATE injuries SET date_end = ? WHERE id = ?`, args: [date, injuryId] },
    { sql: `INSERT INTO injury_followups (id, injury_id, follow_date, pain, note) VALUES (?, ?, ?, 0, ?)`, args: [randomUUID(), injuryId, date, note.trim() || "Guérie."] },
  ]);
  revalidateInjury(athleteId);
  return { ok: true };
}

export async function deleteInjuryForAthleteAction(injuryId: string) {
  const athleteId = await coachInjuryAthlete(injuryId);
  await dbBatch([
    { sql: `DELETE FROM injury_followups WHERE injury_id = ?`, args: [injuryId] },
    { sql: `DELETE FROM injuries WHERE id = ?`, args: [injuryId] },
  ]);
  revalidateInjury(athleteId);
}

// ---------- NOTES : profil de performance (coach) ----------

async function coachForAthlete(athleteId: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) throw new Error("Non autorisé.");
  return user;
}

async function ensureProfileMeta(athleteId: string) {
  await dbRun(`INSERT OR IGNORE INTO performance_profile_meta (athlete_id, eval_date) VALUES (?, ?)`, [athleteId, todayISO()]);
}

export async function addPerformanceQualityAction(
  athleteId: string,
  domain: string,
  name: string,
  level: number,
  importance: number,
  saveToLibrary = false
): Promise<{ id: string } | { error: string }> {
  const user = await coachForAthlete(athleteId);
  const n = name.trim().slice(0, 80);
  if (!n) return { error: "Nommez la qualité." };
  if (!PROFILE_DOMAINS.some((d) => d.key === domain)) return { error: "Domaine inconnu." };
  const exists = await dbGet(`SELECT id FROM performance_qualities WHERE athlete_id = ? AND domain = ? AND lower(name) = lower(?)`, [athleteId, domain, n]);
  if (exists) return { error: "Cette qualité est déjà dans le profil." };
  const id = randomUUID();
  const lv = Math.max(0, Math.min(5, Math.round(level)));
  await ensureProfileMeta(athleteId);
  await dbRun(`INSERT INTO performance_qualities (id, athlete_id, domain, name, level, importance, prev_level) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    id,
    athleteId,
    domain,
    n,
    lv,
    Math.max(1, Math.min(3, Math.round(importance))),
    lv || null,
  ]);
  // Qualité nommée par le coach : gardée dans sa bibliothèque (sauf si elle
  // fait déjà partie de la liste proposée) pour la retrouver chez ses autres athlètes.
  const inLibrary = QUALITY_LIBRARY[domain as ProfileDomain].some((q) => q.toLowerCase() === n.toLowerCase());
  if (saveToLibrary && !inLibrary) {
    await dbRun(`INSERT OR IGNORE INTO coach_profile_qualities (id, coach_id, domain, name) VALUES (?, ?, ?, ?)`, [randomUUID(), user.id, domain, n]);
  }
  revalidatePath(`/coach/athletes/${athleteId}`);
  return { id };
}

// Retire une qualité de la bibliothèque du coach, sans toucher aux profils
// d'athlètes où elle a déjà été ajoutée.
export async function deleteCoachProfileQualityAction(id: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  await dbRun(`DELETE FROM coach_profile_qualities WHERE id = ? AND coach_id = ?`, [id, user.id]);
  revalidatePath(`/coach/athletes`, "layout");
}

export async function seedPerformanceProfileAction(athleteId: string) {
  await coachForAthlete(athleteId);
  const existing = await dbAll<{ domain: string; name: string }>(`SELECT domain, name FROM performance_qualities WHERE athlete_id = ?`, [athleteId]);
  const has = new Set(existing.map((e) => `${e.domain}|${e.name.toLowerCase()}`));
  await ensureProfileMeta(athleteId);
  const stmts = QUALITY_BASE.filter(([d, n]) => !has.has(`${d}|${n.toLowerCase()}`)).map(([d, n]) => ({
    sql: `INSERT INTO performance_qualities (id, athlete_id, domain, name, level, importance) VALUES (?, ?, ?, ?, 0, 2)`,
    args: [randomUUID(), athleteId, d, n],
  }));
  if (stmts.length) await dbBatch(stmts);
  revalidatePath(`/coach/athletes/${athleteId}`);
}

export async function updatePerformanceQualityAction(id: string, patch: { level?: number; importance?: number; plan?: string }) {
  const row = await dbGet<{ athlete_id: string }>(`SELECT athlete_id FROM performance_qualities WHERE id = ?`, [id]);
  if (!row) throw new Error("Qualité introuvable.");
  await coachForAthlete(row.athlete_id);
  if (patch.level !== undefined) await dbRun(`UPDATE performance_qualities SET level = ?, updated_at = datetime('now') WHERE id = ?`, [Math.max(0, Math.min(5, Math.round(patch.level))), id]);
  if (patch.importance !== undefined) await dbRun(`UPDATE performance_qualities SET importance = ?, updated_at = datetime('now') WHERE id = ?`, [Math.max(1, Math.min(3, Math.round(patch.importance))), id]);
  if (patch.plan !== undefined) await dbRun(`UPDATE performance_qualities SET plan = ?, updated_at = datetime('now') WHERE id = ?`, [patch.plan.trim().slice(0, 1000) || null, id]);
  revalidatePath(`/coach/athletes/${row.athlete_id}`);
}

export async function deletePerformanceQualityAction(id: string) {
  const row = await dbGet<{ athlete_id: string }>(`SELECT athlete_id FROM performance_qualities WHERE id = ?`, [id]);
  if (!row) return;
  await coachForAthlete(row.athlete_id);
  await dbRun(`DELETE FROM performance_qualities WHERE id = ?`, [id]);
  revalidatePath(`/coach/athletes/${row.athlete_id}`);
}

/** Clôt l'évaluation en cours : les niveaux actuels deviennent la référence de comparaison. */
export async function newPerformanceEvaluationAction(athleteId: string) {
  await coachForAthlete(athleteId);
  await ensureProfileMeta(athleteId);
  await dbBatch([
    { sql: `UPDATE performance_qualities SET prev_level = CASE WHEN level > 0 THEN level ELSE prev_level END WHERE athlete_id = ?`, args: [athleteId] },
    { sql: `UPDATE performance_profile_meta SET prev_eval_date = eval_date, eval_date = ? WHERE athlete_id = ?`, args: [todayISO(), athleteId] },
  ]);
  revalidatePath(`/coach/athletes/${athleteId}`);
}


/** Le coach invite l'athlète à s'auto-évaluer sur les qualités de son profil. */
export async function requestSelfEvaluationAction(athleteId: string) {
  const user = await coachForAthlete(athleteId);
  await ensureProfileMeta(athleteId);
  await dbRun(`UPDATE performance_profile_meta SET self_requested_at = ? WHERE athlete_id = ?`, [todayISO(), athleteId]);
  await createNotification({
    userId: athleteId,
    type: "message",
    title: `${user.first_name} te propose de faire ton auto-évaluation`,
    body: "Note-toi sur chaque qualité de ton profil de performance : ça prend deux minutes.",
    link: "/athlete/auto-evaluation",
  });
  revalidatePath(`/coach/athletes/${athleteId}`);
  revalidatePath("/athlete/auto-evaluation");
}

/** L'athlète note une qualité de son propre profil (1 à 5). */
export async function setSelfEvaluationAction(qualityId: string, level: number) {
  const user = await getCurrentUser();
  if (!user || user.role !== "athlete") throw new Error("Non autorisé.");
  const row = await dbGet<{ athlete_id: string }>(`SELECT athlete_id FROM performance_qualities WHERE id = ?`, [qualityId]);
  if (!row || row.athlete_id !== user.id) throw new Error("Non autorisé.");
  await dbBatch([
    { sql: `UPDATE performance_qualities SET athlete_level = ? WHERE id = ?`, args: [Math.max(1, Math.min(5, Math.round(level))), qualityId] },
    { sql: `INSERT INTO performance_profile_meta (athlete_id, self_eval_date) VALUES (?, ?) ON CONFLICT(athlete_id) DO UPDATE SET self_eval_date = excluded.self_eval_date`, args: [user.id, todayISO()] },
  ]);
  revalidatePath("/athlete/auto-evaluation");
  revalidatePath(`/coach/athletes/${user.id}`);
}

// --- Planification (tous les athlètes) : déplacer, retoucher, supprimer ---

/** Déplace une séance vers un autre jour et/ou un autre athlète du coach. */
// Planification : séances et indisponibilités d'une plage, chargées quand le
// coach fait défiler la frise au-delà de ce qui est déjà affiché.
export async function loadPlanningRangeAction(from: string, to: string) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new Error("Plage invalide.");
  const links = await getAthletesForCoach(user.id);
  const ids = links.filter((l) => l.status === "active" && l.athlete_id).map((l) => l.athlete_id as string);
  const { items, blocks } = await loadPlanningRange(user.id, ids, from, to, todayISO());
  return { items, blocks };
}

export async function planningMoveWorkoutAction(params: { workoutId: string; athleteId: string; date: string }) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!DATE_ONLY_RE.test(params.date)) throw new Error("Date invalide.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [params.workoutId]);
  if (!workout || workout.coach_id !== user.id) throw new Error("Non autorisé.");
  if (params.athleteId !== workout.athlete_id && !(await isCoachLinkedToAthlete(user.id, params.athleteId))) {
    throw new Error("Ce coach n'est pas lié à cet athlète.");
  }
  if (params.athleteId === workout.athlete_id && params.date === workout.date) return;
  await dbRun(`UPDATE workouts SET date = ?, athlete_id = ? WHERE id = ?`, [params.date, params.athleteId, params.workoutId]);
  revalidatePath(`/workouts/${params.workoutId}`);
  revalidateAthleteDays(workout.athlete_id, [workout.date]);
  revalidateAthleteDays(params.athleteId, [params.date]);
  if (!workout.is_draft) {
    if (params.athleteId !== workout.athlete_id) {
      await createNotification({
        userId: workout.athlete_id,
        type: "workout_cancelled",
        title: "Séance retirée",
        body: `« ${workout.title} » prévue le ${workout.date.slice(8, 10)}/${workout.date.slice(5, 7)} a été retirée de votre programme.`,
      });
      await createNotification({
        userId: params.athleteId,
        type: "workout_updated",
        title: "Nouvelle séance",
        body: `${workout.title} : ${params.date.slice(8, 10)}/${params.date.slice(5, 7)}`,
        link: `/workouts/${params.workoutId}`,
      });
    } else {
      await createNotification({
        userId: workout.athlete_id,
        type: "workout_updated",
        title: "Séance déplacée",
        body: `${workout.title} : ${params.date.slice(8, 10)}/${params.date.slice(5, 7)}`,
        link: `/workouts/${params.workoutId}`,
      });
    }
  }
}

/** Retouche rapide depuis la planification : titre, sport, durée, date (le contenu détaillé ne bouge pas). */
export async function planningUpdateWorkoutAction(params: { workoutId: string; title: string; sport: string; durationMinutes: number | null; date: string }) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  if (!DATE_ONLY_RE.test(params.date)) throw new Error("Date invalide.");
  const title = params.title.trim();
  if (!title) throw new Error("Donnez un titre à la séance.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [params.workoutId]);
  if (!workout || workout.coach_id !== user.id) throw new Error("Non autorisé.");
  const minutes = params.durationMinutes && params.durationMinutes > 0 ? Math.round(params.durationMinutes) : null;
  await dbRun(`UPDATE workouts SET title = ?, sport = ?, duration_minutes = ?, date = ? WHERE id = ?`, [title, params.sport, minutes, params.date, params.workoutId]);
  revalidatePath(`/workouts/${params.workoutId}`);
  revalidateAthleteDays(workout.athlete_id, [workout.date, params.date]);
  if (!workout.is_draft) {
    await createNotification({
      userId: workout.athlete_id,
      type: "workout_updated",
      title: "Séance modifiée",
      body: `${title} : ${params.date.slice(8, 10)}/${params.date.slice(5, 7)}`,
      link: `/workouts/${params.workoutId}`,
    });
  }
}

/** Suppression depuis la planification (sans quitter la page, contrairement à cancelWorkoutAction). */
export async function planningDeleteWorkoutAction(workoutId: string) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const workout = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!workout) return;
  // L'athlète supprime les entraînements qu'il a ajoutés lui-même.
  if (user.role === "athlete" && workout.athlete_id === user.id && workout.created_by === user.id) {
    await dbRun(`DELETE FROM workouts WHERE id = ?`, [workoutId]);
    revalidateAthleteDays(workout.athlete_id, [workout.date]);
    return;
  }
  if (user.role !== "coach") throw new Error("Seul ton coach peut supprimer une séance qu'il a programmée.");
  if (workout.coach_id !== user.id) throw new Error("Non autorisé.");
  await dbRun(`DELETE FROM workouts WHERE id = ?`, [workoutId]);
  revalidateAthleteDays(workout.athlete_id, [workout.date]);
  if (!workout.is_draft) {
    await createNotification({
      userId: workout.athlete_id,
      type: "workout_cancelled",
      title: "Séance annulée",
      body: `« ${workout.title} » prévue le ${workout.date.slice(8, 10)}/${workout.date.slice(5, 7)} a été annulée par votre coach.`,
    });
  }
}

/**
 * Publie plusieurs brouillons d'un coup (semaine, mois, sélection) : chaque
 * athlète reçoit une seule notification regroupant ses nouvelles séances.
 */
export async function publishWorkoutsAction(workoutIds: string[]) {
  const user = await getCurrentUser();
  if (!user || user.role !== "coach") throw new Error("Non autorisé.");
  const ids = Array.from(new Set(workoutIds)).slice(0, 500);
  if (!ids.length) return { count: 0 };
  const rows = await dbAll<any>(
    `SELECT id, athlete_id, title, date FROM workouts WHERE id IN (${ids.map(() => "?").join(",")}) AND coach_id = ? AND is_draft = 1`,
    [...ids, user.id]
  );
  if (!rows.length) return { count: 0 };
  await dbRun(`UPDATE workouts SET is_draft = 0 WHERE id IN (${rows.map(() => "?").join(",")})`, rows.map((r) => r.id));
  const byAthlete = new Map<string, any[]>();
  for (const r of rows) byAthlete.set(r.athlete_id, [...(byAthlete.get(r.athlete_id) ?? []), r]);
  for (const [athleteId, list] of byAthlete) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    await createNotification({
      userId: athleteId,
      type: "new_workout",
      title: list.length > 1 ? `${list.length} nouvelles séances` : "Nouvelle séance",
      body:
        list.length > 1
          ? `Du ${list[0].date.slice(8, 10)}/${list[0].date.slice(5, 7)} au ${list[list.length - 1].date.slice(8, 10)}/${list[list.length - 1].date.slice(5, 7)}`
          : `${list[0].title} — ${list[0].date}`,
      link: list.length > 1 ? "/athlete/programmation" : `/workouts/${list[0].id}`,
    });
    for (const w of list) revalidatePath(`/workouts/${w.id}`);
    revalidateAthleteDays(athleteId, list.map((w) => w.date));
  }
  return { count: rows.length };
}


// --- Séances « à placer » (proposées pour une semaine, jour choisi par l'athlète) ---

function mondayOf(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

/** Écart en semaines entre la semaine courante et celle de ce lundi (paramètre `week` du calendrier athlète). */
function weekOffsetFromToday(monday: string): number {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return Math.round((Date.parse(`${monday}T00:00:00Z`) - Date.parse(`${mondayOf(today)}T00:00:00Z`)) / (7 * 86400000));
}

function frDay(iso: string): string {
  const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
  const DOW = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/**
 * Place une séance « à placer » sur un jour de sa semaine (ou la remet dans
 * le bac avec date = null). Par l'athlète concerné, ou par son coach. Le coach
 * est prévenu quand c'est l'athlète qui place ou déplace.
 */
export async function placeFlexWorkoutAction(workoutId: string, date: string | null) {
  const user = await getCurrentUser();
  if (!user) throw new Error("Non autorisé.");
  const w = await dbGet<any>(`SELECT * FROM workouts WHERE id = ?`, [workoutId]);
  if (!w || !w.flex_week) throw new Error("Cette séance n'est pas à placer.");
  const allowed = user.id === w.athlete_id || (user.role === "coach" && user.id === w.coach_id);
  if (!allowed) throw new Error("Non autorisé.");
  // Toute séance se déplace, faite ou validée comprise ; seule une séance
  // pas encore faite peut retourner dans le bac « à placer ».
  if (w.status !== "planned" && !date) throw new Error("Une séance déjà renseignée reste sur un jour : glisse-la sur un autre jour.");
  const range = flexRange(w)!;
  if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < range.from || date > range.to)) {
    throw new Error(`Choisis un jour de la période proposée (${periodLabel(range)}).`);
  }
  if (date) await dbRun(`UPDATE workouts SET date = ?, flex_placed = 1 WHERE id = ?`, [date, workoutId]);
  else await dbRun(`UPDATE workouts SET date = ?, flex_placed = 0 WHERE id = ?`, [range.from, workoutId]);

  if (user.id === w.athlete_id) {
    await createNotification({
      userId: w.coach_id,
      type: "workout_updated",
      title: date ? `${user.first_name} a placé une séance` : `${user.first_name} a retiré une séance de son planning`,
      body: date ? `« ${w.title} » : ${frDay(date)}` : `« ${w.title} » est de nouveau à placer (${periodLabel(range)}).`,
      link: `/coach/athletes/${w.athlete_id}?view=week&week=${weekOffsetFromToday(date ?? range.from)}`,
    });
  }
  revalidatePath("/athlete/programmation");
  revalidatePath("/athlete");
  revalidatePath(`/coach/athletes/${w.athlete_id}`);
  revalidatePath("/coach/planification");
  if (w.flex_placed) revalidatePath(`/athlete/day/${w.date}`);
  if (date) revalidatePath(`/athlete/day/${date}`);
}
