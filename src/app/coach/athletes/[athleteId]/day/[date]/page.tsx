import { AddEventButton, EventRow } from "@/components/calendar-events";
import { unavailabilityReason } from "@/lib/availability-kinds";
import { AutoRefresh } from "@/components/auto-refresh";
import { getCalendarEvents } from "@/lib/calendar-events";
import { redirect, notFound } from "next/navigation";
import Link from "next/link";
import { getCurrentUser, isCoachLinkedToAthlete, findUserById } from "@/lib/auth";
import {
  getWorkoutsForAthlete,
  getImportedActivitiesForRange,
  getAvailabilityBlocksForRange,
  getLatestMeasurements,
} from "@/lib/queries";
import { Nav } from "@/components/nav";
import { CoachSidebar } from "@/components/coach-sidebar";
import { Card, StatusBadge, sportLabel } from "@/components/ui";
import { mtbLabel } from "@/lib/mtb";
import { RouteMap } from "@/components/route-map";
import { TIME_OF_DAY_ORDER, TIME_OF_DAY_LABELS, TIME_OF_DAY_HINTS, groupByTimeOfDay, formatPreciseTime } from "@/lib/time-of-day";
import { AVAILABILITY_SLOT_LABELS } from "@/lib/time-of-day";
import { classifyHr } from "@/lib/hr-zones";
import { todayISO } from "@/lib/dates";
import { CoachAddEntryButton, CoachDeleteEntryButton } from "../../coach-add-entry";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE_LABELS: Record<string, string> = { manual: "saisie manuelle", garmin: "Garmin Connect", strava: "Strava" };

interface CalendarEntry {
  id: string;
  time: string | null;
  title: string;
  subtitle: string;
  color: string;
  href?: string;
  status?: string;
  validated?: boolean;
  date?: string;
  routePoints?: string | null;
  // Activité saisie par ce coach : supprimable par lui, et signalée comme telle.
  coachEntryId?: string;
}

