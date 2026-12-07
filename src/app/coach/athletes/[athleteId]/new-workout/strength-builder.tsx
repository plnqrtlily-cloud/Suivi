"use client";

import { BLOCK_THEME_SUGGESTIONS, BLOCK_PALETTE, blockTypeForTheme, nextBlockColor, paletteFor, partColors, partOf, seriesShade } from "@/lib/block-parts";
import { resourceFileUrl } from "@/lib/exercise-animations";
import { useState } from "react";
import { Button } from "@/components/ui";
import { COMMON_EXERCISES } from "@/lib/exercise-library";
import { ExerciseSearchField, ResourceSearchField } from "./library-search";
import { normalizeSearch } from "@/lib/search-text";
import { safeUrl } from "@/components/linkify";
import { LinkIcon, linkHost } from "@/components/exercise-links";
import type { TrainingQuality } from "@/lib/actions";
import { computeVolume, formatSeconds, resolveLoadKg } from "@/lib/strength-volume";

// Structuration en blocs de la musculation : échauffement (mobilité /
// pliométrie / proprioception) -> corps de séance (principal / secondaire /
// complémentaire / spécifique) -> gainage -> retour au calme.
export const BLOCK_GROUPS: { title: string; types: { value: string; label: string }[] }[] = [
  {
    title: "Échauffement",
    types: [
      { value: "warmup_mobility", label: "Mobilité" },
      { value: "warmup_plyo", label: "Pliométrie" },
      { value: "warmup_proprio", label: "Proprioception" },
    ],
  },
  {
    title: "Corps de séance",
    types: [
      { value: "main", label: "Exercice principal" },
      { value: "secondary", label: "Exercice secondaire" },
      { value: "complementary", label: "Exercice complémentaire" },
      { value: "specific", label: "Exercice spécifique" },
    ],
  },
  { title: "Gainage", types: [{ value: "core", label: "Gainage" }] },
  { title: "Retour au calme", types: [{ value: "cooldown", label: "Retour au calme" }] },
];

// Exemples proposés pour le type d'exercice (saisie libre).
const EXERCISE_TYPE_SUGGESTIONS = [
  "Exercice principal",
  "Exercice secondaire",
  "Exercice complémentaire",
  "Exercice spécifique",
  "Mobilité",
  "Pliométrie",
  "Proprioception",
  "Unilatéral",
  "Excentrique",
  "Isométrie",
  "Prévention",
  "Gainage",
  "Retour au calme",
];


// Exemples affichés dans les champs vides (répétitions, charge).
const HINT = { reps: "8-10", load: "70", rest: "90" };

export interface SetRow {
  reps: string;
  load: string;
  restSeconds: string;
  rpe: string;
  rir: string;
}

export interface BlockRow {
  key: string;
  block_type: string;
  exercise_name: string;
  notes: string;
  resource_id: string;
  training_quality: TrainingQuality | "";
  rep_type: "reps" | "time";
  /** Tempo d'exécution, ex. « 3-1-1-0 » (excentrique-pause-concentrique-pause). */
  tempo?: string;
  /** Type d'exercice en texte libre (« Exercice principal », « Unilatéral »…). */
  exercise_type?: string;
  /** Bloc libre (thématique et couleur choisies par le coach). */
  section_id?: string;
  section_title?: string;
  section_color?: string;
  /** Liens cliquables (vidéo, article…) ajoutés par le coach. */
  links?: string[];
  /** Exercices partageant cet identifiant = une même série. */
  circuit_id?: string;
  /** Nombre de fois que la série est répétée. */
  circuit_rounds?: number;
  /** Récupération entre deux passages de la série, en secondes. */
  circuit_rest_seconds?: number;
  sets: SetRow[];
}

export interface LibraryResource {
  id: string;
  title: string;
  type: "video" | "photo" | "equipment";
  file_path?: string | null;
}

function emptySet(): SetRow {
  return { reps: "", load: "", restSeconds: "", rpe: "", rir: "" };
}

function newExercise(blockType: string, seriesId: string, rounds: number, rest: number): BlockRow {
  return {
    key: crypto.randomUUID(),
    block_type: blockType,
    exercise_name: "",
    notes: "",
    resource_id: "",
    training_quality: "",
    rep_type: "reps",
    tempo: "",
    circuit_id: seriesId,
    circuit_rounds: rounds,
    circuit_rest_seconds: rest,
    sets: [emptySet()],
  };
}

