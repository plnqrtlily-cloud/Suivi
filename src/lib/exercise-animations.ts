// Animations d'exercices (bonhomme schématique, GIF 16:9) livrées avec l'application,
// importables en un clic dans la bibliothèque du coach (cf. importExerciseAnimationsAction).
// Les fichiers sont dans public/exercise-animations/ (générés par
// scripts/animations/build.py) : servis tels quels par le CDN, sans passer par
// une fonction serveur — affichage immédiat, même sur un téléphone lent.
export const EXERCISE_ANIMATIONS_SPORT = "Préparation physique";

// Version des animations (scripts/animations/) : à augmenter à chaque refonte.
// Change l'adresse des GIF (les téléphones ne réaffichent pas l'ancienne image
// en cache) et fait remplacer les copies déjà importées par les coachs.
export const ANIMATIONS_REVISION = 3;

/** Adresse publique (CDN) d'une animation livrée. */
export function animationUrl(file: string) {
  return `/exercise-animations/${file}?v=${ANIMATIONS_REVISION}`;
}

/** Fichier livré correspondant à un chemin « bundled:… » enregistré en base. */
export function bundledFileOf(filePath: string | null | undefined): string | null {
  if (!filePath?.startsWith("bundled:")) return null;
  const file = filePath.slice("bundled:".length).split("?")[0];
  const a = EXERCISE_ANIMATIONS.find((x) => x.file === file || x.previousFiles?.includes(file));
  return a ? a.file : null;
}

/**
 * Adresse à afficher pour le fichier d'une ressource : l'animation livrée
 * directement depuis le CDN quand c'en est une, sinon le fichier du coach.
 */
export function resourceFileUrl(r: { id: string; file_path?: string | null; title?: string | null; description?: string | null }) {
  const bundled = bundledFileOf(r.file_path);
  if (bundled) return animationUrl(bundled);
  // Copie importée d'une version précédente, pas encore remplacée : on montre
  // déjà la version actuelle.
  const a = r.title ? EXERCISE_ANIMATIONS.find((x) => isOutdatedAnimation(x, { title: r.title!, description: r.description ?? null, file_path: r.file_path })) : undefined;
  return a ? animationUrl(a.file) : `/api/resources/file/${r.id}`;
}

/** Chemin enregistré en base pour une animation livrée avec l'application. */
export function bundledPath(a: { file: string }) {
  return `bundled:${a.file}?v=${ANIMATIONS_REVISION}`;
}

