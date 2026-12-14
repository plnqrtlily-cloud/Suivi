import { dbGet, dbAll, dbRun } from "./db";
import { randomUUID } from "crypto";
import { sendPushToUser } from "./push";
import { todayISO } from "./dates";
import { periodLabel, addDaysISO } from "./flex-range";

export type NotificationType = "new_workout" | "workout_cancelled" | "workout_updated" | "comment" | "event_reminder" | "message";

export interface Notification {
  id: string;
  user_id: string;
  type: NotificationType;
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

export async function createNotification(params: {
  userId: string;
  type: NotificationType;
  title: string;
  body?: string;
  link?: string;
}): Promise<void> {
  // Une date abrégée en fin de phrase (« 22 déc. ») donnait « déc.. ».
  if (params.body) params = { ...params, body: params.body.replace(/\.\.$/, ".") };
  await dbRun(`INSERT INTO notifications (id, user_id, type, title, body, link) VALUES (?, ?, ?, ?, ?, ?)`, [
    randomUUID(),
    params.userId,
    params.type,
    params.title,
    params.body || null,
    params.link || null,
  ]);

  try {
    await sendPushToUser(params.userId, { title: params.title, body: params.body, url: params.link });
  } catch {
    // Best-effort : la notification in-app existe déjà, un échec du push ne
    // doit jamais remonter jusqu'à l'appelant (création de séance, message…).
  }
}

// Rappel avant une compétition (cf. prompt). Pas de tâche planifiée (cron) dans ce
// prototype : on génère les rappels manquants à chaque consultation des notifications
// par l'athlète, de façon idempotente (un seul rappel par événement, jamais de doublon).
async function generateEventReminders(athleteId: string): Promise<void> {
  const upcoming = await dbAll<any>(
    `SELECT id, title, date FROM workouts
     WHERE athlete_id = ? AND category = 'evenement'
       AND date BETWEEN ? AND ? AND COALESCE(flex_placed, 1) = 1 AND is_draft = 0`,
    [athleteId, todayISO(), addDaysISO(todayISO(), 3)]
  );

  for (const event of upcoming) {
    const link = `/workouts/${event.id}`;
    const already = await dbGet(`SELECT 1 as found FROM notifications WHERE user_id = ? AND type = 'event_reminder' AND link = ?`, [
      athleteId,
      link,
    ]);
    if (already) continue;
    await createNotification({
      userId: athleteId,
      type: "event_reminder",
      title: "Événement à venir",
      body: `« ${event.title} » a lieu ${periodLabel({ from: event.date, to: event.date })}.`,
      link,
    });
  }
}

// Les rappels d'événements ne changent qu'au fil des jours : générés au plus
// toutes les 10 minutes par utilisateur, pour ne pas ajouter un aller-retour
// vers la base à chaque page.
const remindersCheckedAt = new Map<string, number>();
async function maybeGenerateEventReminders(userId: string) {
  const last = remindersCheckedAt.get(userId) ?? 0;
  if (Date.now() - last < 10 * 60_000) return;
  remindersCheckedAt.set(userId, Date.now());
  if (remindersCheckedAt.size > 5000) remindersCheckedAt.clear();
  await generateEventReminders(userId);
}

export async function getNotifications(userId: string, limit = 20): Promise<Notification[]> {
  await maybeGenerateEventReminders(userId); // no-op si l'utilisateur est un coach ou n'a pas d'événement proche
  return dbAll(`SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit]);
}

export async function getUnreadCount(userId: string): Promise<number> {
  await maybeGenerateEventReminders(userId);
  const row = await dbGet<any>(`SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND read_at IS NULL`, [
    userId,
  ]);
  return row?.count ?? 0;
}

export async function markNotificationRead(notificationId: string, userId: string): Promise<void> {
  await dbRun(`UPDATE notifications SET read_at = datetime('now') WHERE id = ? AND user_id = ?`, [
    notificationId,
    userId,
  ]);
}

export async function markAllNotificationsRead(userId: string): Promise<void> {
  await dbRun(`UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL`, [userId]);
}