/**
 * "75%" + max connu -> "≈ 75 kg", pour que le coach voie ce qu'il prescrit.
 * Sans max testé pour cet exercice, rien ne s'affiche : le pourcentage reste
 * seul, et c'est l'athlète qui renseignera la charge réelle pendant sa séance.
 */
function loadPreview(load: string, maxKg?: number): string | null {
  if (!load.includes("%") || !maxKg) return null;
  const kg = resolveLoadKg(load, maxKg);
  return kg === null ? null : `≈ ${Math.round(kg)} kg`;
}

export function StrengthBuilder({
  onChange,
  resources,
  exerciseHistory,
  initialBlocks,
  exerciseMaxes,
}: {
  onChange: (blocks: BlockRow[]) => void;
  resources: LibraryResource[];
  exerciseHistory: string[];
  initialBlocks?: BlockRow[];
  exerciseMaxes?: Record<string, number>;
}) {
  // Blocs libres : le coach en ajoute autant qu'il veut, leur donne une
  // thématique et chacun a sa couleur. Une ancienne séance (parties fixes)
  // est reprise en un bloc par partie.
  const [sections, setSections] = useState<SectionMeta[]>(() => initSections(initialBlocks ?? []));
  const [rows, setRows] = useState<BlockRow[]>(() => (initialBlocks ?? []).map((r) => ({ ...r, section_id: r.section_id || legacySectionId(r.block_type) })));
  const [reorderMode, setReorderMode] = useState<Record<string, boolean>>({});
  const [draggedKey, setDraggedKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const attachable = resources.filter((r) => r.type === "video" || r.type === "photo");
  const suggestions = [...new Set([...exerciseHistory, ...COMMON_EXERCISES])].sort();
  const volume = computeVolume(rows, exerciseMaxes ?? {});

  function update(next: BlockRow[], nextSections: SectionMeta[] = sections) {
    const ordered = orderBySections(next, nextSections);
    setRows(ordered);
    if (nextSections !== sections) setSections(nextSections);
    onChange(withSectionMeta(ordered, nextSections));
  }

  function addBlock() {
    const id = crypto.randomUUID();
    const meta: SectionMeta = { id, title: "", color: nextBlockColor(sections.map((x) => x.color)) };
    update([...rows, { ...newExercise("main", crypto.randomUUID(), 3, 90), section_id: id }], [...sections, meta]);
  }

  function updateSection(id: string, patch: Partial<SectionMeta>) {
    update(rows, sections.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  }

  function moveSection(id: string, dir: -1 | 1) {
    const i = sections.findIndex((x) => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= sections.length) return;
    const next = [...sections];
    [next[i], next[j]] = [next[j], next[i]];
    update(rows, next);
  }

  function removeSection(id: string) {
    const n = rows.filter((r) => r.section_id === id && r.exercise_name.trim()).length;
    if (n && !confirm(`Supprimer ce bloc et ses ${n} exercice${n > 1 ? "s" : ""} ?`)) return;
    update(
      rows.filter((r) => r.section_id !== id),
      sections.filter((x) => x.id !== id)
    );
  }

  function cycleColor(id: string) {
    const cur = sections.find((x) => x.id === id);
    if (!cur) return;
    const i = BLOCK_PALETTE.findIndex((p) => p.color === cur.color.toLowerCase());
    updateSection(id, { color: BLOCK_PALETTE[(i + 1) % BLOCK_PALETTE.length].color });
  }

  function updateRow(key: string, patch: Partial<BlockRow>) {
    update(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  // Une prescription par exercice. Les anciennes séances peuvent avoir
  // plusieurs séries détaillées (une ligne par série) : la modification
  // s'applique à chacune, sans en supprimer aucune.
  function updateSet(key: string, patch: Partial<SetRow>) {
    update(rows.map((r) => (r.key === key ? { ...r, sets: (r.sets.length ? r.sets : [emptySet()]).map((st) => ({ ...st, ...patch })) } : r)));
  }

  /** Une série = un groupe d'exercices répété N fois, avec sa récup propre. */
  function addSeries(sectionId: string) {
    const seriesId = crypto.randomUUID();
    update([...rows, { ...newExercise("main", seriesId, 3, 90), section_id: sectionId }]);
  }

  function addExerciseToSeries(seriesId: string, sectionId: string, rounds: number, rest: number) {
    // Insérer juste après le dernier exercice de cette série, pour que l'ordre
    // affiché corresponde à l'ordre d'exécution.
    const lastIdx = rows.map((r) => r.circuit_id).lastIndexOf(seriesId);
    const next = [...rows];
    next.splice(lastIdx + 1, 0, { ...newExercise("main", seriesId, rounds, rest), section_id: sectionId });
    update(next);
  }

  function updateSeries(seriesId: string, patch: Partial<BlockRow>) {
    update(rows.map((r) => (r.circuit_id === seriesId ? { ...r, ...patch } : r)));
  }

  function removeSeries(seriesId: string) {
    update(rows.filter((r) => r.circuit_id !== seriesId));
  }

  function removeExercise(key: string) {
    update(rows.filter((r) => r.key !== key));
  }

  function moveExercise(key: string, direction: "up" | "down") {
    const row = rows.find((r) => r.key === key);
    if (!row) return;
    const siblings = rows.filter((r) => r.circuit_id === row.circuit_id);
    const pos = siblings.indexOf(row);
    const target = direction === "up" ? pos - 1 : pos + 1;
    if (target < 0 || target >= siblings.length) return;
    const i1 = rows.indexOf(row);
    const i2 = rows.indexOf(siblings[target]);
    const next = [...rows];
    [next[i1], next[i2]] = [next[i2], next[i1]];
    update(next);
  }

  function reorderByDrag(fromKey: string, toKey: string) {
    if (fromKey === toKey) return;
    const dragged = rows.find((r) => r.key === fromKey);
    const target = rows.find((r) => r.key === toKey);
    if (!dragged || !target || dragged.circuit_id !== target.circuit_id) return;
    const without = rows.filter((r) => r.key !== fromKey);
    without.splice(without.findIndex((r) => r.key === toKey), 0, dragged);
    update(without);
  }

  // Séries lettrées A, B, C… dans l'ordre d'affichage, exercices A1, A2… :
  // la notation des superséries qu'on retrouve dans la plupart des outils.
  const letters = new Map<string, string>();
  for (const sec of sections) {
    for (const row of rows.filter((r) => r.section_id === sec.id)) {
      const id = row.circuit_id || row.key;
      if (!letters.has(id)) letters.set(id, String.fromCharCode(65 + (letters.size % 26)));
    }
  }
  const letterOf = (id: string) => letters.get(id) ?? "";

  return (
    <div className="flex flex-col gap-5">
      <datalist id="exercise-suggestions">
        {suggestions.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id="exercise-type-suggestions">
        {EXERCISE_TYPE_SUGGESTIONS.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>

      {/* Volume en direct — visible du coach seulement, puisque ce panneau
          n'existe que dans l'écran de construction. */}
      {volume.exerciseCount > 0 && (
        <div className="sticky top-2 z-10 rounded-2xl border border-moss/30 bg-white/95 p-3 shadow-sm backdrop-blur">
          <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate">Volume de la séance</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div>
              <p className="text-lg font-semibold text-ink">{volume.totalSets}</p>
              <p className="text-[11px] text-slate">séries au total</p>
            </div>
            <div>
              <p className="text-lg font-semibold text-ink">{volume.totalReps || "—"}</p>
              <p className="text-[11px] text-slate">répétitions</p>
            </div>
            <div>
              <p className="text-lg font-semibold text-ink">
                {volume.totalLoadKg ? `${volume.totalLoadKg.toLocaleString("fr-FR")} kg` : "—"}
              </p>
              <p className="text-[11px] text-slate">tonnage</p>
            </div>
            <div>
              <p className="text-lg font-semibold text-ink">{formatSeconds(volume.totalTimeSeconds)}</p>
              <p className="text-[11px] text-slate">travail minuté</p>
            </div>
          </div>
        </div>
      )}

      {sections.length === 0 && (
        <p className="rounded-2xl border border-dashed border-line bg-white px-4 py-4 text-sm text-ink-soft">
          Ajoute un bloc, donne-lui sa thématique (échauffement, corps de séance…), puis des séries et leurs exercices. Plusieurs exercices dans une même
          série = un circuit.
        </p>
      )}

      {sections.map((sec, secIdx) => {
        const groupRows = rows.filter((r) => r.section_id === sec.id);
        const pc = paletteFor(sec.color);

        // Regrouper les exercices consécutifs d'une même série.
        const series: { id: string; rows: BlockRow[] }[] = [];
        for (const row of groupRows) {
          const last = series[series.length - 1];
          const id = row.circuit_id || row.key;
          if (last && last.id === id) last.rows.push(row);
          else series.push({ id, rows: [row] });
        }

        return (
          <div
            key={sec.id}
            className="rounded-2xl border border-l-[6px] p-4"
            style={{ borderColor: pc.line, borderLeftColor: pc.color, background: pc.bg }}
          >
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => cycleColor(sec.id)}
                title="Changer la couleur du bloc"
                aria-label="Changer la couleur du bloc"
                className="h-7 w-7 shrink-0 rounded-full border-2 border-white shadow-sm"
                style={{ background: pc.color }}
              />
              <span className="text-[13px] font-bold uppercase tracking-wider" style={{ color: pc.color }}>
                Bloc {secIdx + 1}
              </span>
              <input
                list="block-theme-suggestions"
                value={sec.title}
                onChange={(e) => updateSection(sec.id, { title: e.target.value })}
                placeholder="Thématique : échauffement, corps de séance…"
                maxLength={60}
                aria-label={`Thématique du bloc ${secIdx + 1}`}
                className="min-w-[200px] flex-1 rounded-md border bg-white px-3 py-2 text-[15px] font-semibold text-ink outline-none focus:border-moss"
                style={{ borderColor: pc.line }}
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" onClick={() => moveSection(sec.id, -1)} disabled={secIdx === 0} title="Monter le bloc" className="rounded border border-line bg-white px-2 py-1.5 text-xs text-ink-soft hover:border-moss disabled:opacity-30">
                  ↑
                </button>
                <button type="button" onClick={() => moveSection(sec.id, 1)} disabled={secIdx === sections.length - 1} title="Descendre le bloc" className="rounded border border-line bg-white px-2 py-1.5 text-xs text-ink-soft hover:border-moss disabled:opacity-30">
                  ↓
                </button>
                {groupRows.length > 1 && (
                  <Button
                    type="button"
                    variant={reorderMode[sec.id] ? "primary" : "secondary"}
                    onClick={() => setReorderMode((m) => ({ ...m, [sec.id]: !m[sec.id] }))}
                  >
                    {reorderMode[sec.id] ? "Terminé" : "↕ Réorganiser"}
                  </Button>
                )}
                <Button type="button" variant="secondary" onClick={() => addSeries(sec.id)}>
                  + Série
                </Button>
                <button type="button" onClick={() => removeSection(sec.id)} aria-label="Supprimer le bloc" title="Supprimer le bloc" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-paper text-slate hover:text-clay">
                  ×
                </button>
              </div>
            </div>

            {groupRows.length === 0 && (
              <p className="text-sm text-slate">Aucune série — ajoutez-en une pour commencer.</p>
            )}

            {reorderMode[sec.id] ? (
              <ul className="flex flex-col gap-1.5">
                {groupRows.map((row) => (
                  <li
                    key={row.key}
                    draggable
                    onDragStart={() => setDraggedKey(row.key)}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (dragOverKey !== row.key) setDragOverKey(row.key);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggedKey) reorderByDrag(draggedKey, row.key);
                      setDraggedKey(null);
                      setDragOverKey(null);
                    }}
                    onDragEnd={() => {
                      setDraggedKey(null);
                      setDragOverKey(null);
                    }}
                    className={`flex cursor-grab items-center gap-2 rounded-xl border bg-paper-dim px-3 py-2 text-sm active:cursor-grabbing ${
                      draggedKey === row.key ? "opacity-40" : ""
                    } ${dragOverKey === row.key && draggedKey !== row.key ? "border-moss bg-moss/10" : "border-line"}`}
                  >
                    <span className="text-slate" aria-hidden>
                      ⠿
                    </span>
                    <span className="font-medium text-ink">{row.exercise_name || "(exercice sans nom)"}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="flex flex-col gap-4">
                {series.map((s, sIdx) => {
                  const rounds = s.rows[0]?.circuit_rounds ?? 1;
                  const seriesRest = s.rows[0]?.circuit_rest_seconds ?? 0;
                  const seriesId = s.rows[0]?.circuit_id;
                  // Dégradé de la couleur du bloc, série après série.
                  const shade = seriesShade(pc.color, sIdx, series.length);

                  return (
                    <div key={s.id} className="rounded-xl border border-l-[5px] p-3" style={{ background: shade.bg, borderColor: shade.border, borderLeftColor: shade.accent }}>
                      {/* Niveau SÉRIE : combien de fois, et récup entre chaque passage */}
                      <div className="mb-3 flex flex-wrap items-center gap-2">
                        <span className="mr-1 text-sm font-bold" style={{ color: pc.color }}>Série {letterOf(s.id)}</span>
                        <label className="flex items-center gap-1 text-xs text-ink-soft">
                          <input
                            type="number"
                            min={1}
                            max={30}
                            value={rounds}
                            onChange={(e) => seriesId && updateSeries(seriesId, { circuit_rounds: Number(e.target.value) })}
                            className="w-14 rounded border border-line bg-white px-2 py-1 text-sm"
                          />
                          tours
                        </label>
                        <span className="flex items-center gap-1 text-xs text-ink-soft">
                          récup entre tours
                          <RestInput
                            seconds={seriesRest || 0}
                            onChange={(sec) => seriesId && updateSeries(seriesId, { circuit_rest_seconds: sec })}
                            label="Récupération entre tours"
                            placeholderMin="1"
                            placeholderSec="30"
                          />
                        </span>
                        <button
                          type="button"
                          onClick={() => seriesId && removeSeries(seriesId)}
                          aria-label="Retirer la série"
                          className="ml-auto flex h-8 w-8 items-center justify-center rounded-full bg-paper text-slate"
                        >
                          ×
                        </button>
                      </div>

                      {/* Niveau EXERCICE */}
                      <div className="flex flex-col gap-3">
                        {s.rows.map((row, rowIdx) => {
                          const hint = HINT;
                          const set = row.sets[0] ?? emptySet();
                          const maxKg = exerciseMaxes?.[row.exercise_name];
                          const preview = loadPreview(set.load, maxKg);
                          const resource = attachable.find((r) => r.id === row.resource_id);

                          return (
                            <div key={row.key} className="rounded-xl border bg-white p-3" style={{ borderColor: shade.border }}>
                              <p className="mb-2 text-[13px] font-bold" style={{ color: pc.color }}>{letterOf(s.id)}{rowIdx + 1}</p>
                              <div className="mb-2 grid grid-cols-1 gap-2 sm:grid-cols-12">
                                <div className="sm:col-span-4">
                                  {/* Texte libre : le coach nomme le type comme il l'entend
                                      (suggestions en exemple, rien n'est imposé). */}
                                  <label className="flex flex-col gap-1.5 text-sm">
                                    <span className="font-medium text-ink-soft">Type d&apos;exercice</span>
                                    <input
                                      list="exercise-type-suggestions"
                                      value={row.exercise_type ?? ""}
                                      onChange={(e) => updateRow(row.key, { exercise_type: e.target.value })}
                                      placeholder="ex. Exercice principal"
                                      maxLength={60}
                                      className="rounded-md border border-line bg-white px-3 py-2.5 text-[15px] text-ink outline-none focus:border-moss"
                                    />
                                  </label>
                                </div>
                                <div className="sm:col-span-6">
                                  <label className="flex flex-col gap-1.5 text-sm">
                                    <span className="font-medium text-ink-soft">
                                      Exercice
                                      {maxKg && <span className="ml-1.5 font-normal text-slate">— max {maxKg} kg</span>}
                                    </span>
                                    <ExerciseSearchField
                                      value={row.exercise_name}
                                      library={attachable}
                                      suggestions={suggestions}
                                      onChange={(name, picked) => {
                                        // Exercice de la bibliothèque (choisi, ou nom identique saisi) :
                                        // sa démonstration est jointe d'office si rien ne l'est encore.
                                        const match = picked ?? attachable.find((r) => normalizeSearch(r.title) === normalizeSearch(name));
                                        updateRow(row.key, { exercise_name: name, ...(match && (picked || !row.resource_id) ? { resource_id: match.id } : {}) });
                                      }}
                                    />
                                  </label>
                                </div>
                                <div className="flex items-end gap-1 sm:col-span-2">
                                  <button
                                    type="button"
                                    onClick={() => moveExercise(row.key, "up")}
                                    disabled={s.rows[0]?.key === row.key}
                                    className="rounded border border-line px-1.5 py-1.5 text-xs text-ink-soft hover:border-moss disabled:opacity-30"
                                    title="Monter"
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => moveExercise(row.key, "down")}
                                    disabled={s.rows[s.rows.length - 1]?.key === row.key}
                                    className="rounded border border-line px-1.5 py-1.5 text-xs text-ink-soft hover:border-moss disabled:opacity-30"
                                    title="Descendre"
                                  >
                                    ↓
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => removeExercise(row.key)}
                                    aria-label="Retirer l'exercice"
                                    title="Retirer l'exercice"
                                    className="ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-paper text-slate hover:text-clay"
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>

                              {/* Prescription : répétitions ou durée, charge, récup, RPE, RIR */}
                              <div className="mb-2 flex flex-wrap items-center gap-2">
                                <span className="text-xs font-medium text-ink-soft">Prescrit en :</span>
                                <div className="flex overflow-hidden rounded-full border border-line text-xs">
                                  <button
                                    type="button"
                                    onClick={() => updateRow(row.key, { rep_type: "reps" })}
                                    className={`px-3 py-1 ${row.rep_type === "reps" ? "bg-moss text-white" : "text-ink-soft"}`}
                                  >
                                    Répétitions
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => updateRow(row.key, { rep_type: "time" })}
                                    className={`px-3 py-1 ${row.rep_type === "time" ? "bg-moss text-white" : "text-ink-soft"}`}
                                  >
                                    Durée
                                  </button>
                                </div>
                                {/* Tempo d'exécution, propre à l'exercice (identique pour toutes ses séries). */}
                                <label className="ml-auto flex items-center gap-1.5 text-xs" title="Durée en secondes de chaque phase : descente (excentrique) – pause en bas – montée (concentrique) – pause en haut. X = explosif.">
                                  <span className="font-medium text-ink-soft">Tempo</span>
                                  <input
                                    value={row.tempo ?? ""}
                                    onChange={(e) => updateRow(row.key, { tempo: e.target.value })}
                                    placeholder="3-1-1-0"
                                    maxLength={20}
                                    className="w-[86px] rounded border border-line px-2 py-1 text-sm"
                                  />
                                </label>
                              </div>

                              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                                {row.rep_type === "time" ? (
                                  <DurationField
                                    value={set.reps}
                                    onChange={(v) => updateSet(row.key, { reps: v })}
                                  />
                                ) : (
                                  <label className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-ink-soft">Répétitions</span>
                                    <input
                                      value={set.reps}
                                      onChange={(e) => updateSet(row.key, { reps: e.target.value })}
                                      placeholder={hint.reps}
                                      className="rounded border border-line px-2 py-1.5 text-sm"
                                    />
                                  </label>
                                )}

                                <label className="flex flex-col gap-1 text-xs">
                                  <span className="font-medium text-ink-soft">Charge</span>
                                  <input
                                    value={set.load}
                                    onChange={(e) => updateSet(row.key, { load: e.target.value })}
                                    placeholder={`${hint.load}%`}
                                    className="rounded border border-line px-2 py-1.5 text-sm"
                                  />
                                  {preview && <span className="text-[10px] text-moss-dark">{preview}</span>}
                                </label>

                                <div className="flex flex-col gap-1 text-xs">
                                  <span className="font-medium text-ink-soft">Récup. après</span>
                                  <RestInput
                                    seconds={Number(set.restSeconds) || 0}
                                    onChange={(sec) => updateSet(row.key, { restSeconds: sec ? String(sec) : "" })}
                                    label="Récupération après l'exercice"
                                    placeholderMin="0"
                                    placeholderSec="0"
                                  />
                                  <span className="text-[10px] text-slate">vide ou 0 = enchaîné</span>
                                </div>

                                <label className="flex flex-col gap-1 text-xs">
                                  <span className="font-medium text-ink-soft">RPE</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={10}
                                    value={set.rpe}
                                    onChange={(e) => updateSet(row.key, { rpe: e.target.value })}
                                    placeholder="1-10"
                                    className="rounded border border-line px-2 py-1.5 text-sm"
                                  />
                                </label>

                                <label className="flex flex-col gap-1 text-xs">
                                  <span className="font-medium text-ink-soft">RIR</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={10}
                                    value={set.rir}
                                    onChange={(e) => updateSet(row.key, { rir: e.target.value })}
                                    placeholder="0-5"
                                    className="rounded border border-line px-2 py-1.5 text-sm"
                                  />
                                </label>
                              </div>

                              <input
                                value={row.notes}
                                onChange={(e) => updateRow(row.key, { notes: e.target.value })}
                                placeholder="Consigne technique (facultatif)"
                                className="mt-2 w-full rounded border border-line px-2 py-1.5 text-sm"
                              />
                              {/* Ressource de la bibliothèque : aperçu immédiat de ce
                                  qui est attendu, plutôt qu'un nom d'exercice seul. */}
                              <div className="mt-2 flex flex-wrap items-end gap-3">
                                <div className="min-w-[200px] flex-1">
                                  <ResourceSearchField value={row.resource_id} library={attachable} onChange={(id) => updateRow(row.key, { resource_id: id })} />
                                </div>
                                {resource && (
                                  <div className="w-28 overflow-hidden rounded-lg border border-line">
                                    {resource.type === "video" ? (
                                      <video className="aspect-video w-full bg-ink" muted>
                                        <source src={resourceFileUrl(resource)} />
                                      </video>
                                    ) : (
                                      // eslint-disable-next-line @next/next/no-img-element
                                      <img
                                        src={resourceFileUrl(resource)}
                                        alt={resource.title}
                                        className="aspect-video w-full object-cover"
                                      />
                                    )}
                                  </div>
                                )}
                              </div>

                              <LinksField links={row.links ?? []} onChange={(links) => updateRow(row.key, { links })} />
                            </div>
                          );
                        })}
                      </div>

                      {seriesId && (
                        <button
                          type="button"
                          onClick={() => addExerciseToSeries(seriesId, sec.id, rounds, seriesRest)}
                          className="mt-3 text-xs font-medium text-moss-dark hover:underline"
                        >
                          + Exercice dans cette série
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      <button
        type="button"
        onClick={addBlock}
        className="rounded-2xl border-2 border-dashed border-moss/40 bg-white px-4 py-3 text-[15px] font-bold text-moss-dark hover:border-moss hover:bg-moss/5"
      >
        + Ajouter un bloc
      </button>
      <datalist id="block-theme-suggestions">
        {BLOCK_THEME_SUGGESTIONS.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
    </div>
  );
}

/**
 * Liens cliquables d'un exercice (vidéo, article…) : l'athlète les verra
 * seulement sous forme de logo de lien, à côté du nom de l'exercice.
 */
function LinksField({ links, onChange }: { links: string[]; onChange: (links: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState(false);
  function add() {
    const url = safeUrl(draft);
    if (!url) return setError(true);
    if (!links.includes(url)) onChange([...links, url].slice(0, 10));
    setDraft("");
    setError(false);
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {links.map((url) => (
        <span key={url} className="inline-flex max-w-[260px] items-center gap-1.5 rounded-full bg-moss/10 py-1 pl-2 pr-1 text-[12px] text-moss-dark" title={url}>
          <LinkIcon size={14} />
          <span className="truncate">{linkHost(url)}</span>
          <button type="button" onClick={() => onChange(links.filter((l) => l !== url))} aria-label={`Retirer le lien ${linkHost(url)}`} className="flex h-5 w-5 items-center justify-center rounded-full hover:bg-moss/20">
            ×
          </button>
        </span>
      ))}
      <span className="inline-flex min-w-[220px] flex-1 items-center gap-1.5">
        <span className="text-slate">
          <LinkIcon size={15} />
        </span>
        <input
          type="text"
          inputMode="url"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (draft.trim()) add();
            }
          }}
          placeholder="Ajouter un lien (vidéo, article…)"
          aria-label="Ajouter un lien à l'exercice"
          className={`min-w-0 flex-1 rounded border px-2 py-1.5 text-sm ${error ? "border-clay" : "border-line"}`}
        />
        <button type="button" onClick={add} disabled={!draft.trim()} className="rounded border border-line bg-white px-2.5 py-1.5 text-xs font-semibold text-ink-soft hover:border-moss disabled:opacity-40">
          Ajouter
        </button>
      </span>
      {error && <span className="w-full text-[12px] text-clay">Adresse invalide : colle un lien complet (https://…).</span>}
    </div>
  );
}

/**
 * Récupération en minutes et secondes (enregistrée en secondes) : « 1 min 30 »
 * plutôt que « 90 » à convertir de tête.
 */
function RestInput({
  seconds,
  onChange,
  label,
  placeholderMin,
  placeholderSec,
}: {
  seconds: number;
  onChange: (seconds: number) => void;
  label: string;
  placeholderMin?: string;
  placeholderSec?: string;
}) {
  const m = Math.floor((seconds || 0) / 60);
  const sec = (seconds || 0) % 60;
  const num = (v: string) => Math.max(0, Math.floor(Number(v) || 0));
  const cls = "w-12 rounded border border-line bg-white px-1.5 py-1.5 text-center text-sm";
  return (
    <span className="inline-flex items-center gap-1 text-xs text-ink-soft" role="group" aria-label={label}>
      <input
        type="number"
        min={0}
        value={seconds ? String(m) : ""}
        onChange={(e) => onChange(num(e.target.value) * 60 + sec)}
        placeholder={placeholderMin}
        aria-label={`${label} : minutes`}
        className={cls}
      />
      min
      <input
        type="number"
        min={0}
        max={59}
        value={seconds ? String(sec) : ""}
        onChange={(e) => onChange(m * 60 + Math.min(59, num(e.target.value)))}
        placeholder={placeholderSec}
        aria-label={`${label} : secondes`}
        className={cls}
      />
      s
    </span>
  );
}

/** Durée en nombre + unité, plutôt qu'un format à taper à la main. */
function DurationField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const match = (value || "").trim().match(/^(\d+)\s*(min|s)$/);
  const amount = match ? match[1] : "";
  const unit = match ? (match[2] as "min" | "s") : "s";

  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="font-medium text-ink-soft">Durée</span>
      <span className="flex gap-1">
        <input
          type="number"
          min={0}
          value={amount}
          onChange={(e) => onChange(e.target.value ? `${e.target.value} ${unit}` : "")}
          placeholder="45"
          className="w-full rounded border border-line px-2 py-1.5 text-sm"
        />
        <select
          value={unit}
          onChange={(e) => onChange(amount ? `${amount} ${e.target.value}` : "")}
          className="rounded border border-line px-1 py-1.5 text-sm"
        >
          <option value="s">s</option>
          <option value="min">min</option>
        </select>
      </span>
    </label>
  );
}

// ---------- Blocs libres : métadonnées et ordre ----------

export interface SectionMeta {
  id: string;
  title: string;
  color: string;
}

function legacySectionId(blockType: string): string {
  return `part:${partOf(blockType)}`;
}

/** Blocs d'une séance existante : ses blocs libres, ou un bloc par ancienne partie. */
function initSections(rows: BlockRow[]): SectionMeta[] {
  const out: SectionMeta[] = [];
  for (const r of rows) {
    const id = r.section_id || legacySectionId(r.block_type);
    if (out.some((x) => x.id === id)) continue;
    out.push(
      r.section_id
        ? { id, title: r.section_title ?? "", color: r.section_color || BLOCK_PALETTE[out.length % BLOCK_PALETTE.length].color }
        : { id, title: partOf(r.block_type), color: partColors(r.block_type).color }
    );
  }
  return out;
}

/** Exercices regroupés bloc par bloc, dans l'ordre des blocs (ordre interne conservé). */
function orderBySections(rows: BlockRow[], sections: SectionMeta[]): BlockRow[] {
  const idx = new Map(sections.map((x, i) => [x.id, i]));
  return [...rows].sort((a, b) => (idx.get(a.section_id ?? "") ?? 999) - (idx.get(b.section_id ?? "") ?? 999));
}

/** Thématique, couleur et type technique recopiés sur chaque exercice du bloc. */
function withSectionMeta(rows: BlockRow[], sections: SectionMeta[]): BlockRow[] {
  const byId = new Map(sections.map((x) => [x.id, x]));
  return rows.map((r) => {
    const sec = byId.get(r.section_id ?? "");
    if (!sec) return r;
    return { ...r, section_title: sec.title.trim(), section_color: sec.color, block_type: blockTypeForTheme(sec.title, r.block_type) };
  });
}

/**
 * Ordre d'enregistrement : bloc par bloc, dans l'ordre choisi par le coach
 * (les exercices d'un même bloc sont déjà contigus). Tri stable.
 */
export function sortBlocksByGroupOrder(blocks: BlockRow[]): BlockRow[] {
  const keyOf = (b: BlockRow) => b.section_id || legacySectionId(b.block_type);
  const order: string[] = [];
  for (const b of blocks) if (!order.includes(keyOf(b))) order.push(keyOf(b));
  return [...blocks].sort((a, b) => order.indexOf(keyOf(a)) - order.indexOf(keyOf(b)));
}
