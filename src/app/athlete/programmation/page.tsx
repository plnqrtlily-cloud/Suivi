import { mtbLabel } from "@/lib/mtb";
import { countsAsDone, countsInWeek } from "@/lib/session-status";
import { unavailabilityReason } from "@/lib/availability-kinds";
import { parsePlan } from "@/lib/discipline";
import { sportTone } from "@/lib/palette";
import { LongPressMove, MoveProvider } from "@/components/long-press-move";
import { ActivityMenu, AvailabilityMenu } from "@/components/entry-menus";
import { redirect } from "next/navigation";
import Link from "next/link";
import { getCurrentUser } from "@/lib/auth";
import {
  getWorkoutsForAthlete,
  getFlexWorkouts,
  getImportedActivitiesForRange,
  getAvailabilityBlocksForRange,
  getTrainingPeriodsForRange,
  getUserGender,
  type AvailabilityBlock,
  type ImportedActivity,
  type Workout,
} from "@/lib/queries";
import { getWeekDates, getMonthGrid, monthLabel, todayISO, toISODate } from "@/lib/dates";
import { AVAILABILITY_SLOT_LABELS, resolveTimeForSort, formatWorkoutTime } from "@/lib/time-of-day";
import { Nav } from "@/components/nav";
import { sportLabel } from "@/components/ui";
import { CalendarAddButton } from "./calendar-add-button";
import { ContinuousScroll } from "@/components/continuous-scroll";
import { EventRow } from "@/components/calendar-events";
import { AutoRefresh } from "@/components/auto-refresh";
import { PlaceTray, type DayInfo, type FlexItem } from "@/components/place-tray";
import { sportLabelPlain } from "@/lib/sport-labels";
import { getCalendarEvents } from "@/lib/calendar-events";
import { eventKind, eventsOn, type CalendarEventView } from "@/lib/calendar-event-kinds";
import { Chip, SportIcon, durationLabel, isGoal, statusKey } from "../athlete-ui";
import { flexRange, inWeekTray } from "@/lib/flex-range";

const DAY_SHORT = ["lun", "mar", "mer", "jeu", "ven", "sam", "dim"];
const PET = "#1b4b4f";

function frRange(a: string, b: string) {
  const da = new Date(`${a}T00:00:00`);
  const db = new Date(`${b}T00:00:00`);
  const m = (d: Date) => d.toLocaleDateString("fr-FR", { month: "long" });
  return da.getMonth() === db.getMonth() ? `${da.getDate()} – ${db.getDate()} ${m(db)}` : `${da.getDate()} ${m(da)} – ${db.getDate()} ${m(db)}`;
}

function sortByTime<T>(items: T[], time: (t: T) => string | null) {
  return [...items].sort((x, y) => resolveTimeForSort(time(x)).localeCompare(resolveTimeForSort(time(y))));
}

// Une ligne de calendrier : icône du sport, titre, moment · durée · qui l'a
// ajoutée, statut à droite ; crayon et croix sur ce que l'athlète a ajouté.
function CalItem({
  icon,
  iconColor,
  iconBg,
  title,
  sub,
  chip,
  href,
  actions,
  muted = false,
}: {
  icon: React.ReactNode;
  iconColor: string;
  /** Fond teinté de l'icône (couleur du sport). */
  iconBg?: string;
  title: string;
  sub: string;
  chip?: React.ReactNode;
  href?: string;
  actions?: React.ReactNode;
  muted?: boolean;
}) {
  const inner = (
    <>
      <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-[9px]" style={{ color: iconColor, background: iconBg ?? "#eceeed" }}>
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <b className="truncate text-[14.5px] font-semibold text-ink">{title}</b>
        <span className="truncate text-xs text-slate">{sub}</span>
      </span>
    </>
  );
  return (
    <div className={`flex items-center gap-2.5 rounded-xl px-3 py-2.5 ${muted ? "bg-[#f2f4f3]" : "bg-white"}`}>
      {href ? (
        <Link href={href} className="flex min-w-0 flex-1 items-center gap-2.5">
          {inner}
        </Link>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2.5">{inner}</div>
      )}
      {chip}
      {actions}
    </div>
  );
}

