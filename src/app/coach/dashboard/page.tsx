import { redirect } from "next/navigation";
import { personTone, sportTone } from "@/lib/palette";
import { TEAMS_ENABLED } from "@/lib/features";
import Link from "next/link";
import { getCurrentUser } from "@/lib/auth";
import {
  getAthletesForCoach,
  getCoachReminders,
  getCoachPlanStatus,
  getCoachDeskNotes,
  getTeamsForCoach,
} from "@/lib/queries";
import { isStripeConfigured } from "@/lib/stripe";
import { formatTrialDate } from "@/lib/billing";
import { createBillingPortalSessionAction } from "@/lib/actions";
import { computeRosterSignals, signalScore, type RosterSignals } from "@/lib/roster-signals";
import { loadDashboardBatch } from "@/lib/dashboard-batch";
import { todayISO, toISODate } from "@/lib/dates";
import { computeGlobalScore, scoreLabel } from "@/lib/checkin-types";
import { Nav } from "@/components/nav";
import { CoachSidebar } from "@/components/coach-sidebar";
import { Avatar } from "@/components/avatar";
import { Card } from "@/components/ui";
import { CoachDesk } from "./coach-desk";
import { InviteForm, InviteButton, type PendingInvite } from "../invite-form";
import { coachCodeFor } from "@/lib/linking";
import { isEmailConfigured } from "@/lib/email";
import { sportIconPath } from "@/lib/sport-icons";
import { exhaustedAthletesForCoach } from "@/lib/access";