// Vue jour côté coach — miroir de la vue jour de l'athlète. Les données saisies
// par l'athlète restent en lecture seule (sa main à lui) ; le coach peut en
// revanche ajouter pour son compte une séance faite, une séance à faire ou une
// indisponibilité, et supprimer ce que lui-même a saisi.
export default async function CoachAthleteDayPage({ params }: { params: Promise<{ athleteId: string; date: string }> }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "coach") redirect("/athlete");

  const { athleteId, date } = await params;
  if (!DATE_RE.test(date)) notFound();
  if (!(await isCoachLinkedToAthlete(user.id, athleteId))) notFound();

  const athlete = await findUserById(athleteId);
  if (!athlete) notFound();

  const [workouts, imports, blocks, latest, events] = await Promise.all([
    getWorkoutsForAthlete(athleteId, date, date),
    getImportedActivitiesForRange(athleteId, date, date),
    getAvailabilityBlocksForRange(athleteId, date, date),
    getLatestMeasurements(athleteId),
    getCalendarEvents([athleteId], date, date, user.id),
  ]);
  const today = todayISO();
  const isToday = date === today;
  const hrZone = (avgHr: number | null) =>
    avgHr && latest.fc_repos && latest.fc_max ? classifyHr(avgHr, latest.fc_repos.value, latest.fc_max.value) : null;

  const entries: CalendarEntry[] = [
    ...workouts.map((w) => ({
      id: `w-${w.id}`,
      time: w.time,
      title: w.title,
      subtitle: `${sportLabel(w.sport)}${w.duration_minutes ? ` · ${w.duration_minutes} min` : ""} · séance prévue${
        w.coach_first_name ? ` · programmée par ${w.coach_first_name}` : ""
      }`,
      color: w.color,
      href: `/workouts/${w.id}`,
      status: w.status,
      validated: !!w.coach_validated_at,
      date: w.date,
    })),
    ...imports.map((a) => {
      const zone = hrZone(a.avg_hr);
      return {
        id: `i-${a.id}`,
        time: a.activity_time,
        title: mtbLabel(a.discipline) ?? sportLabel(a.sport),
        subtitle: `${a.duration_minutes ? `${a.duration_minutes} min · ` : ""}${a.distance_km ? `${a.distance_km} km · ` : ""}${
          a.avg_hr ? `FC moy. ${a.avg_hr}${zone ? ` (Z${zone.zone})` : ""} · ` : ""
        }${a.created_by ? (a.created_by === user.id ? "renseignée par vous" : "renseignée par un coach") : SOURCE_LABELS[a.source] || a.source}`,
        color: "#7C5C46",
        routePoints: a.route_points,
        coachEntryId: a.created_by === user.id ? a.id : undefined,
      };
    }),
  ];

  const { byPhase, unscheduled } = groupByTimeOfDay(entries, (e) => e.time);
  const fullDayBlocks = blocks.filter((b) => b.time_of_day === "full_day");
  const blocksByPhase: Record<string, typeof blocks> = { morning: [], midday: [], afternoon: [], evening: [] };
  for (const b of blocks) {
    if (b.time_of_day !== "full_day") blocksByPhase[b.time_of_day].push(b);
  }

  function AvailabilityBrick({ b }: { b: (typeof blocks)[number] }) {
    return (
      <div className="flex items-center gap-3 rounded-md bg-ink p-4 text-sm text-white">
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0">
          <rect x="4" y="9" width="12" height="8" rx="1.5" />
          <path d="M7 9V6a3 3 0 016 0v3" />
        </svg>
        <span className="min-w-0">
          <b className="font-semibold">{AVAILABILITY_SLOT_LABELS[b.time_of_day]} — indisponible</b>
          {unavailabilityReason(b.kind, b.reason) && <span className="text-white/70"> — {unavailabilityReason(b.kind, b.reason)}</span>}
          {b.created_by === user!.id && <span className="text-white/50"> · renseignée par vous</span>}
          {b.notes && <span className="mt-0.5 block whitespace-pre-line text-[12.5px] font-normal text-white/75">{b.notes}</span>}
        </span>
        {b.created_by === user!.id && (
          <span className="ml-auto">
            <CoachDeleteEntryButton kind="availability" id={b.id} dark />
          </span>
        )}
      </div>
    );
  }

  const formattedDate = new Date(`${date}T00:00:00`).toLocaleDateString("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  function EntryCard({ e }: { e: CalendarEntry }) {
    const content = (
      <div
        className={`rounded-md border border-line bg-white p-4 text-sm ${e.href ? "hover:border-moss" : ""}`}
        style={{ borderLeftColor: e.color, borderLeftWidth: 3 }}
      >
        <div className="flex items-center justify-between gap-2">
          <p className="font-medium text-ink">{e.title}</p>
          {e.status && <StatusBadge status={e.status} validated={e.validated} date={e.date} today={todayISO()} />}
          {e.coachEntryId && <CoachDeleteEntryButton kind="activity" id={e.coachEntryId} />}
        </div>
        <p className="mt-1 text-slate">
          {formatPreciseTime(e.time) ? `${formatPreciseTime(e.time)} · ` : ""}
          {e.subtitle}
        </p>
        {e.routePoints && (
          <div className="mt-3">
            <RouteMap points={JSON.parse(e.routePoints)} />
          </div>
        )}
      </div>
    );
    return e.href ? (
      <Link key={e.id} href={e.href}>
        {content}
      </Link>
    ) : (
      <div key={e.id}>{content}</div>
    );
  }

  return (
    <div className="flex min-h-screen bg-paper">
      <CoachSidebar user={user} />
      <div className="min-w-0 flex-1">
        <div className="lg:hidden">
          <Nav user={user} />
        </div>
      <AutoRefresh />
      <main className="mx-auto max-w-3xl px-4 sm:px-6 py-10">
        <Link href={`/coach/athletes/${athleteId}`} className="mb-4 inline-block text-sm text-moss-dark hover:underline">
          ← Retour à {athlete.first_name}
        </Link>
        <h1 className="mb-1 font-display text-3xl text-ink first-letter:uppercase">{formattedDate}</h1>
        {isToday && <p className="mb-6 text-sm text-moss-dark">Aujourd&apos;hui</p>}
        {!isToday && <div className="mb-6" />}

        <section className="mb-8">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="font-display text-xl text-ink">Événements</h2>
            <AddEventButton athleteId={athleteId} defaultDate={date} label="Ajouter" />
          </div>
          {events.length ? (
            <div className="flex flex-col gap-2">
              {events.map((e) => (
                <EventRow key={e.id} event={e} you="vous" athleteId={athleteId} />
              ))}
            </div>
          ) : (
            <p className="text-sm text-slate">Compétition, stage, rendez-vous… {athlete.first_name} voit ce que vous ajoutez ici.</p>
          )}
        </section>

        <section>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-xl text-ink">Séances &amp; activités</h2>
            <CoachAddEntryButton athleteId={athleteId} athleteFirstName={athlete.first_name} defaultDate={date} today={today} />
          </div>

          {entries.length === 0 && blocks.length === 0 ? (
            <Card>
              <p className="text-sm text-slate">Rien de prévu ni d&apos;enregistré ce jour-là.</p>
            </Card>
          ) : (
            <div className="flex flex-col gap-5">
              {fullDayBlocks.length > 0 && (
                <div className="flex flex-col gap-2">
                  {fullDayBlocks.map((b) => (
                    <AvailabilityBrick key={b.id} b={b} />
                  ))}
                </div>
              )}

              {TIME_OF_DAY_ORDER.map((phase) =>
                byPhase[phase].length > 0 || blocksByPhase[phase].length > 0 ? (
                  <div key={phase}>
                    <div className="mb-2 flex items-baseline gap-2">
                      <h3 className="font-display text-base text-ink">{TIME_OF_DAY_LABELS[phase]}</h3>
                      <span className="text-xs text-slate">{TIME_OF_DAY_HINTS[phase]}</span>
                    </div>
                    <div className="flex flex-col gap-2">
                      {blocksByPhase[phase].map((b) => (
                        <AvailabilityBrick key={b.id} b={b} />
                      ))}
                      {byPhase[phase].map((e) => (
                        <EntryCard key={e.id} e={e} />
                      ))}
                    </div>
                  </div>
                ) : null
              )}

              {unscheduled.length > 0 && (
                <div>
                  <h3 className="mb-2 font-display text-base text-ink">Sans horaire</h3>
                  <div className="flex flex-col gap-2">
                    {unscheduled.map((e) => (
                      <EntryCard key={e.id} e={e} />
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </main>
      </div>
    </div>
  );
}