export const EXERCISE_ANIMATIONS: { file: string; title: string; description: string; previousDescriptions?: string[]; previousFiles?: string[] }[] = [
  { file: "fente-genou-mur.gif", title: "Fente genou-mur", description: "Le genou avance vers le mur, talon collé au sol (Échauffement A · Mini-séance DH)" },
  { file: "worlds-greatest-stretch.gif", title: "World's greatest stretch", description: "Fente basse, une main au sol, l'autre bras monte vers le ciel (Échauffement A)" },
  { file: "squat-profond-rotation.gif", title: "Squat profond + rotation thoracique", description: "En bas du squat, un bras monte en ouvrant le buste (Échauffement A)" },
  { file: "pont-fessier.gif", title: "Pont fessier", description: "Pousser dans les talons, 2 s en haut, épaules au sol (Échauffement A)" },
  { file: "rotation-externe-elastique.gif", title: "Rotation externe à l'élastique", description: "Coudes au corps, les avant-bras s'ouvrent vers l'extérieur (Échauffement A · Séance B)" },
  { file: "equilibre-une-jambe.gif", title: "Équilibre sur une jambe", description: "Genou libre levé, bassin stable (semaine 2 : yeux fermés) (Échauffement A · Mini-séance DH)" },
  { file: "step-down-lent.gif", title: "Step-down lent", description: "Descendre en 3 s sur une jambe, le talon libre effleure le sol (Échauffement A)" },
  { file: "saut-sur-box.gif", title: "Saut sur box", description: "Élan des bras, réception douce et tenue 2 s sur la box (Échauffement A)" },
  { file: "sauts-verticaux.gif", title: "Sauts verticaux enchaînés", description: "Petits sauts réactifs, réception sur l'avant du pied (Échauffement A (semaine 2))" },
  { file: "goblet-squat.gif", title: "Goblet squat", description: "Descente en 3 s, 1 s en bas, talons au sol (Séance A · exercice principal)" },
  {
    file: "cou-isometrique-allonge.gif",
    // Fichiers des versions précédentes : nouveau nom à chaque refonte, pour que
    // téléphones et navigateurs ne réaffichent pas l'ancienne image en cache.
    previousFiles: ["cou-isometrique.gif"],
    title: "Cou en isométrie",
    description: "Allongé sur le dos, genoux fléchis : menton rentré, la tête se décolle et reste hors du sol (Séance A · Mini-séance DH)",
    // Ancienne version (debout, la main pousse sur la tête) : remplacée chez les
    // coachs qui l'avaient importée (cf. importExerciseAnimationsAction).
    previousDescriptions: ["La main pousse, la tête ne bouge pas (avant, arrière, côtés) (Séance A · Mini-séance DH)"],
  },
  { file: "rowing-haltere.gif", title: "Rowing haltère un bras", description: "Dos plat, le coude monte vers la hanche (Séance A)" },
  { file: "developpe-halteres.gif", title: "Développé haltères", description: "Allongée sur le banc, on pousse vers le plafond (Séance A)" },
  { file: "split-squat-genou-en-avant.gif", title: "Split squat genou en avant", description: "Pied avant sur cale, genou loin devant, talon avant collé (Séance A)" },
  { file: "pallof-press.gif", title: "Pallof press", description: "Mains poussées devant, le buste ne tourne pas (Séance A)" },
  { file: "souleve-de-terre-jambes-tendues.gif", title: "Soulevé de terre jambes tendues", description: "Hanches en arrière, dos plat, haltères près des jambes (Séance A (technique) · Séance B (principal))" },
  { file: "dead-bug.gif", title: "Dead bug", description: "Bas du dos plaqué, bras et jambe opposés s'allongent (Finisher A)" },
  { file: "copenhagen.gif", title: "Copenhagen (levier court)", description: "Genou du dessus sur le banc, le bassin monte et s’aligne (Finisher A)" },
  { file: "farmer-walk.gif", title: "Farmer walk", description: "Une charge dans chaque main, épaules basses, buste droit (Finisher A)" },
  { file: "charniere-hanche-baton.gif", title: "Charnière de hanche au bâton", description: "Le bâton reste collé à la tête, au haut du dos et au bassin (Échauffement B)" },
  { file: "90-90-hanches.gif", title: "90/90 de hanches", description: "Genoux à 90°, on bascule les deux jambes d’un côté à l’autre (Échauffement B)" },
  { file: "passage-de-baton.gif", title: "Passage de bâton", description: "Bras tendus, prise large : de devant les hanches à derrière (Échauffement B)" },
  { file: "pont-une-jambe.gif", title: "Pont sur une jambe", description: "Jambe libre tendue, le bassin reste horizontal (Échauffement B)" },
  { file: "y-t-w.gif", title: "Y-T-W à plat ventre", description: "Bras en Y, puis en T, puis en W, omoplates serrées (Échauffement B)" },
  { file: "souleve-de-terre-une-jambe.gif", title: "Soulevé de terre sur une jambe", description: "Buste et jambe arrière descendent ensemble, en ligne (Échauffement B)" },
  { file: "planche-touches-epaule.gif", title: "Planche avec touches d'épaule", description: "Une main touche l'épaule opposée, le bassin ne bouge pas (Échauffement B)" },
  { file: "saut-en-longueur.gif", title: "Saut en longueur", description: "Élan des bras, réception tenue sur les deux pieds (Échauffement B)" },
  { file: "lancer-medecine-ball.gif", title: "Lancer de médecine-ball contre un mur", description: "Pousser fort depuis la poitrine, rattraper, recommencer (Échauffement B)" },
  { file: "tractions-assistees.gif", title: "Tractions assistées", description: "Partir bras tendus, le menton passe la barre (Séance B)" },
  { file: "developpe-militaire-un-bras.gif", title: "Développé militaire haltère, un bras", description: "Gainage serré, on pousse au-dessus de la tête sans se pencher (Séance B)" },
  { file: "hip-thrust.gif", title: "Hip thrust", description: "Haut du dos sur le banc, 1 s en haut, menton rentré (Séance B)" },
  { file: "goblet-squat-pause.gif", title: "Goblet squat pause, genoux en avant", description: "2 s en bas, genoux poussés vers l’avant, talons au sol (Séance B (technique))" },
  { file: "suspension-barre.gif", title: "Suspension à la barre", description: "Épaules actives, tenir le plus longtemps possible (Finisher B)" },
  { file: "suitcase-carry.gif", title: "Suitcase carry", description: "Une charge dans une seule main, le buste ne penche pas (Finisher B)" },
  { file: "mollets-une-jambe.gif", title: "Mollets sur une jambe", description: "Monter haut sur la pointe, redescendre lentement (Finisher B)" },
  { file: "planche-laterale.gif", title: "Planche latérale", description: "Corps aligné de la tête aux pieds, bassin haut (Séance B)" },
  { file: "pince-de-disques.gif", title: "Pince de disques", description: "Disques serrés entre les doigts, bras le long du corps (Mini-séance DH)" },
  // Ajouts : prévention de l'épaule et des chutes (VTT enduro), muscu haut et bas du corps.
  { file: "rotation-interne-poulie.gif", title: "Rotation interne à la poulie", description: "Coude collé au corps, l'avant-bras vient devant le ventre (Prévention épaule)" },
  { file: "elevation-full-can.gif", title: "Élévation full can", description: "Bras à 30° devant le corps, pouces vers le haut, jusqu'à hauteur d'épaule (Prévention épaule)" },
  { file: "low-row-elastique.gif", title: "Low row à l'élastique", description: "Les coudes reculent le long du corps, épaules basses (Prévention épaule)" },
  { file: "serratus-punch.gif", title: "Serratus punch à l'élastique", description: "Bras tendu, le poing part loin devant en avançant l'omoplate (Prévention épaule)" },
  { file: "bird-dog.gif", title: "Bird dog", description: "À quatre pattes, bras et jambe opposés s'allongent, bassin immobile (Gainage)" },
  { file: "gainage-ours.gif", title: "Gainage de l'ours", description: "À quatre pattes, les genoux décollent de 3 cm, dos plat (Gainage)" },
  { file: "hollow-hold.gif", title: "Hollow hold", description: "Épaules et jambes décollées, bas du dos plaqué au sol (Gainage)" },
  { file: "extensions-poignet.gif", title: "Extensions de poignet", description: "Avant-bras posé sur la cuisse, seul le poignet monte et descend (Prévention avant-bras)" },
  { file: "cercles-genoux.gif", title: "Cercles de genoux", description: "Mains sur les genoux, petits cercles dans un sens puis dans l'autre (Échauffement)" },
  { file: "sauts-sur-disques.gif", title: "Sauts sur disques", description: "Pieds joints, sauter sur le disque et revenir le plus vite possible (Échauffement · plio)" },
  { file: "developpe-explosif-elastique.gif", title: "Développé explosif à l'élastique", description: "Pousser le plus vite possible depuis la poitrine, retour contrôlé (Échauffement · plio haut du corps)" },
  { file: "rotation-explosive-elastique.gif", title: "Rotation explosive à l'élastique", description: "Bras tendus, le buste tourne d'un coup puis bloque (Échauffement · plio haut du corps)" },
  { file: "landmine-press.gif", title: "Landmine press un bras", description: "Pousser en diagonale vers le haut et l'avant, sans passer au-dessus de la tête (Haut du corps)" },
  { file: "tractions-trx.gif", title: "Tractions TRX (rowing inversé)", description: "Corps gainé, la poitrine monte vers les mains (Haut du corps)" },
  { file: "leg-extension.gif", title: "Leg extension", description: "Cuisse collée au siège, tendre la jambe puis redescendre lentement (Bas du corps)" },
];

/**
 * Ressource du coach importée depuis une version précédente de cette animation :
 * même titre, description d'origine (ancienne ou actuelle — sinon le coach l'a
 * personnalisée et on n'y touche pas) et fichier différent de la version actuelle.
 */
export function isOutdatedAnimation(
  a: (typeof EXERCISE_ANIMATIONS)[number],
  r: { title: string; description: string | null; file_path?: string | null }
) {
  if (r.title !== a.title || !r.description) return false;
  if (![a.description, ...(a.previousDescriptions ?? [])].includes(r.description)) return false;
  return r.file_path !== bundledPath(a);
}

/** Animations déjà importées par le coach mais dans une version remplacée depuis. */
export function outdatedAnimations(resources: { title: string; description: string | null; file_path?: string | null }[]) {
  return EXERCISE_ANIMATIONS.filter((a) => resources.some((r) => isOutdatedAnimation(a, r)));
}