// Une carte par athlète regroupant tout ce qui le concerne aujourd'hui —
// disposition validée en maquette : grille de cartes plutôt qu'une liste de
// lignes, chaque carte se lisant d'un coup d'œil.
function AthleteCard({
  athleteId,
  link,
  todayWorkouts,
  score,
  checkinNote,
  journalNote,
  signals,
  unread,
  today,
}: {
  athleteId: string;
  link: any;
  todayWorkouts: any[];
  score: number | null;
  checkinNote: string | null;
  journalNote: string | null;
  signals: RosterSignals;
  unread: number;
  today: string;
}) {
  const alerts: string[] = [];
  if (signals.acwrHighRisk) alerts.push(`charge en hausse rapide (ratio ${signals.acwrRatio?.toFixed(2).replace(".", ",")})`);
  const pl = (n: number) => (n > 1 ? "s" : "");
  if (signals.missedRecently > 0) alerts.push(`${signals.missedRecently} séance${pl(signals.missedRecently)} non réalisée${pl(signals.missedRecently)}`);
  if (signals.unvalidatedRecently > 0) alerts.push(`${signals.unvalidatedRecently} séance${pl(signals.unvalidatedRecently)} sans retour`);
  if (signals.daysUntilNextWorkout === null) alerts.push("plus rien de programmé");
  else if (signals.daysUntilNextWorkout > 7) alerts.push(`prochaine séance dans ${signals.daysUntilNextWorkout} j`);

  // checkinNote et journalNote viennent de deux tables différentes
  // (daily_checkins.notes / journal_entries) : les fondre en un texte
  // identique laissait croire au coach à une seule source alors que l'auteur
  // et le contexte (ressenti du jour vs entrée de journal libre) diffèrent.
  const sharedNote = checkinNote ?? journalNote;
  const sharedNoteSource = checkinNote ? "checkin" : "journal";

  return (
    <div
      className={`flex flex-col rounded-3xl border bg-white p-4 ${
        alerts.length > 0 ? "border-gold-light/50" : "border-line"
      }`}
      // Un voile très léger de la couleur de l'athlète en haut de sa carte.
      style={{ backgroundImage: `linear-gradient(180deg, ${personTone(athleteId).tint} 0px, #ffffff 110px)` }}
    >
      {/* En-tête : identité */}
      <div className="mb-3 flex items-center gap-2.5">
        <Avatar userId={athleteId} firstName={link.first_name || "?"} hasAvatar={!!link.avatar_path} size="list" />
        <div className="min-w-0">
          <Link href={`/coach/athletes/${athleteId}`} className="block truncate font-medium text-ink hover:underline">
            {link.first_name} {link.last_name}
          </Link>
          {unread > 0 && (
            <Link href={`/coach/athletes/${athleteId}/messages`} className="text-xs font-semibold text-moss-dark hover:underline">
              {unread} message{unread > 1 ? "s" : ""} non lu{unread > 1 ? "s" : ""}
            </Link>
          )}
        </div>
      </div>

      {/* Deux lignes d'information, comme dans la maquette validée */}
      <dl className="mb-3 flex flex-col gap-1.5 text-sm">
        <div className="flex items-baseline justify-between gap-2">
          <dt className="text-slate">Forme</dt>
          <dd className="text-right font-medium text-ink">
            {score !== null ? (
              <>
                {score}/10 <span className="text-xs font-normal text-slate">({scoreLabel(score)})</span>
              </>
            ) : (
              <span className="text-xs font-normal text-slate">non renseignée</span>
            )}
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <dt className="shrink-0 text-slate">Aujourd&apos;hui</dt>
          <dd className="min-w-0 text-right font-medium text-ink">
            {todayWorkouts.length > 0 ? (
              <Link href={`/coach/athletes/${athleteId}/day/${today}`} className="flex items-center justify-end gap-1.5 hover:underline">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md" style={{ background: sportTone(todayWorkouts[0].sport).tint, color: sportTone(todayWorkouts[0].sport).color }}>
                  <svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d={sportIconPath(todayWorkouts[0].sport)} />
                  </svg>
                </span>
                <span className="truncate">
                  {todayWorkouts[0].title}
                  {todayWorkouts.length > 1 && ` +${todayWorkouts.length - 1}`}
                </span>
              </Link>
            ) : (
              <span className="text-xs font-normal text-slate">repos</span>
            )}
          </dd>
        </div>
      </dl>

      {/* Note partagée par l'athlète, en bulle de message — icône distincte
          selon la source pour ne pas laisser croire à un seul type de note. */}
      {sharedNote && (
        <p
          className="mb-3 rounded-2xl rounded-tl-sm bg-paper-dim px-3 py-2 text-sm text-ink-soft"
          title={sharedNoteSource === "checkin" ? "Ressenti du jour (check-in)" : "Entrée de journal"}
        >
          <span className="mr-1">{sharedNoteSource === "checkin" ? "💬" : "📓"}</span>
          {sharedNote}
        </p>
      )}

      {alerts.length > 0 && <p className="mb-3 text-xs text-gold-light">⚠ {alerts.join(" · ")}</p>}

      <Link
        href={`/coach/athletes/${athleteId}/new-workout`}
        className="mt-auto rounded-full border border-line px-3 py-1.5 text-center text-xs font-semibold text-moss-dark hover:border-moss"
      >
        + Programmer une séance
      </Link>
    </div>
  );
}

