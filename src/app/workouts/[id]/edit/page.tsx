import { redirect, notFound } from "next/navigation";
import { cleanStructureJson } from "@/lib/structure-clean";
import { getCurrentUser, findUserById } from "@/lib/auth";
import { getWorkoutById, getBlocksForWorkout, getResourcesForCoach, getCoachExerciseHistory, getLatestExerciseMaxes, getLatestMeasurements } from "@/lib/queries";
import { zoneLabelsFor } from "@/lib/zone-labels";
import { Nav } from "@/components/nav";
import { WorkoutForm } from "@/app/coach/athletes/[athleteId]/new-workout/workout-form";
import type { BlockRow } from "@/app/coach/athletes/[athleteId]/new-workout/strength-builder";
import type { IntervalItem } from "@/app/coach/athletes/[athleteId]/new-workout/interval-builder";

// Libellés de l'ancienne liste « Type d'exercice », pour préremplir la saisie libre.
const LEGACY_TYPE_LABELS: Record<string, string> = {
  warmup_mobility: "Mobilité",
  warmup_plyo: "Pliométrie",
  warmup_proprio: "Proprioception",
  main: "Exercice principal",
  secondary: "Exercice secondaire",
  complementary: "Exercice complémentaire",
  specific: "Exercice spécifique",
};

export default async function EditWorkoutPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (user.role !== "coach") redirect("/athlete");

  const { id } = await params;
  const workout = await getWorkoutById(id);
  if (!workout) notFound();
  if (workout.coach_id !== user.id) notFound();

  const [rawBlocks, athlete, rawResources, exerciseHistory, exerciseMaxes, latest] = await Promise.all([
    getBlocksForWorkout(id),
    findUserById(workout.athlete_id),
    getResourcesForCoach(user.id),
    getCoachExerciseHistory(user.id),
    getLatestExerciseMaxes(workout.athlete_id),
    getLatestMeasurements(workout.athlete_id),
  ]);
  const resources = rawResources.map((r) => ({ id: r.id, title: r.title, type: r.type, file_path: r.file_path }));

  const blocks: BlockRow[] = rawBlocks.map((b: any) => ({
    key: b.id,
    block_type: b.block_type,
    exercise_name: b.exercise_name,
    notes: b.notes || "",
    resource_id: b.resource_id || "",
    training_quality: b.training_quality || "",
    rep_type: b.rep_type === "time" ? "time" : "reps",
    tempo: b.tempo || "",
    // Séances d'avant la saisie libre : le type choisi dans l'ancienne liste.
    exercise_type: b.exercise_type ?? LEGACY_TYPE_LABELS[b.block_type] ?? "",
    circuit_id: b.circuit_id || undefined,
    circuit_rounds: b.circuit_rounds || undefined,
    circuit_rest_seconds: b.circuit_rest_seconds || undefined,
    section_id: b.section_id || undefined,
    section_title: b.section_title ?? undefined,
    section_color: b.section_color || undefined,
    links: (() => {
      try {
        const v = b.links_json ? JSON.parse(b.links_json) : [];
        return Array.isArray(v) ? v : [];
      } catch {
        return [];
      }
    })(),
    sets:
      b.exerciseSets.length > 0
        ? b.exerciseSets.map((s: any) => ({
            reps: s.reps || "",
            load: s.load || "",
            restSeconds: s.rest_seconds ? String(s.rest_seconds) : "",
            rpe: s.rpe ? String(s.rpe) : "",
            rir: s.rir != null ? String(s.rir) : "",
          }))
        : [{ reps: "", load: "", restSeconds: "", rpe: "", rir: "" }],
  }));

  let intervals: IntervalItem[] = [];
  try {
    // Les étapes laissées vides ne reviennent pas : la séance reste « sans structure ».
    intervals = cleanStructureJson(workout.intervals_json) ? JSON.parse(cleanStructureJson(workout.intervals_json)!) : [];
  } catch {
    intervals = []; // JSON corrompu ou vide — repart d'une structure neuve plutôt que de faire planter la page
  }

  let links: { label: string; url: string }[] = [];
  try {
    links = workout.links_json ? JSON.parse(workout.links_json) : [];
  } catch {
    links = [];
  }

  const longDate = (() => {
    const t = new Date(`${workout.date}T00:00:00`).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
    return t.charAt(0).toUpperCase() + t.slice(1);
  })();

  return (
    <div className="min-h-screen bg-paper">
      <Nav user={user} />
      <main className="mx-auto max-w-5xl px-4 sm:px-6 py-10">
        <p className="text-sm text-slate">
          {athlete?.first_name} {athlete?.last_name} · {longDate}
        </p>
        <h1 className="mb-6 text-[28px] font-bold tracking-tight text-ink">Modifier la séance</h1>
        <WorkoutForm
          athleteId={workout.athlete_id}
          resources={resources}
          exerciseHistory={exerciseHistory}
          exerciseMaxes={exerciseMaxes}
          initial={{
            workoutId: workout.id,
            sport: workout.sport,
            category: workout.category,
            priority: workout.priority,
            title: workout.title,
            date: workout.date,
            time: workout.time,
            durationMinutes: workout.duration_minutes,
            description: workout.description,
            color: workout.color,
            blocks,
            intervals,
            links,
            plannedRpe: workout.planned_rpe ?? null,
            planJson: workout.plan_json ?? null,
            isDraft: !!workout.is_draft,
            flexWeek: workout.flex_week ?? null,
            flexPlaced: !!workout.flex_placed,
            flexFrom: workout.flex_from ?? null,
            flexTo: workout.flex_to ?? null,
          }}
          zones={zoneLabelsFor(latest)}
        />
      </main>
    </div>
  );
}
