// Déroulé d'une séance de musculation, tel que l'athlète le voit : blocs
// colorés (thématique choisie par le coach, ou partie d'une ancienne séance),
// séries en dégradé de la couleur du bloc, et pour chaque exercice son
// tableau de séries ; toucher un exercice ouvre sa fiche détaillée.
// Utilisé par la page de la séance et par le calendrier du coach, pour que
// le coach voie exactement la même chose que son athlète.

import { sectionColorsOf, sectionKeyOf, sectionTitleOf, seriesShade } from "@/lib/block-parts";
import { Linkify } from "@/components/linkify";
import { resourceFileUrl } from "@/lib/exercise-animations";
import { ExerciseDetailButton, type ExerciseDetailData } from "@/app/workouts/[id]/exercise-detail";
import { animationFor, loadInKg, tempoPhases } from "@/lib/exercise-detail";
import { ExerciseLinks } from "@/components/exercise-links";

const BLOCK_TITLES: Record<string, string> = {
  warmup_mobility: "Échauffement — Mobilité",
  warmup_plyo: "Échauffement — Pliométrie",
  warmup_proprio: "Échauffement — Proprioception",
  main: "Corps de séance — Exercice principal",
  secondary: "Corps de séance — Exercice secondaire",
  complementary: "Corps de séance — Exercice complémentaire",
  specific: "Corps de séance — Exercice spécifique",
  core: "Gainage",
  cooldown: "Retour au calme",
};

// Partie de la séance, suivie du type d'exercice saisi par le coach (ou, pour
// les séances d'avant la saisie libre, du libellé de l'ancienne liste).
const GROUP_OF: Record<string, string> = {
  warmup_mobility: "Échauffement",
  warmup_plyo: "Échauffement",
  warmup_proprio: "Échauffement",
  main: "Corps de séance",
  secondary: "Corps de séance",
  complementary: "Corps de séance",
  specific: "Corps de séance",
  core: "Gainage",
  cooldown: "Retour au calme",
};
/**
 * Type d'exercice affiché sous la thématique du bloc. Les anciennes séances
 * passées en blocs n'ont pas de type saisi : on reprend le libellé de
 * l'ancienne liste (« Exercice principal », « Mobilité »…).
 */
function exerciseTypeOf(b: { block_type: string; exercise_type?: string | null }): string {
  if (b.exercise_type == null) return BLOCK_TITLES[b.block_type]?.split(" — ")[1] ?? "";
  return b.exercise_type.trim();
}

function blockTitle(b: { block_type: string; exercise_type?: string | null }): string {
  if (b.exercise_type == null) return BLOCK_TITLES[b.block_type] ?? "";
  const g = GROUP_OF[b.block_type] ?? "";
  const t = b.exercise_type.trim();
  return t && t.toLowerCase() !== g.toLowerCase() ? `${g} — ${t}` : g;
}


/** Récupération lisible : « 45 s », « 2 min », « 1 min 30 ». */
function restLabel(sec: number): string {
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return r ? `${m} min ${String(r).padStart(2, "0")}` : `${m} min`;
}

/** Forme courte pour le tableau des séries : « 45 s », « 2' », « 2'30 ». */
function restShort(sec: number): string {
  if (sec < 60) return `${sec} s`;
  const r = sec % 60;
  return `${Math.floor(sec / 60)}'${r ? String(r).padStart(2, "0") : ""}`;
}

