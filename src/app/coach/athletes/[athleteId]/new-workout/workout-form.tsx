"use client";

import { cleanStructure } from "@/lib/structure-clean";
import { SessionDurationInput } from "@/components/session-duration-input";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createWorkoutAction, updateWorkoutAction, saveWorkoutTemplateAction, createWorkoutBulkAction, publishWorkoutAction } from "@/lib/actions";
import { Button, ErrorText } from "@/components/ui";
import { QuandCalendar, type QuandValue } from "@/components/quand-calendar";
import { addDaysISO } from "@/lib/flex-range";
import { StrengthBuilder, BlockRow, LibraryResource, sortBlocksByGroupOrder } from "./strength-builder";
import type { IntervalItem } from "./interval-builder";
import { StructureBuilder, toBlocs, defaultStructure, adaptStructure, type BlocItem, type StructureItem, type ZoneLabels } from "./structure-builder";
import { MtbPicker } from "@/components/mtb-picker";
import { safeUrl } from "@/components/linkify";
import { ACTIVITIES, PLAN_FIELDS, activityById, activityForSport, parsePlan, type PlanKey } from "@/lib/discipline";
import { TIME_OF_DAY_ORDER, TIME_OF_DAY_LABELS, isTimeOfDaySlug, type TimeOfDay } from "@/lib/time-of-day";

type TimeMode = "none" | "precise" | TimeOfDay;

function initialTimeMode(time: string | null | undefined): TimeMode {
  if (!time) return "none";
  return isTimeOfDaySlug(time) ? time : "precise";
}

interface TemplateBlockInput {
  block_type: string;
  exercise_name: string;
  notes?: string;
  resource_id?: string;
  training_quality?: string;
  rep_type?: string;
  tempo?: string;
  exercise_type?: string;
  circuit_id?: string;
  circuit_rounds?: number;
  circuit_rest_seconds?: number;
  section_id?: string;
  section_title?: string;
  section_color?: string;
  links?: string[];
  sets?: { reps?: string; load?: string; restSeconds?: number; rpe?: number; rir?: number }[];
}


/** Activités regroupées sous « Cyclisme ». */
const CYCLING_IDS = ["mtb", "road", "trainer"];
export interface WorkoutTemplateOption {
  id: string;
  name: string;
  sport: string;
  category: string;
  duration_minutes: number | null;
  description: string | null;
  color: string;
  blocks: TemplateBlockInput[];
}


const CATEGORIES = [
  { value: "entrainement", label: "Entraînement" },
  { value: "objectif", label: "Objectif" },
  { value: "evenement", label: "Événement / compétition" },
  { value: "divers", label: "Divers" },
];

// Repris de la palette du produit (globals.css) plutôt que de teintes ad hoc.
const COLORS = ["#1B4B4F", "#E8896A", "#7C5C46", "#5B6660", "#6B7A8A"];

export interface WorkoutFormInitial {
  workoutId: string;
  sport: string;
  category: string;
  priority: string | null;
  title: string;
  date: string;
  time: string | null;
  durationMinutes: number | null;
  description: string | null;
  color: string;
  blocks: BlockRow[];
  intervals: IntervalItem[];
  links: { label: string; url: string }[];
  plannedRpe?: number | null;
  planJson?: string | null;
  /** Séance encore en brouillon : l'édition propose alors de la publier. */
  isDraft?: boolean;
  /** Séance « à placer » : sa semaine (lundi) et si l'athlète l'a déjà placée. */
  flexWeek?: string | null;
  flexPlaced?: boolean;
  /** Période « à placer » (null : la semaine de flexWeek). */
  flexFrom?: string | null;
  flexTo?: string | null;
}

export interface OtherAthleteOption {
  id: string;
  name: string;
}

