// Parties d'une séance de musculation et leur couleur, pour les repérer d'un
// coup d'œil (séance, fiche d'exercice, formulaire de construction).
export type BlockPart = "Échauffement" | "Corps de séance" | "Gainage" | "Retour au calme";

export const PART_OF_BLOCK_TYPE: Record<string, BlockPart> = {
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

export const PART_COLORS: Record<BlockPart, { color: string; bg: string; line: string }> = {
  Échauffement: { color: "#c25a2e", bg: "#fdf1ea", line: "#f0c3ab" },
  "Corps de séance": { color: "#1b4b4f", bg: "#e8f1f0", line: "#b4cfcc" },
  Gainage: { color: "#6a4cc0", bg: "#f2eefc", line: "#d3c8f2" },
  "Retour au calme": { color: "#2b7fb0", bg: "#e9f3fa", line: "#bcdaee" },
};

export function partOf(blockType: string): BlockPart {
  return PART_OF_BLOCK_TYPE[blockType] ?? "Corps de séance";
}

export function partColors(blockType: string) {
  return PART_COLORS[partOf(blockType)];
}

// ---------- Blocs libres ----------
// Le coach ajoute autant de blocs qu'il veut, nomme lui-même leur thématique
// (échauffement, corps de séance…) et chaque bloc reçoit sa propre couleur.
// Les séances d'avant (sans bloc) gardent leurs parties d'origine.

export interface BlockColors {
  color: string;
  bg: string;
  line: string;
}

export const BLOCK_PALETTE: BlockColors[] = [
  { color: "#1b4b4f", bg: "#e8f1f0", line: "#b4cfcc" },
  { color: "#c25a2e", bg: "#fdf1ea", line: "#f0c3ab" },
  { color: "#6a4cc0", bg: "#f2eefc", line: "#d3c8f2" },
  { color: "#2b7fb0", bg: "#e9f3fa", line: "#bcdaee" },
  { color: "#5a7d2b", bg: "#f1f6e9", line: "#cddcb6" },
  { color: "#b03a6b", bg: "#fbedf3", line: "#ecc0d3" },
  { color: "#a8730e", bg: "#fbf4e3", line: "#ead39a" },
  { color: "#4a5a6a", bg: "#eef1f4", line: "#c8d0d8" },
];

export const BLOCK_THEME_SUGGESTIONS = [
  "Échauffement",
  "Activation",
  "Mobilité",
  "Pliométrie",
  "Proprioception",
  "Corps de séance",
  "Force",
  "Puissance",
  "Circuit",
  "Gainage",
  "Prévention",
  "Retour au calme",
];

export function paletteFor(color: string | null | undefined): BlockColors {
  const c = (color || "").toLowerCase();
  return BLOCK_PALETTE.find((p) => p.color === c) ?? { color: c || BLOCK_PALETTE[0].color, bg: `${c}14`, line: `${c}55` };
}

/** Première couleur de la palette pas encore prise par un bloc. */
export function nextBlockColor(used: string[]): string {
  const taken = new Set(used.map((u) => u.toLowerCase()));
  return (BLOCK_PALETTE.find((p) => !taken.has(p.color)) ?? BLOCK_PALETTE[used.length % BLOCK_PALETTE.length]).color;
}

type SectionLike = { block_type: string; section_id?: string | null; section_title?: string | null; section_color?: string | null };

/** Identifiant du bloc d'un exercice (ancienne séance : sa partie). */
export function sectionKeyOf(b: SectionLike): string {
  return b.section_id || `part:${partOf(b.block_type)}`;
}
export function sectionTitleOf(b: SectionLike): string {
  return b.section_id ? (b.section_title ?? "").trim() : partOf(b.block_type);
}
export function sectionColorsOf(b: SectionLike): BlockColors {
  return b.section_id ? paletteFor(b.section_color) : partColors(b.block_type);
}

/**
 * Type technique d'un exercice d'après la thématique du bloc : l'échauffement
 * et le retour au calme restent repérables (ils ne comptent pas dans les
 * séries de travail, par exemple).
 */
export function blockTypeForTheme(title: string, current?: string): string {
  const t = (title || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  let type = "main";
  if (/retour au calme|etirement|recup|cool ?down/.test(t)) type = "cooldown";
  else if (/pliometr|plyo/.test(t) && /echauff|activation/.test(t)) type = "warmup_plyo";
  else if (/proprio|equilibre/.test(t) && /echauff|activation/.test(t)) type = "warmup_proprio";
  else if (/echauff|activation|mobilite|warm ?up/.test(t)) type = "warmup_mobility";
  else if (/gainage|core/.test(t)) type = "core";
  // Garder la nuance d'origine (secondaire, complémentaire…) si la partie est la même.
  if (current && partOf(current) === partOf(type)) return current;
  return type;
}

/** Couleur mêlée de blanc : t = 0 → la couleur, t = 1 → blanc. */
export function mixWithWhite(hex: string, t: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const ch = (v: number) => Math.round(v + (255 - v) * Math.min(1, Math.max(0, t)))
    .toString(16)
    .padStart(2, "0");
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}

/**
 * Nuance d'une série dans son bloc : dégradé de la couleur du bloc, de la
 * plus soutenue (1re série) à la plus claire (dernière).
 */
export function seriesShade(color: string, index: number, count: number): { accent: string; border: string; bg: string } {
  const step = count > 1 ? index / (count - 1) : 0;
  return {
    accent: mixWithWhite(color, 0.05 + 0.5 * step),
    border: mixWithWhite(color, 0.55 + 0.25 * step),
    bg: mixWithWhite(color, 0.8 + 0.15 * step),
  };
}