/** Liens cliquables d'un exercice (tableau JSON d'URL http(s)). */
function linksOf(b: { links_json?: string | null }): string[] {
  try {
    const v = b.links_json ? JSON.parse(b.links_json) : [];
    return Array.isArray(v) ? v.filter((u) => typeof u === "string" && /^https?:\/\//.test(u)) : [];
  } catch {
    return [];
  }
}

/**
 * `blocks` : exercices de la séance dans l'ordre (workout_blocks avec leurs
 * séries `exerciseSets` et, s'il y en a, la ressource de démonstration
 * `resource_*`). `maxes` : maxima de l'athlète par exercice (charges en %).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function StrengthSession({ blocks, maxes }: { blocks: any[]; maxes: Record<string, number> }) {
  const strengthMaxes = maxes;
  return (
    <div className="flex flex-col gap-3">
      {(() => {
  const segments: { circuitId: string | null; rounds?: number; blocks: any[] }[] = [];
  for (const b of blocks) {
    const last = segments[segments.length - 1];
    if (b.circuit_id && last && last.circuitId === b.circuit_id && sectionKeyOf(last.blocks[0]) === sectionKeyOf(b)) {
      last.blocks.push(b);
    } else {
      segments.push({ circuitId: b.circuit_id || null, rounds: b.circuit_rounds, blocks: [b] });
    }
  }

  // Contexte de série de chaque exercice (lettre, tours, récup, exercices enchaînés).
  const seriesOf = new Map<string, ExerciseDetailData["series"]>();
  let letter = 0;
  for (const seg of segments) {
    if (!seg.circuitId) continue;
    const L = String.fromCharCode(65 + letter++);
    for (const b of seg.blocks)
      seriesOf.set(b.id, {
        label: `Série ${L}`,
        rounds: seg.rounds || 1,
        restSeconds: seg.blocks[0]?.circuit_rest_seconds || null,
        others: seg.blocks.filter((o: any) => o.id !== b.id).map((o: any) => o.exercise_name),
      });
  }
  const detailOf = (b: any): ExerciseDetailData => {
    const maxKg = strengthMaxes[b.exercise_name] ? Math.round(strengthMaxes[b.exercise_name] * 10) / 10 : null;
    const anim = b.resource_id ? null : animationFor(b.exercise_name);
    return {
      name: b.exercise_name,
      blockTitle: b.section_id ? [sectionTitleOf(b), exerciseTypeOf(b)].filter(Boolean).join(" — ") : blockTitle(b),
      partColor: sectionColorsOf(b).color,
      // « Qualité travaillée » retirée : plus affichée, même sur les anciennes séances.
      qualityLabel: null,
      qualityTip: null,
      repType: b.rep_type === "time" ? "time" : "reps",
      tempo: b.tempo ? { raw: b.tempo, phases: tempoPhases(b.tempo) } : null,
      coachNotes: b.notes || null,
      series: seriesOf.get(b.id) ?? null,
      maxKg: (b.exerciseSets || []).some((st: any) => st.load && loadInKg(st.load, maxKg)) ? maxKg : null,
      sets: (b.exerciseSets || []).map((st: any) => ({
        n: st.set_number,
        reps: st.reps || null,
        load: st.load || null,
        loadKg: st.load ? loadInKg(st.load, maxKg) : null,
        rest: st.rest_seconds || null,
        rpe: st.rpe || null,
        rir: st.rir ?? null,
      })),
      demo: b.resource_id
        ? {
            kind: b.resource_type === "video" ? "video" : "image",
            url: resourceFileUrl({ id: b.resource_id, file_path: b.resource_file_path, title: b.resource_title, description: b.resource_description }),
            mime: b.resource_mime_type || undefined,
            title: b.resource_title || b.exercise_name,
            caption: b.resource_description || null,
            builtIn: false,
          }
        : anim
          ? { kind: "image", url: anim.url, title: anim.title, caption: anim.description, builtIn: true }
          : null,
    };
  };

  // La démonstration (GIF, vidéo) ne s'affiche plus dans la liste :
  // elle s'ouvre en touchant l'exercice, dans sa fiche détaillée.
  const renderBlock = (b: any) => {
    const detail = detailOf(b);
    const pc = sectionColorsOf(b);
    // Bloc libre : sa thématique est déjà en tête ; on n'affiche que le type d'exercice.
    const label = b.section_id ? exerciseTypeOf(b) : blockTitle(b);
    return (
    <div key={b.id} className="border-l-[3px] pl-3" style={{ borderColor: pc.color }}>
    <ExerciseDetailButton data={detail}>
      {label && <p className="text-xs font-semibold uppercase tracking-wide" style={{ color: pc.color }}>{label}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium text-ink underline decoration-moss/40 decoration-dotted underline-offset-4">{b.exercise_name}</p>
        {detail.demo && (
          <span className="inline-flex items-center gap-1 rounded-full bg-moss/10 px-2 py-0.5 text-[10px] font-semibold text-moss-dark">
            <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden><path d="M2 1l7 4-7 4z" fill="currentColor" /></svg>
            Voir le mouvement
          </span>
        )}
        <ExerciseLinks links={linksOf(b)} />
      </div>
      {b.tempo && (
        <p className="mt-0.5 text-[13px] text-ink-soft">
          <b className="font-semibold text-ink">Tempo {b.tempo}</b>
          <span className="text-slate"> · descente – pause – montée – pause (s)</span>
        </p>
      )}
      {b.exerciseSets?.length > 0 && (() => {
        /* En-têtes explicites : sans eux, « 10 » et « 60 » se
           ressemblent et rien ne dit lequel est la charge. Les
           colonnes vides sont masquées pour que tout tienne sur
           un téléphone (le RPE ne doit pas être coupé). */
        const sets = b.exerciseSets as any[];
        const has = (k: string) => sets.some((s) => s[k] !== null && s[k] !== undefined && s[k] !== "");
        const cols = { load: has("load"), rest: has("rest_seconds"), rpe: has("rpe"), rir: has("rir") };
        const th = "px-1.5 py-1 text-left font-semibold";
        return (
          <div className="mt-2 overflow-x-auto rounded-xl border border-line">
            <table className="w-full text-[13px] sm:text-sm">
              <thead>
                <tr className="bg-paper-dim text-[10px] uppercase tracking-wider text-slate">
                  <th className={th}>N°</th>
                  <th className={th}>{b.rep_type === "time" ? "Durée" : "Rép."}</th>
                  {cols.load && <th className={th}>Charge</th>}
                  {cols.rest && <th className={th}>Repos</th>}
                  {cols.rpe && <th className={th}>RPE</th>}
                  {cols.rir && <th className={th}>RIR</th>}
                </tr>
              </thead>
              <tbody>
                {sets.map((s: any) => (
                  <tr key={s.id} className="border-t border-line">
                    <td className="px-1.5 py-1.5 font-medium text-ink-soft">{s.set_number}</td>
                    <td className="whitespace-nowrap px-1.5 py-1.5 font-semibold text-ink">
                      {b.rep_type === "time" ? "⏱ " : ""}
                      {s.reps || "—"}
                    </td>
                    {cols.load && <td className="whitespace-nowrap px-1.5 py-1.5 text-ink">{s.load || "—"}</td>}
                    {cols.rest && <td className="whitespace-nowrap px-1.5 py-1.5 text-slate">{s.rest_seconds ? restShort(s.rest_seconds) : "—"}</td>}
                    {cols.rpe && <td className="px-1.5 py-1.5 font-semibold text-ink">{s.rpe || "—"}</td>}
                    {cols.rir && <td className="px-1.5 py-1.5 font-semibold text-ink">{s.rir ?? "—"}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })()}
      {b.notes && <p className="whitespace-pre-line text-sm text-ink-soft"><Linkify text={b.notes} /></p>}
    </ExerciseDetailButton>
    </div>
    );
  };

  // Chaque bloc (thématique choisie par le coach, ou ancienne
  // partie) a sa couleur, avec un intitulé quand il commence.
  let prevKey: string | null = null;
  let blockNo = 0;
  // Rang de chaque série dans son bloc, pour le dégradé de couleur.
  const seriesRank = new Map<string, { i: number; n: number }>();
  const perSection = new Map<string, string[]>();
  for (const seg of segments) {
    if (!seg.circuitId) continue;
    const k = sectionKeyOf(seg.blocks[0]);
    perSection.set(k, [...(perSection.get(k) ?? []), seg.circuitId]);
  }
  for (const ids of perSection.values()) ids.forEach((id, i) => seriesRank.set(id, { i, n: ids.length }));
  return segments.map((segment, i) => {
    const first = segment.blocks[0] ?? { block_type: "main" };
    const key = sectionKeyOf(first);
    const pc = sectionColorsOf(first);
    if (key !== prevKey) blockNo++;
    const header =
      key !== prevKey ? (
        <div className={`flex items-center gap-2 ${i > 0 ? "mt-3" : ""}`}>
          <span className="rounded-full px-3 py-1 text-[11px] font-bold uppercase tracking-wider" style={{ background: pc.bg, color: pc.color }}>
            {sectionTitleOf(first) || `Bloc ${blockNo}`}
          </span>
          <span className="h-px flex-1" style={{ background: pc.line }} />
        </div>
      ) : null;
    prevKey = key;
    if (!segment.circuitId)
      return (
        <div key={`s${i}`} className="flex flex-col gap-3">
          {header}
          {segment.blocks.map(renderBlock)}
        </div>
      );
    return (
      <div key={segment.circuitId} className="flex flex-col gap-3">
      {header}
      <div
        className="rounded-xl border-2 border-dashed p-3"
        style={(() => {
          const r = seriesRank.get(segment.circuitId) ?? { i: 0, n: 1 };
          const sh = seriesShade(pc.color, r.i, r.n);
          return { borderColor: sh.border, background: sh.bg };
        })()}
      >
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm font-semibold" style={{ color: pc.color }}>
          <span>Série × {segment.rounds || 1}</span>
          {segment.blocks[0]?.circuit_rest_seconds ? (
            <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-ink-soft">
              récup. {restLabel(segment.blocks[0].circuit_rest_seconds)} entre séries
            </span>
          ) : null}
          {segment.blocks.length > 1 && (
            <span className="text-[11px] font-normal text-ink-soft">
              {segment.blocks.length} exercices enchaînés
            </span>
          )}
        </p>
        <div className="flex flex-col gap-3">{segment.blocks.map(renderBlock)}</div>
      </div>
      </div>
    );
  });
      })()}
    </div>
  );
}