function DayItems({
  date,
  today,
  workouts,
  imports,
  blocks,
  events,
  muted = false,
}: {
  date: string;
  today: string;
  workouts: Workout[];
  imports: ImportedActivity[];
  blocks: AvailabilityBlock[];
  events: CalendarEventView[];
  muted?: boolean;
}) {
  const ws = sortByTime(
    workouts.filter((w) => w.date === date),
    (w) => w.time
  );
  const ims = sortByTime(
    imports.filter((a) => a.activity_date === date),
    (a) => a.activity_time
  );
  const bs = blocks.filter((b) => b.date === date);
  return (
    <>
      {eventsOn(events, date).map((e) => (
        <LongPressMove key={e.id} item={{ kind: "event", id: e.id, title: e.title, date: e.startDate }}>
          <EventRow event={e} you="toi" />
        </LongPressMove>
      ))}
      {bs.map((b) => (
        <LongPressMove key={b.id} item={{ kind: "availability", id: b.id, title: "Indisponible", date: b.date }}>
        <div className="flex items-center gap-2 rounded-xl bg-ink px-3 py-2.5 text-[13px] text-white">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0">
            <rect x="4.5" y="9" width="11" height="8" rx="1.5" />
            <path d="M7 9V6.5a3 3 0 016 0V9" />
          </svg>
          <span className="min-w-0 flex-1">
            <b className="font-semibold">Indisponible · {AVAILABILITY_SLOT_LABELS[b.time_of_day].toLowerCase()}</b>
            {unavailabilityReason(b.kind, b.reason) && <span className="text-white/70"> — {unavailabilityReason(b.kind, b.reason)}</span>}
            <span className="text-white/50"> · {b.created_by ? "par ton coach" : "par toi"}</span>
            {b.notes && <span className="mt-0.5 block whitespace-pre-line text-[12.5px] font-normal text-white/75">{b.notes}</span>}
          </span>
          <span className="flex flex-shrink-0 items-center gap-3.5">
            <AvailabilityMenu block={b} />
          </span>
        </div>
        </LongPressMove>
      ))}
      {ws.map((w) =>
        isGoal(w) ? (
          <LongPressMove key={w.id} item={{ kind: "workout", id: w.id, title: w.title, date: w.date }}>
          <CalItem
            muted={muted}
            icon={<SportIcon sport={w.sport} size={17} />}
            iconColor="#a8751c"
            iconBg="#f8f0de"
            title={w.title}
            sub={w.category === "evenement" ? "Événement" : "Objectif"}
            href={`/workouts/${w.id}`}
            chip={
              <span className="whitespace-nowrap rounded-full bg-[#fbf3dc] px-2.5 py-0.5 text-xs font-semibold text-[#8a6d12]">
                Objectif{w.priority ? ` ${w.priority}` : ""}
              </span>
            }
          />
          </LongPressMove>
        ) : (
          <LongPressMove key={w.id} item={{ kind: "workout", id: w.id, title: w.title, date: w.date }}>
          <CalItem
            muted={muted}
            icon={<SportIcon sport={w.sport} size={17} />}
            iconColor={sportTone(w.sport, parsePlan(w.plan_json)?.discipline).color}
            iconBg={sportTone(w.sport, parsePlan(w.plan_json)?.discipline).tint}
            title={w.title}
            sub={[formatWorkoutTime(w.time), durationLabel(w.duration_minutes), w.created_by === w.athlete_id ? "par toi" : `par ${w.coach_first_name ?? "ton coach"}`].filter(Boolean).join(" · ")}
            href={`/workouts/${w.id}`}
            chip={<Chip k={statusKey(w, today)} />}
          />
          </LongPressMove>
        )
      )}
      {ims.map((a) => (
        <LongPressMove key={a.id} item={{ kind: "activity", id: a.id, title: mtbLabel(a.discipline) ?? sportLabel(a.sport), date: a.activity_date }}>
        <CalItem
          muted={muted}
          icon={<SportIcon sport={a.sport} size={17} />}
          iconColor={sportTone(a.sport, a.discipline).color}
          iconBg={sportTone(a.sport, a.discipline).tint}
          title={mtbLabel(a.discipline) ?? sportLabel(a.sport)}
          sub={[a.activity_time, durationLabel(a.duration_minutes), a.distance_km ? `${String(a.distance_km).replace(".", ",")} km` : null, a.elevation_gain_m ? `D+ ${a.elevation_gain_m} m` : null, a.created_by ? "par ton coach" : "par toi"]
            .filter(Boolean)
            .join(" · ")}
          href={`/athlete/day/${date}`}
          chip={<Chip k="hors" />}
          actions={
            <span className="flex flex-shrink-0 items-center gap-3.5 pl-1 text-slate">
              <ActivityMenu activity={a} />
            </span>
          }
        />
        </LongPressMove>
      ))}
    </>
  );
}

