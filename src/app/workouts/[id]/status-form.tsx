"use client";

import { SessionDurationInput } from "@/components/session-duration-input";
import { withDirectUploads } from "@/lib/upload-client";
import { useState } from "react";
import { updateWorkoutStatusAction, addCompletionPhotoAction } from "@/lib/actions";
import { Button, Field, TextAreaField } from "@/components/ui";
import { ElapsedTimeField, RouteUrlField } from "@/components/activity-extra-fields";
import { OUTDOOR_SPORTS } from "@/lib/route-url";

/** Retour déjà saisi : le formulaire s'ouvre pré-rempli pour le modifier. */
export interface StatusInitial {
  rpe?: number | null;
  feedback?: string | null;
  actualMin?: number | null;
  elapsedMin?: number | null;
  distanceKm?: number | null;
  avgHr?: number | null;
  elevation?: number | null;
  power?: number | null;
  routeUrl?: string | null;
}

const STATUSES: { value: "done" | "not_done" | "postponed"; label: string }[] = [
  { value: "done", label: "Réalisée" },
  { value: "not_done", label: "Non réalisée" },
  { value: "postponed", label: "Reportée" },
];

// Les mêmes champs que l'import manuel d'activité, affichés selon le sport de
// la séance — inutile de demander une distance pour une séance de musculation,
// ou une puissance moyenne hors vélo.
export function StatusForm({
  workoutId,
  currentStatus,
  sport,
  asCoach = false,
  initial,
  onDone,
  discipline,
}: {
  workoutId: string;
  currentStatus: string;
  sport: string;
  // Saisie par le coach : la photo « prise sur le moment » n'a alors aucun
  // sens, c'est l'athlète qui l'aurait prise, pas lui.
  asCoach?: boolean;
  initial?: StatusInitial;
  onDone?: () => void;
  /** Type de VTT d'une séance vélo (plan_json) : sortie d'extérieur. */
  discipline?: string | null;
}) {
  const [status, setStatus] = useState(currentStatus === "planned" || currentStatus === "partial" ? "done" : currentStatus);
  const [rpe, setRpe] = useState(initial?.rpe ?? 5);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const showDone = status === "done";
  const isPostponed = status === "postponed";
  const outdoor = OUTDOOR_SPORTS.includes(sport) || !!discipline;
  const v = (n: number | null | undefined) => (n == null ? "" : n);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setSaved(false);
    setError(null);
    const formData = new FormData(e.currentTarget);
    try {
    await updateWorkoutStatusAction({
      workoutId,
      status: status as any,
      // Non réalisée : ni RPE ni durée (le curseur restait à 5 et s'enregistrait).
      rpe: showDone ? rpe : undefined,
      athleteFeedback: String(formData.get("feedback") || ""),
      actualDurationMinutes: showDone && formData.get("actualDuration") ? Number(formData.get("actualDuration")) : undefined,
      distanceKm: formData.get("distanceKm") ? Number(formData.get("distanceKm")) : undefined,
      avgHr: formData.get("avgHr") ? Number(formData.get("avgHr")) : undefined,
      elevationGainM: formData.get("elevationGainM") ? Number(formData.get("elevationGainM")) : undefined,
      avgPowerW: formData.get("avgPowerW") ? Number(formData.get("avgPowerW")) : undefined,
      elapsedMinutes: formData.get("elapsedMinutes") ? Number(formData.get("elapsedMinutes")) : undefined,
      routeUrl: String(formData.get("routeUrl") || "") || undefined,
      postponedToDate: isPostponed ? String(formData.get("postponedToDate") || "") : undefined,
    });
    } catch (err) {
      setError(err instanceof Error ? err.message : "L'enregistrement n'a pas abouti. Réessayez.");
      setPending(false);
      return;
    }
    // Photo de validation envoyée séparément : elle n'a de sens que sur une
    // séance effectivement faite, et transite en FormData (fichier).
    const photo = formData.get("completionPhoto") as File | null;
    if (photo && photo.size > 0 && showDone) {
      const photoData = new FormData();
      photoData.set("photo", photo);
      try {
        await withDirectUploads(photoData, ["photo"]);
        await addCompletionPhotoAction(workoutId, photoData);
      } catch {
        // La séance est enregistrée ; seule la photo n'a pas pu partir.
      }
    }
    setPending(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 4000);
    onDone?.();
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="flex gap-2">
        {STATUSES.map((s) => (
          <button
            key={s.value}
            type="button"
            onClick={() => setStatus(s.value)}
            className={`rounded-md border px-3 py-1.5 text-sm ${
              status === s.value ? "border-moss bg-moss/10 text-moss-dark" : "border-line text-ink-soft"
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {isPostponed ? (
        <Field label="Nouveau jour" type="date" name="postponedToDate" required />
      ) : (
        <>
          {showDone && (
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium text-ink-soft">Ressenti (RPE) — {rpe}/10</span>
              <input type="range" min={1} max={10} value={rpe} onChange={(e) => setRpe(Number(e.target.value))} />
            </label>
          )}

          {showDone &&
            (outdoor ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SessionDurationInput label="Temps effectif" name="actualDuration" defaultMinutes={initial?.actualMin ?? null} placeholder="en mouvement, ex. 1h30" />
                <ElapsedTimeField defaultMinutes={initial?.elapsedMin} />
              </div>
            ) : (
              <SessionDurationInput label="Durée réelle (facultatif)" name="actualDuration" defaultMinutes={initial?.actualMin ?? null} placeholder="45 min ou 1h30" />
            ))}

          {showDone && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {sport !== "strength" && <Field label="Distance (km)" type="number" step="0.1" name="distanceKm" min={0} defaultValue={v(initial?.distanceKm)} />}
              <Field label="FC moyenne (bpm)" type="number" name="avgHr" min={0} defaultValue={v(initial?.avgHr)} />
              {outdoor && <Field label="Dénivelé positif (m)" type="number" name="elevationGainM" min={0} defaultValue={v(initial?.elevation)} />}
              {sport === "cycling" && <Field label="Puissance moyenne (W)" type="number" name="avgPowerW" min={0} defaultValue={v(initial?.power)} />}
              {outdoor && (
                <div className="sm:col-span-2">
                  <RouteUrlField defaultValue={initial?.routeUrl} />
                </div>
              )}
            </div>
          )}

          {showDone && !asCoach && (
            <label className="flex cursor-pointer flex-col gap-1.5 rounded-2xl border border-dashed border-line p-3 text-sm hover:border-moss">
              <span className="font-medium text-ink-soft">📸 Photo de la séance (facultatif)</span>
              <span className="text-xs text-slate">
                Une photo prise maintenant, façon BeReal — ton coach la verra sur la séance.
              </span>
              {/* capture="environment" ouvre directement l'appareil photo sur
                  mobile plutôt que la galerie : l'idée est une preuve prise sur
                  le moment, pas une image choisie après coup. */}
              <input
                type="file"
                name="completionPhoto"
                accept="image/*"
                capture="environment"
                className="mt-1 text-xs text-slate"
              />
            </label>
          )}

          <TextAreaField
            label={showDone ? "Sensations, remarques" : "Pourquoi ? (facultatif)"}
            name="feedback"
            rows={3}
            defaultValue={initial?.feedback ?? ""}
            placeholder={showDone ? "Comment s'est passée la séance ?" : "Fatigue, météo, imprévu…"}
          />
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Enregistrement…" : isPostponed ? "Reporter la séance" : "Enregistrer"}
        </Button>
        {saved && <span className="text-sm font-semibold text-moss-dark">✓ Enregistré</span>}
        {error && <span className="text-sm text-[#a4492a]">{error}</span>}
      </div>
    </form>
  );
}