export default async function CoachDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ upgraded?: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "coach") redirect("/athlete");

  const { upgraded } = await searchParams;
  const today = todayISO();

  const [links, reminders, planStatus, deskNotes, teams, exhaustedAll] = await Promise.all([
    getAthletesForCoach(user.id),
    getCoachReminders(user.id),
    getCoachPlanStatus(user.id),
    getCoachDeskNotes(user.id),
    getTeamsForCoach(user.id),
    exhaustedAthletesForCoach(user.id),
  ]);
  // Athlètes dont l'essai est déjà épuisé avec un autre compte coach (cf.
  // src/lib/access.ts) : leur app reste suspendue tant que ce coach n'est pas abonné.
  const exhausted = planStatus.isPro ? [] : exhaustedAll;
  const activeAthletes = links.filter((l) => l.status === "active" && l.athlete_id);
  // Invitations envoyées mais pas encore acceptées — sinon le coach n'a aucun
  // moyen de savoir qu'elles sont en attente, ni de les annuler.
  const pendingInvites = links.filter((l) => l.status === "pending");
  const pendingList: PendingInvite[] = pendingInvites.map((l) => ({
    id: l.link_id,
    email: l.invite_email,
    firstName: l.invite_first_name ?? null,
    token: l.invite_token,
    sentAt: l.invite_sent_at ?? null,
    createdAt: l.created_at ?? null,
  }));
  const emailReady = isEmailConfigured();

  // Tout l'effectif chargé en une poignée de requêtes plutôt que huit par
  // athlète : à 30 athlètes, l'ancienne version faisait 240 allers-retours.
  const acwrFrom = new Date();
  acwrFrom.setDate(acwrFrom.getDate() - 27);
  const recentFrom = new Date();
  recentFrom.setDate(recentFrom.getDate() - 13);
  const recentFromISO = toISODate(recentFrom);

  const batch = await loadDashboardBatch(
    user.id,
    activeAthletes.map((l) => l.athlete_id as string),
    today,
    toISODate(acwrFrom),
    recentFromISO
  );

  const rows = activeAthletes.map((l) => {
    const athleteId = l.athlete_id as string;
    const checkin = batch.checkinByAthlete.get(athleteId);
    const isToday = checkin?.check_date === today;
    return {
      athleteId,
      link: l,
      todayWorkouts: batch.workoutsByAthlete.get(athleteId) ?? [],
      score: checkin && isToday ? computeGlobalScore(checkin) : null,
      checkinNote: isToday ? checkin?.notes ?? null : null,
      journalNote: batch.journalByAthlete.get(athleteId) ?? null,
      signals: computeRosterSignals({
        allWorkouts: batch.lastWorkoutsByAthlete.get(athleteId) ?? [],
        acwrWorkouts: batch.acwrWorkoutsByAthlete.get(athleteId) ?? [],
        imports: batch.importsByAthlete.get(athleteId) ?? [],
        lastCheckinDate: checkin?.check_date ?? null,
        today,
        recentFromISO,
      }),
      unread: batch.unreadByAthlete.get(athleteId) ?? 0,
    };
  });

  // Les athlètes qui demandent attention remontent en tête — le coach n'a pas
  // à parcourir toute la liste pour trouver ce qui ne va pas.
  rows.sort((a, b) => signalScore(b.signals) - signalScore(a.signals));

  const needsAttention = (r: (typeof rows)[number]) =>
    signalScore(r.signals) > 0 || r.unread > 0 || (r.score !== null && r.score < 5);

  const visible = rows;

  const attentionCount = rows.filter(needsAttention).length;

  return (
    <div className="flex min-h-screen bg-paper">
      <CoachSidebar user={user} activeHref="/coach/dashboard" />
      <div className="min-w-0 flex-1">
        <div className="lg:hidden">
          <Nav user={user} />
        </div>
        <main className="mx-auto max-w-5xl px-4 sm:px-6 py-8">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
            <h1 className="font-display text-3xl text-ink">Mes athlètes</h1>
            {activeAthletes.length > 0 && <InviteButton key={planStatus.isPro ? "pro" : "free"} pending={pendingList} emailReady={emailReady} coachCode={coachCodeFor(user.id)} />}
          </div>
          <p className={planStatus.plan === "pro" ? "mb-6 text-slate" : "mb-1 text-slate"}>
            {activeAthletes.length} athlète{activeAthletes.length > 1 ? "s" : ""} suivi{activeAthletes.length > 1 ? "s" : ""}
            {" · "}
            {new Date(`${today}T00:00:00`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}
            {attentionCount > 0 && (
              <>
                {" · "}
                <span className="font-medium text-gold-light">
                  {attentionCount} à surveiller
                </span>
              </>
            )}
          </p>
          {upgraded === "1" && (
            <p
              className={`mb-4 rounded-2xl px-4 py-3 text-sm font-medium ${
                planStatus.plan === "pro" ? "bg-moss/10 text-moss-dark" : "bg-paper-dim text-ink-soft"
              }`}
            >
              {planStatus.plan === "pro"
                ? "Bienvenue au plan Pro ! Athlètes illimités dès maintenant."
                : "Paiement reçu, confirmation en cours — rechargez la page dans quelques secondes si le plan Pro n'apparaît pas encore."}
            </p>
          )}
          {planStatus.plan === "pro" && isStripeConfigured() && (
            <form action={createBillingPortalSessionAction} className="mb-6">
              <button type="submit" className="text-xs font-medium text-slate hover:text-ink hover:underline">
                Gérer mon abonnement
              </button>
            </form>
          )}
          {!planStatus.isPro && (
            <div className="mb-6 flex flex-wrap items-center gap-3">
              <p className="text-xs text-slate">
                {planStatus.trialEndsAt && (
                  <>
                    Essai gratuit — encore {planStatus.trialDaysLeft} jour{(planStatus.trialDaysLeft ?? 0) > 1 ? "s" : ""}, jusqu&apos;au{" "}
                    {formatTrialDate(planStatus.trialEndsAt)}.{" "}
                  </>
                )}
                <Link href="/tarifs" className="font-semibold text-moss-dark hover:underline">
                  Passer au plan Pro
                </Link>
              </p>
            </div>
          )}

          {exhausted.length > 0 && (
            <div className="mb-6 rounded-2xl border border-[#e8896a]/40 bg-[#e8896a]/10 px-4 py-3 text-sm text-ink">
              <p className="font-medium">
                {exhausted.map((a) => `${a.first_name} ${a.last_name}`.trim()).join(", ")}{" "}
                {exhausted.length > 1 ? "ont" : "a"} déjà profité de la période d&apos;essai avec un autre compte coach.
              </p>
              <p className="mt-1 text-slate">
                {exhausted.length > 1 ? "Leur app reste suspendue" : "Son app reste suspendue"} jusqu&apos;à ton abonnement.{" "}
                <Link href="/tarifs" className="font-semibold text-moss-dark hover:underline">
                  Passer au plan Pro
                </Link>
              </p>
            </div>
          )}

          {activeAthletes.length === 0 ? (
            /* Premier lancement : le formulaire d'invitation directement, plutôt
               qu'un message renvoyant vers une page à trouver. */
            <Card className="rounded-3xl">
              <h2 className="mb-1 font-display text-xl text-ink">Invitez votre premier athlète</h2>
              <p className="mb-4 text-sm text-slate">
                Générez un lien d&apos;invitation et transmettez-le. Dès qu&apos;il crée son compte, vous pourrez lui
                programmer des séances et suivre sa forme au jour le jour.
              </p>
              <InviteForm key={planStatus.isPro ? "pro" : "free"} pending={pendingList} emailReady={emailReady} coachCode={coachCodeFor(user.id)} />
              {TEAMS_ENABLED && <p className="mt-3 text-xs text-slate">
                Un sport collectif à suivre ?{" "}
                <Link href="/coach/equipes" className="font-medium text-moss-dark hover:underline">
                  Créez une équipe
                </Link>{" "}
                pour visualiser tout l&apos;effectif sur un terrain.
              </p>}
            </Card>
          ) : (
            <>
              <div className="mb-4">
                <CoachDesk
                  tasks={reminders}
                  notes={deskNotes}
                  today={today}
                  targets={[
                    { value: "club", label: "Club" },
                    ...(TEAMS_ENABLED ? teams : []).map((t) => ({ value: `team:${t.id}`, label: `Équipe · ${t.name}` })),
                    ...activeAthletes.map((a) => ({ value: `athlete:${a.athlete_id}`, label: `Athlète · ${a.first_name}` })),
                  ]}
                />
              </div>

              {visible.length === 0 ? (
                <Card className="rounded-3xl">
                  <p className="text-sm text-slate">Aucun athlète ne correspond à ce filtre.</p>
                </Card>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {visible.map((r) => (
                    <AthleteCard key={r.athleteId} {...r} today={today} />
                  ))}
                </div>
              )}

            </>
          )}
        </main>
      </div>
    </div>
  );
}