// Version compacte d'une journée, dans le cadre « Organise ta semaine » :
// toucher ouvre le détail, un appui long prend l'élément pour le déplacer.
function CompactDayItems({
  date,
  today,
  workouts,
  imports,
  blocks,
  events,
}: {
  date: string;
  today: string;
  workouts: Workout[];
  imports: ImportedActivity[];
  blocks: AvailabilityBlock[];
  events: CalendarEventView[];
}) {
  const row = (key: string, href: string, color: string, tint: string, icon: React.ReactNode, title: string, sub: string | null, chip?: React.ReactNode) => (
    <Link key={key} href={href} className="flex min-w-0 items-center gap-1.5 rounded-lg border border-line bg-white px-1.5 py-1">
      <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md" style={{ background: tint, color }}>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] font-semibold leading-tight text-ink">{title}</span>
        {sub && <span className="block truncate text-[10.5px] text-slate">{sub}</span>}
      </span>
      {chip}
    </Link>
  );
  const ws = sortByTime(workouts.filter((w) => w.date === date), (w) => w.time);
  return (
    <>
      {eventsOn(events, date).map((e) => (
        <LongPressMove key={e.id} item={{ kind: "event", id: e.id, title: e.title, date: e.startDate }}>
          <EventRow event={e} you="toi" compact />
        </LongPressMove>
      ))}
      {blocks
        .filter((b) => b.date === date)
        .map((b) => (
          <LongPressMove key={b.id} item={{ kind: "availability", id: b.id, title: "Indisponible", date: b.date }}>
            <span className="block rounded-lg bg-ink px-2 py-1 text-[11.5px] font-semibold text-white">Indispo · {AVAILABILITY_SLOT_LABELS[b.time_of_day].toLowerCase()}</span>
          </LongPressMove>
        ))}
      {ws.map((w) => {
        const t = isGoal(w) ? { color: "#a8751c", tint: "#f8f0de" } : sportTone(w.sport, parsePlan(w.plan_json)?.discipline);
        return (
          <LongPressMove key={w.id} item={{ kind: "workout", id: w.id, title: w.title, date: w.date }}>
            {row(w.id, `/workouts/${w.id}`, t.color, t.tint, <SportIcon sport={w.sport} size={13} />, w.title, durationLabel(w.duration_minutes), isGoal(w) ? undefined : <Chip k={statusKey(w, today)} />)}
          </LongPressMove>
        );
      })}
      {imports
        .filter((a) => a.activity_date === date)
        .map((a) => {
          const t = sportTone(a.sport, a.discipline);
          return (
            <LongPressMove key={a.id} item={{ kind: "activity", id: a.id, title: mtbLabel(a.discipline) ?? sportLabel(a.sport), date: a.activity_date }}>
              {row(a.id, `/athlete/day/${date}`, t.color, t.tint, <SportIcon sport={a.sport} size={13} />, mtbLabel(a.discipline) ?? sportLabel(a.sport), durationLabel(a.duration_minutes), <Chip k="hors" />)}
            </LongPressMove>
          );
        })}
    </>
  );
}

function dayMinutes(date: string, workouts: Workout[], imports: ImportedActivity[], events: CalendarEventView[] = []) {
  const w = workouts.filter((x) => x.date === date && !isGoal(x)).reduce((s, x) => s + (x.duration_minutes || 0), 0);
  const i = imports.filter((x) => x.activity_date === date).reduce((s, x) => s + (x.duration_minutes || 0), 0);
  // Entraînements ajoutés au calendrier (comptés le premier jour).
  const e = events.filter((x) => x.kind === "entrainement" && x.startDate === date).reduce((s, x) => s + (x.durationMinutes || 0), 0);
  return w + i + e;
}