/** Liens à enregistrer : adresse obligatoire (complétée en https://), titre facultatif. */
function cleanLinks(links: { label: string; url: string }[]) {
  return links
    .map((l) => {
      const raw = l.url.trim();
      const url = safeUrl(/^https?:\/\//i.test(raw) || /^www\./i.test(raw) ? raw : raw.includes(".") ? `https://${raw}` : raw);
      return url ? { label: l.label.trim(), url } : null;
    })
    .filter((l): l is { label: string; url: string } => !!l);
}

export function WorkoutForm({
  athleteId,
  resources,
  exerciseHistory,
  exerciseMaxes,
  templates,
  otherAthletes,
  initial,
  defaultDate,
  placeWeek,
  zones,
}: {
  athleteId: string;
  resources: LibraryResource[];
  exerciseHistory: string[];
  exerciseMaxes?: Record<string, number>;
  templates?: WorkoutTemplateOption[];
  otherAthletes?: OtherAthleteOption[];
  initial?: WorkoutFormInitial;
  defaultDate?: string;
  /** Semaine (lundi) d'une séance « à placer par l'athlète », ouverte en ce mode. */
  placeWeek?: string;
  zones?: ZoneLabels;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const initialPlan = parsePlan(initial?.planJson);
  const [activityId, setActivityId] = useState(initial ? activityForSport(initial.sport, initialPlan).id : "running");
  const activity = activityById(activityId);
  const sport = activity.sport;
  const [planValues, setPlanValues] = useState<Partial<Record<PlanKey, string>>>(initialPlan?.values ?? {});
  const [mtbType, setMtbType] = useState<string | null>(initialPlan?.discipline ?? null);
  const pickActivity = (id: string) => {
    setActivityId(id);
    setStructure((st) => adaptStructure(st, activityById(id)));
  };
  const [plannedRpe, setPlannedRpe] = useState(initial?.plannedRpe ? String(initial.plannedRpe) : "");
  const [duration, setDuration] = useState(initial?.durationMinutes ? String(initial.durationMinutes) : "");
  const [structure, setStructure] = useState<BlocItem[]>(() => {
    const init = (initial?.intervals ?? []) as unknown as StructureItem[];
    // Séance existante sans structure : elle reste sans structure.
    if (initial) return init.length ? toBlocs(init) : [];
    return defaultStructure(activityForSport("running", initialPlan));
  });
  const [category, setCategory] = useState(initial?.category ?? "entrainement");
  // Le coach ne connaît pas toujours l'heure exacte d'une séance à venir —
  // seulement "le matin" ou "en soirée". Le créneau choisi part directement
  // dans workouts.time à la place d'une heure "HH:MM" (cf. lib/time-of-day.ts),
  // sans changement de schéma ni d'action serveur nécessaire.
  const [timeMode, setTimeMode] = useState<TimeMode>(initialTimeMode(initial?.time));
  const [preciseTime, setPreciseTime] = useState(initial?.time && !isTimeOfDaySlug(initial.time) ? initial.time : "");
  const [color, setColor] = useState(initial?.color ?? COLORS[0]);
  const [blocks, setBlocks] = useState<BlockRow[]>(initial?.blocks ?? []);
  const [links, setLinks] = useState<{ label: string; url: string }[]>(initial?.links ?? []);
  // « Quand ? » : jours fixés par le coach et/ou périodes où l'athlète place
  // la séance lui-même (cf. QuandCalendar). Déjà rempli si le coach est parti
  // d'un jour (ce jour) ou d'une semaine (cette semaine en période), ou si la
  // séance existe déjà.
  const [when, setWhen] = useState<QuandValue>(() => {
    if (initial) {
      if (initial.flexWeek && !initial.flexPlaced)
        return { days: [], periods: [{ from: initial.flexFrom || initial.flexWeek, to: initial.flexTo || addDaysISO(initial.flexWeek, 6) }] };
      return { days: [initial.date], periods: [] };
    }
    if (placeWeek) return { days: [], periods: [{ from: placeWeek, to: addDaysISO(placeWeek, 6) }] };
    if (defaultDate) return { days: [defaultDate], periods: [] };
    return { days: [], periods: [] };
  });
  const [alsoSendTo, setAlsoSendTo] = useState<string[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  // Rempli par le bouton cliqué : une séance en brouillon n'est pas visible
  // par l'athlète et ne déclenche aucune notification tant qu'elle n'est pas publiée.
  const draftRef = useRef(false);
  // Charger un modèle réécrit sport/catégorie/couleur (état contrôlé) et force
  // le remontage des champs non contrôlés (titre, durée, description, blocs)
  // via ce compteur utilisé comme clé — leur `defaultValue` ne se réappliquerait
  // pas sinon après le montage initial.
  const [appliedTemplate, setAppliedTemplate] = useState<WorkoutTemplateOption | null>(null);
  const [templateKey, setTemplateKey] = useState(0);
  const [templatePending, setTemplatePending] = useState(false);



  // Charger un modèle enregistré : activité, catégorie, durée, consignes et,
  // pour la musculation, tous les exercices et leurs séries.
  function applyTemplate(id: string) {
    const tpl = templates?.find((t) => t.id === id);
    if (!tpl) {
      setAppliedTemplate(null);
      return;
    }
    setAppliedTemplate(tpl);
    const act = activityForSport(tpl.sport);
    setActivityId(act.id);
    setStructure((st) => adaptStructure(st, act));
    setCategory(tpl.category);
    setColor(tpl.color);
    setDuration(tpl.duration_minutes ? String(tpl.duration_minutes) : "");
    setBlocks(
      (tpl.blocks || []).map((b) => ({
        key: crypto.randomUUID(),
        block_type: b.block_type,
        exercise_name: b.exercise_name,
        notes: b.notes || "",
        resource_id: b.resource_id || "",
        training_quality: (b.training_quality as BlockRow["training_quality"]) || "",
        rep_type: b.rep_type === "time" ? "time" : "reps",
        tempo: b.tempo || "",
        exercise_type: b.exercise_type ?? "",
        circuit_id: b.circuit_id || crypto.randomUUID(),
        circuit_rounds: b.circuit_rounds || 1,
        circuit_rest_seconds: b.circuit_rest_seconds || undefined,
        section_id: b.section_id || undefined,
        section_title: b.section_title ?? undefined,
        section_color: b.section_color || undefined,
        links: b.links ?? [],
        sets: (b.sets && b.sets.length ? b.sets : [{}]).map((st) => ({
          reps: st.reps || "",
          load: st.load || "",
          restSeconds: st.restSeconds ? String(st.restSeconds) : "",
          rpe: st.rpe ? String(st.rpe) : "",
          rir: st.rir != null ? String(st.rir) : "",
        })),
      }))
    );
    setTemplateKey((k) => k + 1);
  }

  async function handleSaveAsTemplate() {
    const name = window.prompt("Nom du modèle (ex. \"Bloc force bas du corps\") :");
    if (!name || !formRef.current) return;
    setTemplatePending(true);
    const formData = new FormData(formRef.current);
    try {
      await saveWorkoutTemplateAction({
        name,
        sport,
        category,
        durationMinutes: duration ? Number(duration) : undefined,
        description: String(formData.get("description") || ""),
        color,
        blocks: blocksPayload(),
      });
      router.refresh();
    } finally {
      setTemplatePending(false);
    }
  }

  function blocksPayload() {
    return sport === "strength"
      ? sortBlocksByGroupOrder(blocks).map((b) => ({
          block_type: b.block_type,
          exercise_name: b.exercise_name,
          notes: b.notes || undefined,
          resource_id: b.resource_id || undefined,
          // « Qualité travaillée » retirée de l'écran : celle d'une ancienne
          // séance est conservée telle quelle (jamais effacée en silence).
          training_quality: b.training_quality || undefined,
          rep_type: b.rep_type,
          tempo: b.tempo || undefined,
          // Toujours envoyé ("" si vide) : distingue une saisie libre vide d'une
          // séance d'avant la saisie libre (null).
          exercise_type: b.exercise_type?.trim() ?? "",
          circuit_id: b.circuit_id,
          circuit_rounds: b.circuit_rounds,
          circuit_rest_seconds: b.circuit_rest_seconds,
          section_id: b.section_id,
          section_title: b.section_title,
          section_color: b.section_color,
          links: b.links?.length ? b.links : undefined,
          sets: b.sets
            .filter((s) => s.reps || s.load)
            .map((s) => ({
              reps: s.reps,
              load: s.load,
              restSeconds: s.restSeconds ? Number(s.restSeconds) : undefined,
              rpe: s.rpe ? Number(s.rpe) : undefined,
              rir: s.rir ? Number(s.rir) : undefined,
            })),
        }))
      : undefined;
  }

  // Structure nettoyée (étapes sans durée ni cible gardées : le coach peut
  // vouloir une étape « au ressenti ») et objectifs propres à la discipline.
  function structureJson(): string | undefined {
    if (sport === "strength") return undefined;
    // Ce qui n'a pas été rempli (étapes proposées d'office) n'est pas gardé.
    const kept = cleanStructure(structure);
    return kept.length ? JSON.stringify(kept) : undefined;
  }
  function planJson(): string {
    const values: Partial<Record<PlanKey, string>> = {};
    for (const k of activity.plan) if (planValues[k]?.trim()) values[k] = planValues[k]!.trim();
    return JSON.stringify({ activity: activity.id, values, ...(activity.id === "mtb" && mtbType ? { discipline: mtbType } : {}) });
  }
  const rpeNumber = plannedRpe ? Number(plannedRpe) : undefined;

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);

    if (initial) {
      const period = when.periods[0] ?? null;
      const date = period?.from ?? when.days[0];
      // Séance « à placer » déjà placée par l'athlète : tant que le coach la
      // laisse sur un jour de sa période, elle reste « à placer » (l'athlète
      // peut encore la déplacer) au lieu de devenir un jour fixé.
      const placedRange =
        initial.flexWeek && initial.flexPlaced
          ? { from: initial.flexFrom || initial.flexWeek, to: initial.flexTo || addDaysISO(initial.flexWeek, 6) }
          : null;
      const keepFlex = !!placedRange && !period && when.days.length === 1 && when.days[0] >= placedRange.from && when.days[0] <= placedRange.to;
      if (!date) {
        setError("Choisissez un jour ou une période dans le calendrier.");
        return;
      }
      setPending(true);
      setError(undefined);
      try {
        await updateWorkoutAction({
          workoutId: initial.workoutId,
          sport,
          category,
          priority: String(formData.get("priority") || ""),
          title: String(formData.get("title")),
          date,
          time: String(formData.get("time") || ""),
          durationMinutes: duration ? Number(duration) : undefined,
          description: String(formData.get("description") || ""),
          color,
          blocks: blocksPayload(),
          intervalsJson: structureJson(),
          plannedRpe: rpeNumber,
          planJson: planJson(),
          linksJson: JSON.stringify(cleanLinks(links)),
          toPlacePeriod: keepFlex ? undefined : period,
        });
        if (initial.isDraft && !draftRef.current) await publishWorkoutAction(initial.workoutId);
        router.push(`/coach/athletes/${athleteId}`);
      } catch (err: any) {
        setError(err.message || "Une erreur est survenue.");
        setPending(false);
      }
      return;
    }

    if (!when.days.length && !when.periods.length) {
      setError("Choisissez au moins un jour ou une période dans le calendrier.");
      return;
    }
    setPending(true);
    setError(undefined);
    try {
      const result = await createWorkoutAction({
        athleteId,
        sport,
        category,
        priority: String(formData.get("priority") || ""),
        title: String(formData.get("title")),
        dates: when.days,
        time: String(formData.get("time") || ""),
        durationMinutes: duration ? Number(duration) : undefined,
        description: String(formData.get("description") || ""),
        color,
        blocks: blocksPayload(),
        intervalsJson: structureJson(),
          plannedRpe: rpeNumber,
          planJson: planJson(),
        linksJson: JSON.stringify(cleanLinks(links)),
        isDraft: draftRef.current,
        periods: when.periods,
      });
      if (alsoSendTo.length > 0) {
        await createWorkoutBulkAction({
          athleteIds: alsoSendTo,
          sport,
          category,
          priority: String(formData.get("priority") || ""),
          title: String(formData.get("title")),
          dates: when.days,
          time: String(formData.get("time") || ""),
          durationMinutes: duration ? Number(duration) : undefined,
          description: String(formData.get("description") || ""),
          color,
          blocks: blocksPayload(),
          intervalsJson: structureJson(),
          plannedRpe: rpeNumber,
          planJson: planJson(),
          linksJson: JSON.stringify(cleanLinks(links)),
          isDraft: draftRef.current,
          periods: when.periods,
        });
      }
      void result;
      router.push(`/coach/athletes/${athleteId}`);
    } catch (err: any) {
      setError(err.message || "Une erreur est survenue.");
      setPending(false);
    }
  }

  const label = "flex flex-col gap-1.5 text-sm font-bold text-ink";
  const input = "rounded-[10px] border border-line bg-white px-3 py-2.5 text-sm font-normal text-ink outline-none focus:border-moss";
  const section = "flex flex-col gap-4 rounded-2xl bg-white p-5 sm:p-6";
  const slots: { value: TimeMode; label: string }[] = [
    ...TIME_OF_DAY_ORDER.map((slot) => ({ value: slot as TimeMode, label: TIME_OF_DAY_LABELS[slot] })),
    { value: "precise", label: "Heure précise" },
  ];
  // En modification, la séance garde sa date (elle se déplace depuis le calendrier).
  const knownDate = initial?.date;

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-5">


      {!initial && templates && templates.length > 0 && (
        <label className={`${label} rounded-2xl border border-dashed border-[#aab4b1] bg-white px-4 py-3`}>
          Partir d&apos;un modèle
          <select value={appliedTemplate?.id ?? ""} onChange={(e) => applyTemplate(e.target.value)} className={input}>
            <option value="">Partir de zéro</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      )}

      <section className={section}>
        <h2 className="text-base font-bold text-ink">L&apos;essentiel</h2>
        {/* Deux colonnes : les données de la séance, une par ligne, à gauche ;
            le moment et « Quand ? » à droite (en dessous sur téléphone). */}
        <div className="grid gap-6 lg:grid-cols-2 lg:gap-8">
        <div className="flex min-w-0 flex-col gap-4">
        {/* Téléphone et tablette : comme avant ; ordinateur : une donnée par ligne. */}
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_minmax(0,1.2fr)] lg:grid-cols-1 lg:gap-4">
          <label className={label}>
            Activité
            {/* Route et home trainer se choisissent sous « Cyclisme » avec les
                types de VTT ; ils gardent leurs propres objectifs (puissance…). */}
            <select value={CYCLING_IDS.includes(activityId) ? "mtb" : activityId} onChange={(e) => pickActivity(e.target.value)} className={`${input} w-full min-w-0`}>
              {ACTIVITIES.filter((a) => a.id !== "road" && a.id !== "trainer").map((a) => (
                <option key={a.id} value={a.id}>{a.id === "mtb" ? "Cyclisme" : a.label}</option>
              ))}
            </select>
          </label>
          <label className={label}>
            Titre
            <input key={`title-${templateKey}`} name="title" required placeholder={activity.titlePh} defaultValue={appliedTemplate?.name ?? initial?.title} className={`${input} w-full min-w-0`} />
          </label>
          <label className={label}>
            Catégorie
            <select value={category} onChange={(e) => setCategory(e.target.value)} className={`${input} w-full min-w-0`}>
              {CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
          </label>
        </div>

        {CYCLING_IDS.includes(activityId) && (
          <MtbPicker
            value={activityId === "road" ? "route" : activityId === "trainer" ? "home_trainer" : mtbType}
            onChange={(v) => {
              const id = v === "route" ? "road" : v === "home_trainer" ? "trainer" : "mtb";
              if (id !== activityId) pickActivity(id);
              setMtbType(id === "mtb" ? v : null);
            }}
          />
        )}

        {(category === "objectif" || category === "evenement") && (
          <label className={label}>
            Priorité
            <select name="priority" defaultValue={initial?.priority ?? ""} className={input}>
              <option value="">Non définie</option>
              <option value="A">A — Objectif principal (l&apos;affûtage se planifie autour de cette date)</option>
              <option value="B">B — Objectif secondaire</option>
              <option value="C">C — Sortie de calage / test</option>
            </select>
          </label>
        )}

        <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-4 lg:grid-cols-1 lg:gap-4">
          <label className={label}>
            Durée prévue
            <SessionDurationInput bare value={duration} onChange={setDuration} placeholder="45 min, 1h30" className={input} />
          </label>
          <label className={label}>
            RPE visé
            <input type="number" min={1} max={10} value={plannedRpe} onChange={(e) => setPlannedRpe(e.target.value)} placeholder="1-10" className={input} />
          </label>
          {activity.plan.map((k) => {
            const f = PLAN_FIELDS[k];
            return (
              <label key={k} className={label}>
                {f.label}{f.unit ? ` (${f.unit})` : ""}
                <input
                  inputMode={f.numeric ? "decimal" : "text"}
                  value={planValues[k] ?? ""}
                  onChange={(e) => setPlanValues((v) => ({ ...v, [k]: e.target.value }))}
                  placeholder={f.ph}
                  className={input}
                />
              </label>
            );
          })}
        </div>

        </div>

        <div className="flex flex-col gap-4">
        {/* Moment (et heure précise si besoin). */}
        <div className="flex flex-wrap items-end gap-3">
          <label className={label}>
            <span>
              Moment <span className="text-[12px] font-normal text-slate">facultatif</span>
            </span>
            <select value={timeMode} onChange={(e) => setTimeMode(e.target.value as TimeMode)} className={`${input} min-w-[150px]`}>
              <option value="none">Non précisé</option>
              {slots.map((sl) => (
                <option key={sl.value} value={sl.value}>
                  {sl.label}
                </option>
              ))}
            </select>
          </label>
          {timeMode === "precise" && (
            <label className={label}>
              Heure
              <input type="time" value={preciseTime} onChange={(e) => setPreciseTime(e.target.value)} className={input} />
            </label>
          )}
          <input type="hidden" name="time" value={timeMode === "none" ? "" : timeMode === "precise" ? preciseTime : timeMode} />

        </div>

        {/* Quand ? : un seul calendrier. Un jour touché est fixé ; une période
            glissée laisse l'athlète choisir son jour dedans. */}
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-ink">Quand ?</span>
          <div className="w-full sm:max-w-[460px]">
            <QuandCalendar value={when} onChange={setWhen} single={!!knownDate} />
          </div>
        </div>
        </div>
        </div>
      </section>

      <section className={section}>
        <div className="flex items-baseline">
          <h2 className="text-base font-bold text-ink">Structure de la séance</h2>
          <span className="flex-1" />
          <span className="text-[13px] text-slate">facultatif · ce qui reste vide n&apos;apparaît pas</span>
        </div>
        {sport === "strength" ? (
          <StrengthBuilder
            key={`sb-${templateKey}`}
            onChange={setBlocks}
            resources={resources}
            exerciseHistory={exerciseHistory}
            initialBlocks={blocks}
            exerciseMaxes={exerciseMaxes}
          />
        ) : (
          <>
            {/* Toutes les séances n'ont pas de schéma précis : la structure
                (échauffement, corps de séance, retour au calme) est facultative. */}
            <div className="flex rounded-full bg-paper-dim p-[3px] text-[13px] font-semibold">
              {(
                [
                  [false, "Sans structure"],
                  [true, "Avec structure"],
                ] as const
              ).map(([on, l]) => (
                <button
                  key={l}
                  type="button"
                  aria-pressed={structure.length > 0 === on}
                  onClick={() => setStructure(on ? (structure.length ? structure : defaultStructure(activity)) : [])}
                  className={`flex-1 rounded-full px-3 py-1.5 ${structure.length > 0 === on ? "bg-white text-ink shadow-sm" : "text-slate"}`}
                >
                  {l}
                </button>
              ))}
            </div>
            {structure.length ? (
              <StructureBuilder items={structure} onChange={setStructure} activity={activity} zones={zones ?? {}} onUseDuration={(m) => setDuration(String(m))} />
            ) : (
              <p className="text-[13px] text-slate">Pas de schéma précis : la séance s&apos;appuie sur la durée, les objectifs et la description (dans les options).</p>
            )}
          </>
        )}
      </section>

      <section className={section}>
        <div className="flex items-baseline">
          <h2 className="text-base font-bold text-ink">Options</h2>
          <span className="flex-1" />
          <span className="text-[13px] text-slate">facultatif</span>
        </div>
        <label className={label}>
          Consignes pour l&apos;athlète
          <textarea
            key={`description-${templateKey}`}
            name="description"
            rows={3}
            placeholder={activity.notesPh}
            defaultValue={appliedTemplate?.description ?? initial?.description ?? ""}
            className={`${input} resize-y`}
          />
        </label>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-bold text-ink">Liens et ressources</span>
          <span className="-mt-1 text-[12.5px] text-slate">Vidéo, parcours, document… Une adresse collée dans les consignes devient aussi cliquable.</span>
          {links.map((l, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <input value={l.label} onChange={(e) => setLinks(links.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} placeholder="Titre (ex. carte du parcours)" className={`${input} flex-1`} />
              <input value={l.url} onChange={(e) => setLinks(links.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} placeholder="Coller l'adresse (youtube.com/…, strava.com/…)" inputMode="url" className={`${input} flex-[2]`} />
              <button type="button" onClick={() => setLinks(links.filter((_, j) => j !== i))} aria-label="Retirer le lien" className="flex h-8 w-8 items-center justify-center rounded-full bg-paper text-slate">×</button>
            </div>
          ))}
          <button type="button" onClick={() => setLinks([...links, { label: "", url: "" }])} className="self-start rounded-[10px] border border-dashed border-[#aab4b1] px-3 py-1.5 text-[13px] font-semibold text-moss">
            + Ajouter un lien
          </button>
        </div>
        {!initial && otherAthletes && otherAthletes.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-bold text-ink">Envoyer aussi à</span>
            {otherAthletes.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => setAlsoSendTo((prev) => (prev.includes(a.id) ? prev.filter((x) => x !== a.id) : [...prev, a.id]))}
                className={`rounded-full border px-3 py-1 text-xs ${alsoSendTo.includes(a.id) ? "border-moss bg-[#e3eeed] text-ink" : "border-line text-slate"}`}
              >
                {a.name}
              </button>
            ))}
          </div>
        )}
      </section>

      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={pending} onClick={() => { draftRef.current = false; }}>
          {pending ? (initial ? "Enregistrement…" : "Envoi…") : initial?.isDraft ? "Enregistrer et publier" : initial ? "Enregistrer les modifications" : "Programmer la séance"}
        </Button>
        {initial?.isDraft && (
          <Button type="submit" variant="secondary" disabled={pending} onClick={() => { draftRef.current = true; }}>
            Garder en brouillon
          </Button>
        )}
        {!initial && (
          <Button type="submit" variant="secondary" disabled={pending} onClick={() => { draftRef.current = true; }}>
            Enregistrer en brouillon
          </Button>
        )}
        {!initial && (
          <Button type="button" variant="ghost" onClick={handleSaveAsTemplate} disabled={templatePending}>
            {templatePending ? "Enregistrement…" : "Enregistrer comme modèle"}
          </Button>
        )}
      </div>
    </form>
  );
}