export default async function ProgrammationPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; week?: string; month?: string; day?: string; from?: string; to?: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "athlete") redirect("/coach/dashboard");

  const { view, week, month, day, from, to } = await searchParams;
  const activeView = view === "month" ? "month" : "week";
  const today = todayISO();
  const isFemale = (await getUserGender(user.id)) === "female";

  return (
    <div className="min-h-screen bg-[#f2f4f3]">
      <Nav user={user} />
      <AutoRefresh />
      <MoveProvider>
      <main className="mx-auto flex max-w-xl flex-col pb-28 lg:pb-10">
        {/* En-tête fixe : les semaines/mois défilent en continu dessous. */}
        <div data-sticky-head className="sticky top-0 z-20 bg-[#f2f4f3]">
        <header className="flex flex-wrap items-end justify-between gap-3 px-5 pb-3 pt-6">
          <h1 className="text-[30px] font-bold leading-tight tracking-tight text-ink">Calendrier</h1>
          <CalendarAddButton defaultDate={today} isFemale={isFemale} />
        </header>
        <div className="px-4 pb-3">
          <div className="flex gap-1 rounded-xl bg-[#e3e8e6] p-[3px]">
            {[
              ["week", "Semaine"],
              ["month", "Mois"],
            ].map(([v, l]) => (
              <Link
                key={v}
                href={`/athlete/programmation?view=${v}`}
                className={`flex-1 rounded-[10px] py-2 text-center text-sm font-bold ${activeView === v ? "bg-white text-ink shadow-sm" : "text-slate"}`}
              >
                {l}
              </Link>
            ))}
          </div>
        </div>
        </div>
        {activeView === "week" ? (
          <WeekView athleteId={user.id} offset={Number.isFinite(Number(week)) ? Number(week || 0) : 0} fromParam={from} toParam={to} today={today} />
        ) : (
          <MonthView athleteId={user.id} monthParam={month} dayParam={day} fromParam={from} toParam={to} today={today} />
        )}
      </main>
      </MoveProvider>
    </div>
  );
}

// Les semaines s'enchaînent en défilement continu, chaque jour sur une ligne ;
// la plage (from/to, en semaines par rapport à aujourd'hui) s'étend toute seule
// en approchant du haut ou du bas.
async function WeekView({ athleteId, offset, fromParam, toParam, today }: { athleteId: string; offset: number; fromParam?: string; toParam?: string; today: string }) {
  // Une seule semaine à la fois (focus), avec flèches pour changer de semaine.
  void fromParam;
  void toParam;
  const lo = offset;
  const hi = offset;
  const weeks = Array.from({ length: hi - lo + 1 }, (_, i) => getWeekDates(lo + i));
  const from = weeks[0][0];
  const to = weeks[weeks.length - 1][6];
  const [workouts, imports, blocks, periods, events, flex] = await Promise.all([
    getWorkoutsForAthlete(athleteId, from, to),
    getImportedActivitiesForRange(athleteId, from, to),
    getAvailabilityBlocksForRange(athleteId, from, to),
    getTrainingPeriodsForRange(athleteId, from, to),
    getCalendarEvents([athleteId], from, to, athleteId),
    getFlexWorkouts(athleteId, weeks[0][0], weeks[weeks.length - 1][0]),
  ]);
  // Séances « à placer » de chaque semaine, et l'occupation de chaque jour
  // pour aider à choisir (autres séances, indisponibilités).
  const flexByWeek = (monday: string): FlexItem[] =>
    flex
      .filter((w) => inWeekTray(w, monday))
      .map((w) => ({
        id: w.id,
        title: w.title,
        sportLabel: sportLabelPlain(w.sport),
        sport: w.sport,
        discipline: parsePlan(w.plan_json)?.discipline ?? null,
        durationMinutes: w.duration_minutes ?? null,
        color: w.color || PET,
        date: w.flex_placed ? w.date : null,
        movable: true,
        ...flexRange(w)!,
      }));
  const dayInfo = (dates: string[]): Record<string, DayInfo> =>
    Object.fromEntries(
      dates.map((d) => [
        d,
        {
          busy: workouts.filter((w) => w.date === d && !w.flex_week).length + imports.filter((a) => a.activity_date === d).length + eventsOn(events, d).length,
          unavailable: blocks.some((b) => b.date === d),
        },
      ])
    );

  const weekHref = (n: number) => `/athlete/programmation?view=week&week=${n}`;
  const arrow = "flex h-9 w-9 items-center justify-center rounded-full border border-line bg-white text-lg text-ink hover:border-moss";
  return (
    <div className="flex flex-col gap-2 px-4">
      <div>
      {weeks.map((dates) => {
        // Toutes les séances d'entraînement de la semaine, quelle que soit la
        // façon dont elles ont été mises : programmées, à placer, ajoutées au calendrier.
        // Faites = retour validé par le coach ; une séance ajoutée à une date
        // passée ne compte qu'une fois validée.
        const planned =
          workouts.filter((w) => dates.includes(w.date) && !isGoal(w) && countsInWeek(w, today)).reduce((s, w) => s + (w.duration_minutes || 0), 0) +
          events.filter((e) => e.kind === "entrainement" && dates.includes(e.startDate)).reduce((s, e) => s + (e.durationMinutes || 0), 0);
        const done =
          workouts
            .filter((w) => dates.includes(w.date) && !isGoal(w) && countsAsDone(w))
            .reduce((s, w) => s + (w.actual_duration_minutes || w.duration_minutes || 0), 0) +
          imports.filter((a) => dates.includes(a.activity_date)).reduce((s, a) => s + (a.duration_minutes || 0), 0);
        const mid = dates[3];
        const period =
          periods.find((p) => p.level === "cycle" && p.start_date <= mid && p.end_date >= mid) ??
          periods.find((p) => p.level === "bloc" && p.start_date <= mid && p.end_date >= mid);
        const summary = [period?.name, planned || done ? `${durationLabel(done) ?? "0 min"} faites sur ${durationLabel(planned) ?? "0 min"}` : null]
          .filter(Boolean)
          .join(" · ");
        return (
          <section key={dates[0]} id={`w-${dates[0]}`} data-page className="flex flex-col gap-2.5 pb-3">
            <div className="flex items-center gap-2 px-1 pt-1">
              <Link href={weekHref(offset - 1)} aria-label="Semaine précédente" className={arrow}>‹</Link>
              <div className="min-w-0 flex-1 text-center">
                <b className="block text-[16px] text-ink">{frRange(dates[0], dates[6])}</b>
                {summary && <span className="block text-[12.5px] text-slate">{summary}</span>}
                {offset !== 0 && (
                  <Link href={weekHref(0)} className="text-[12.5px] font-semibold text-moss-dark underline-offset-2 hover:underline">
                    Revenir à cette semaine
                  </Link>
                )}
              </div>
              <Link href={weekHref(offset + 1)} aria-label="Semaine suivante" className={arrow}>›</Link>
            </div>
            {/* Semaine avec des séances à placer : le cadre « Organise ta
                semaine » tient lieu de vue de la semaine (pas de doublon). */}
            {flexByWeek(dates[0]).length > 0 ? (
              <PlaceTray
                dates={dates}
                today={today}
                items={flexByWeek(dates[0])}
                days={dayInfo(dates)}
                dayExtras={Object.fromEntries(
                  dates.map((d) => [d, <CompactDayItems key={d} date={d} today={today} workouts={workouts.filter((w) => !flexByWeek(dates[0]).some((f) => f.id === w.id))} imports={imports} blocks={blocks} events={events} />])
                )}
              />
            ) : dates.map((date, idx) => {
              const isToday = date === today;
              const total = dayMinutes(date, workouts, imports, events);
              const has =
                workouts.some((w) => w.date === date) ||
                imports.some((a) => a.activity_date === date) ||
                blocks.some((b) => b.date === date) ||
                eventsOn(events, date).length > 0;
              return (
                <div key={date} id={`day-${date}`} data-move-date={date} className={`flex gap-3 rounded-xl ${date < today ? "opacity-80" : ""}`}>
                  <Link href={`/athlete/day/${date}`} className="flex w-10 flex-shrink-0 flex-col items-center gap-0.5 pt-1">
                    <span className="text-[11px] font-bold uppercase text-slate">{DAY_SHORT[idx]}</span>
                    <span
                      className={`flex h-8 w-8 items-center justify-center rounded-full text-[15px] font-bold ${isToday ? "bg-[#1b4b4f] text-white" : "text-ink"}`}
                    >
                      {Number(date.slice(8, 10))}
                    </span>
                  </Link>
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5 border-b border-paper-dim pb-3">
                    <div className="flex min-h-1 justify-end">{total > 0 && <span className="text-xs font-semibold text-slate">{durationLabel(total)}</span>}</div>
                    {has ? (
                      <DayItems date={date} today={today} workouts={workouts} imports={imports} blocks={blocks} events={events} />
                    ) : (
                      <span className="py-1.5 text-[13px] text-slate">Repos</span>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
      </div>
    </div>
  );
}

const DOT = { planned: PET, done: "#8a5a44", missed: "#e8896a", goal: "#c9a227", block: "#182220" };

function addMonths(key: string, n: number) {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function monthGrid42(key: string) {
  const [y, m] = key.split("-").map(Number);
  const grid = getMonthGrid(y, m);
  while (grid.length < 42) {
    const last = new Date(`${grid[grid.length - 1].date}T00:00:00`);
    last.setDate(last.getDate() + 1);
    grid.push({ date: toISODate(last), day: last.getDate(), inMonth: false });
  }
  return grid;
}
const MONTH_RE = /^\d{4}-\d{2}$/;

// Les mois s'enchaînent en défilement continu (même grille qu'avant pour
// chacun) ; le détail du jour choisi s'affiche sous son mois.
async function MonthView({
  athleteId,
  monthParam,
  dayParam,
  fromParam,
  toParam,
  today,
}: {
  athleteId: string;
  monthParam?: string;
  dayParam?: string;
  fromParam?: string;
  toParam?: string;
  today: string;
}) {
  const anchor = monthParam && MONTH_RE.test(monthParam) ? monthParam : today.slice(0, 7);
  let lo = fromParam && MONTH_RE.test(fromParam) ? fromParam : addMonths(anchor, -2);
  let hi = toParam && MONTH_RE.test(toParam) ? toParam : addMonths(anchor, 3);
  if (lo > anchor) lo = anchor;
  if (hi < anchor) hi = anchor;
  const months: string[] = [];
  for (let k = lo; k <= hi && months.length < 60; k = addMonths(k, 1)) months.push(k);
  const grids = months.map((k) => ({ key: k, grid: monthGrid42(k) }));

  const inRange = (d: string) => months.includes(d.slice(0, 7));
  const selected = dayParam && /^\d{4}-\d{2}-\d{2}$/.test(dayParam) && inRange(dayParam) ? dayParam : inRange(today) ? today : `${anchor}-01`;

  const from = grids[0].grid[0].date;
  const to = grids[grids.length - 1].grid[41].date;
  const [workouts, imports, blocks, events] = await Promise.all([
    getWorkoutsForAthlete(athleteId, from, to),
    getImportedActivitiesForRange(athleteId, from, to),
    getAvailabilityBlocksForRange(athleteId, from, to),
    getCalendarEvents([athleteId], from, to, athleteId),
  ]);

  // Les événements sont marqués d'un petit trait (et non d'un point) pour ne
  // pas se confondre avec les séances.
  const dashes = (date: string) => eventsOn(events, date).slice(0, 2).map((e) => eventKind(e.kind).color);
  const dots = (date: string) => {
    const out: string[] = [];
    for (const w of workouts.filter((x) => x.date === date)) {
      if (isGoal(w)) out.push(DOT.goal);
      else out.push(statusKey(w, today) === "not_done" || statusKey(w, today) === "noreturn" ? DOT.missed : DOT.planned);
    }
    for (let i = 0; i < imports.filter((a) => a.activity_date === date).length; i++) out.push(DOT.done);
    if (blocks.some((b) => b.date === date)) out.push(DOT.block);
    return out.slice(0, 4);
  };
  const base = `/athlete/programmation?view=month&from=${lo}&to=${hi}`;
  const range = (a: string, b: string) => `/athlete/programmation?view=month&month=${anchor}&from=${a}&to=${b}${dayParam ? `&day=${dayParam}` : ""}`;
  const selDate = new Date(`${selected}T00:00:00`);
  const selTotal = dayMinutes(selected, workouts, imports, events);
  const selHas =
    workouts.some((w) => w.date === selected) ||
    imports.some((a) => a.activity_date === selected) ||
    blocks.some((b) => b.date === selected) ||
    eventsOn(events, selected).length > 0;

  return (
    <div className="flex flex-col">
      <ContinuousScroll anchorId={`m-${anchor}`} prevHref={range(addMonths(lo, -4), hi)} nextHref={range(lo, addMonths(hi, 4))} rangeKey={`${lo}:${hi}`} navKey={selected}>
        {grids.map(({ key, grid }) => {
          const [y, m] = key.split("-").map(Number);
          const hasSel = selected.slice(0, 7) === key;
          return (
            <div key={key} id={`m-${key}`} data-page className="flex flex-col">
              <div className="flex flex-col gap-2.5 px-4">
                <div className="flex items-center justify-center px-1 py-1.5">
                  <b className="text-base capitalize text-ink">{monthLabel(y, m)}</b>
                </div>
                <div className="grid grid-cols-7 text-center text-[11px] font-bold text-slate">
                  {"LMMJVSD".split("").map((l, i) => (
                    <span key={i}>{l}</span>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-y-1">
                  {grid.map((c) => {
                    const sel = c.inMonth && c.date === selected;
                    const ds = c.inMonth ? dots(c.date) : [];
                    const es = c.inMonth ? dashes(c.date) : [];
                    return (
                      <Link
                        key={c.date}
                        id={c.inMonth ? `d-${c.date}` : undefined}
                        data-keep={c.inMonth ? "" : undefined}
                        data-move-date={c.date}
                        href={`${base}&month=${c.date.slice(0, 7)}&day=${c.date}`}
                        scroll={false}
                        className="flex flex-col items-center gap-[3px] py-1"
                      >
                        <span
                          className={`flex h-[34px] w-[34px] items-center justify-center rounded-full text-[15px] ${
                            sel ? "bg-[#1b4b4f] font-bold text-white" : c.inMonth && c.date === today ? "font-bold text-[#1b4b4f] ring-2 ring-[#1b4b4f]/30" : c.inMonth ? "font-bold text-ink" : "text-line"
                          }`}
                        >
                          {c.day}
                        </span>
                        <span className="flex h-1.5 gap-0.5">
                          {es.map((col, i) => (
                            <span key={`e${i}`} className="h-1.5 w-3 rounded-full" style={{ background: col }} />
                          ))}
                          {ds.slice(0, es.length ? 2 : 4).map((col, i) => (
                            <span key={i} className="h-1.5 w-1.5 rounded-full" style={{ background: col }} />
                          ))}
                        </span>
                      </Link>
                    );
                  })}
                </div>
                {hasSel && (
                  <div className="flex flex-wrap gap-x-3 gap-y-1 px-1 pb-2 text-[11.5px] text-slate">
                    <span className="flex items-center gap-1.5">
                      <span className="h-1.5 w-3 rounded-full" style={{ background: eventKind("competition").color }} />
                      Événement
                    </span>
                    {[
                      [DOT.planned, "Séance prévue"],
                      [DOT.done, "Ajoutée par toi"],
                      [DOT.missed, "Pas faite"],
                      [DOT.goal, "Objectif"],
                      [DOT.block, "Indispo"],
                    ].map(([c, l]) => (
                      <span key={l} className="flex items-center gap-1.5">
                        <span className="h-1.5 w-1.5 rounded-full" style={{ background: c }} />
                        {l}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {hasSel && (
                <section className="mb-4 mt-1 flex flex-col gap-2 rounded-[18px] bg-white px-4 pb-6 pt-3.5">
                  <div className="flex items-baseline">
                    <Link href={`/athlete/day/${selected}`} className="text-base font-bold capitalize text-ink">
                      {selDate.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}
                    </Link>
                    <span className="flex-1" />
                    {selTotal > 0 && <span className="text-[12.5px] text-slate">{durationLabel(selTotal)}</span>}
                  </div>
                  {selHas ? (
                    <DayItems date={selected} today={today} workouts={workouts} imports={imports} blocks={blocks} events={events} muted />
                  ) : (
                    <p className="py-2 text-sm text-slate">Rien de prévu ce jour-là.</p>
                  )}
                </section>
              )}
            </div>
          );
        })}
      </ContinuousScroll>
    </div>
  );
}
