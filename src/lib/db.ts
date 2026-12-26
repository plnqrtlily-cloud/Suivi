import { createClient, type Client } from "@libsql/client";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "path";
import fs from "fs";
import { createHash } from "crypto";

// Base de données : en local (développement), fichier SQLite classique via le
// moteur libSQL embarqué — aucun compte, aucune configuration nécessaire. En
// production (déploiement Vercel), une base Turso distante est utilisée à la
// place (même dialecte SQL, seule l'URL de connexion change). C'est ce qui
// permet à cette app de fonctionner sans rien configurer en local, tout en
// étant réellement déployable en ligne sans dépendre d'un Mac — voir le README,
// section "Déploiement en ligne (Vercel + Turso)".
//
// Migration depuis better-sqlite3 (V3.1 et avant) : le dialecte SQL est
// identique (libSQL est un sur-ensemble compatible de SQLite), seule l'API est
// devenue asynchrone (obligatoire pour parler à une base distante). Les
// fonctions dbGet/dbAll/dbRun ci-dessous remplacent mécaniquement
// db.prepare(sql).get/all/run(...args) par await dbGet/dbAll/dbRun(sql, [...args]).

const isRemote = !!process.env.TURSO_DATABASE_URL;

let url: string;
if (isRemote) {
  url = process.env.TURSO_DATABASE_URL!;
} else {
  const dataDir = path.join(process.cwd(), "data");
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  url = `file:${path.join(dataDir, "app.db")}`;
}

const client: Client = createClient({
  url,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('coach','athlete')),
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  gender TEXT CHECK (gender IN ('female','male','other','prefer_not_to_say')),
  avatar_path TEXT,
  avatar_mime_type TEXT,
  accepted_terms_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Sécurité des comptes : réinitialisation de mot de passe par lien à expiration courte
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Lien coach <-> athlète, avec flux d'invitation (cf. prompt : "Flux d'invitation/liaison")
CREATE TABLE IF NOT EXISTS coach_athlete_links (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  invite_email TEXT,
  invite_token TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending','active','revoked')) DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  accepted_at TEXT
);

-- Séances / entraînements (cf. prompt : "Création d'entraînement")
CREATE TABLE IF NOT EXISTS workouts (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sport TEXT NOT NULL CHECK (sport IN ('running','cycling','hiking','swimming','climbing','strength','other')),
  category TEXT NOT NULL DEFAULT 'entrainement' CHECK (category IN ('objectif','evenement','entrainement','divers')),
  priority TEXT CHECK (priority IN ('A','B','C')),
  title TEXT NOT NULL,
  date TEXT NOT NULL,
  time TEXT,
  duration_minutes INTEGER,
  description TEXT,
  color TEXT NOT NULL DEFAULT '#1B4B4F',
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','done','not_done','partial','postponed')),
  rpe INTEGER,
  athlete_feedback TEXT,
  actual_duration_minutes INTEGER,
  -- Données réellement effectuées, saisies par l'athlète à la validation de la
  -- séance — mêmes champs que l'import manuel, demandés selon le sport (cf.
  -- StatusForm) plutôt que génériques pour tous les sports.
  distance_km REAL,
  avg_hr INTEGER,
  elevation_gain_m INTEGER,
  avg_power_w INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Blocs détaillés pour la musculation (cf. prompt : structuration en blocs)
CREATE TABLE IF NOT EXISTS workout_blocks (
  id TEXT PRIMARY KEY,
  workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  block_type TEXT NOT NULL CHECK (block_type IN (
    'warmup_mobility','warmup_plyo','warmup_proprio',
    'main','secondary','complementary','specific',
    'core','cooldown'
  )),
  exercise_name TEXT NOT NULL,
  sets INTEGER,
  reps TEXT,
  load TEXT,
  notes TEXT,
  resource_id TEXT REFERENCES resources(id) ON DELETE SET NULL,
  order_index INTEGER NOT NULL DEFAULT 0,
  -- Qualité physique travaillée par ce bloc (force max / explosivité / force-
  -- endurance / cardio) : détermine quels champs le coach renseigne par série
  -- (cf. exercise_sets.rest_seconds/rpe) et comment l'athlète doit exécuter
  -- l'exercice — un bloc "force max" et un bloc "cardio" ne se lisent pas pareil.
  training_quality TEXT CHECK (training_quality IN ('force_max','explosivite','force_endurance','cardio'))
);

-- Fil de commentaires par séance (cf. prompt : "Communication")
CREATE TABLE IF NOT EXISTS workout_comments (
  id TEXT PRIMARY KEY,
  workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  -- Vidéo d'exécution jointe par l'athlète (ou vidéo de correction par le
  -- coach) — mêmes contraintes de format/taille que la bibliothèque de
  -- ressources (cf. src/lib/storage.ts), stockage identique.
  video_path TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Mesures physiologiques dans le temps (cf. prompt : "avec historique dans le temps").
-- Pas de CHECK sur 'metric' : la liste des indicateurs (src/lib/performance-metrics.ts)
-- s'enrichit régulièrement, et SQLite ne permet pas de l'étendre par ALTER TABLE — cf.
-- migrateAthleteMeasurementsCheck ci-dessous pour les bases créées avant ce constat.
CREATE TABLE IF NOT EXISTS athlete_measurements (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Bornes de zones ajustées à la main par le coach (cf. src/lib/training-zones.ts) :
-- 4 bornes JSON par discipline, NULL = calcul automatique à partir des tests.
-- Suivi d'une blessure (point de suivi daté : douleur 0-10 et note).
CREATE TABLE IF NOT EXISTS injury_followups (
  id TEXT PRIMARY KEY,
  injury_id TEXT NOT NULL REFERENCES injuries(id) ON DELETE CASCADE,
  follow_date TEXT NOT NULL,
  pain INTEGER NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Profil de performance (onglet Notes) : qualités évaluées par le coach dans
-- 6 domaines, avec leur importance pour l'objectif ; prev_level garde le niveau
-- de l'évaluation précédente pour montrer l'évolution.
CREATE TABLE IF NOT EXISTS performance_qualities (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  name TEXT NOT NULL,
  level INTEGER NOT NULL,
  athlete_level INTEGER,
  importance INTEGER NOT NULL DEFAULT 2,
  prev_level INTEGER,
  plan TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Qualités créées par un coach (« Autre… » dans le profil de performance) :
-- gardées dans sa bibliothèque pour les lui reproposer chez tous ses athlètes,
-- toujours rangées dans l'un des 6 domaines de PROFILE_DOMAINS.
CREATE TABLE IF NOT EXISTS coach_profile_qualities (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coach_profile_qualities ON coach_profile_qualities(coach_id, domain, name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS performance_profile_meta (
  athlete_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  eval_date TEXT,
  prev_eval_date TEXT
);

CREATE TABLE IF NOT EXISTS athlete_zone_overrides (
  athlete_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  hr_json TEXT,
  pw_json TEXT,
  pace_json TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Modèles de séance réutilisables par le coach (cf. prompt : gagner le temps
-- perdu à recréer la même structure de séance semaine après semaine ou
-- athlète après athlète). Les blocs de musculation sont stockés en JSON
-- plutôt que relationnellement : un modèle n'est jamais lié à un workout_id,
-- inutile de dupliquer tout le schéma workout_blocks/exercise_sets pour ça.
CREATE TABLE IF NOT EXISTS workout_templates (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sport TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'entrainement',
  duration_minutes INTEGER,
  description TEXT,
  color TEXT NOT NULL DEFAULT '#1B4B4F',
  blocks_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Charges de référence (1RM ou équivalent) par exercice, saisies par le coach
-- à l'issue d'un test — permet de prescrire une charge en % plutôt qu'en kg
-- absolu, et de suivre la progression d'un max dans le temps (contrairement
-- au champ "load" en texte libre de exercise_sets, qui décrit une charge
-- prescrite pour une séance donnée, pas un repère testé).
CREATE TABLE IF NOT EXISTS exercise_maxes (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exercise_name TEXT NOT NULL,
  value_kg REAL NOT NULL,
  tested_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Antécédents de blessures
CREATE TABLE IF NOT EXISTS injuries (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  zone TEXT NOT NULL,
  description TEXT,
  date_start TEXT NOT NULL,
  date_end TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Fil d'échange coach/athlète propre à une blessure, une maladie ou un état
-- signalé (table injuries) : messages et repères (signalement, douleur notée,
-- guérison) dans l'ordre. read_at : lu par l'autre partie.
CREATE TABLE IF NOT EXISTS health_messages (
  id TEXT PRIMARY KEY,
  injury_id TEXT NOT NULL REFERENCES injuries(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'message',
  body TEXT,
  pain INTEGER,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_health_messages_injury ON health_messages(injury_id, created_at);

-- Journal de bord
CREATE TABLE IF NOT EXISTS journal_entries (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_date TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Cycle menstruel partagé (différenciateur produit prioritaire, cf. étude de marché).
-- Partage explicite et séparé du consentement de compte (RGPD, donnée de santé Art. 9) :
-- désactivé par défaut, l'athlète l'active elle-même.
CREATE TABLE IF NOT EXISTS cycle_entries (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_date TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('period_start','period_end','symptom_note')),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cycle_sharing_settings (
  athlete_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  share_with_coaches INTEGER NOT NULL DEFAULT 0,
  average_cycle_length_days INTEGER NOT NULL DEFAULT 28,
  average_period_length_days INTEGER NOT NULL DEFAULT 5,
  consent_given_at TEXT
);

-- Connexions à des plateformes externes (cf. prompt : résilience Garmin/Strava —
-- "ne pas coder l'architecture comme dépendante d'une seule source" + "statut de
-- synchronisation toujours visible, jamais d'échec silencieux").
CREATE TABLE IF NOT EXISTS external_connections (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('garmin','strava')),
  status TEXT NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected','connected','error')),
  last_sync_at TEXT,
  last_error TEXT,
  UNIQUE(athlete_id, provider)
);

-- Activités : import manuel (filet de sécurité indépendant de toute API tierce,
-- cf. prompt) et, plus tard, activités synchronisées automatiquement (même table,
-- "source" distingue l'origine).
CREATE TABLE IF NOT EXISTS imported_activities (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workout_id TEXT REFERENCES workouts(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','garmin','strava')),
  activity_date TEXT NOT NULL,
  activity_time TEXT,
  sport TEXT NOT NULL,
  duration_minutes INTEGER,
  distance_km REAL,
  avg_hr INTEGER,
  -- Dénivelé (rando/vélo/course), puissance moyenne (vélo) et RPE ressenti :
  -- sans RPE une activité importée ne comptait pour rien dans le bilan de
  -- charge, alors qu'elle représente un vrai entraînement pour l'athlète.
  elevation_gain_m INTEGER,
  avg_power_w INTEGER,
  rpe INTEGER,
  notes TEXT,
  -- Trace GPS d'un import GPX manuel : tableau JSON de {lat,lng}, sous-
  -- échantillonné à l'import (cf. src/lib/gpx.ts) — jamais le fichier GPX
  -- brut, pour rester léger à lire/afficher.
  route_points TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Bibliothèque de ressources du coach (cf. prompt : "Base de données : Vidéos, Tests
-- physiques, Photos, Matériel"). Le coach dépose lui-même ses propres documents.
-- Le fichier réel est stocké sur disque (data/uploads/...), cette table n'en garde
-- que les métadonnées + le chemin relatif.
CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('video','photo','equipment')),
  title TEXT NOT NULL,
  description TEXT,
  sport TEXT,
  file_path TEXT,
  mime_type TEXT,
  file_size INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Notifications in-app (cf. prompt : nouvelle séance envoyée, séance modifiée/annulée,
-- message reçu, rappel avant une compétition). Email/push nécessiteraient un service
-- externe (Resend, Web Push) non disponible dans ce prototype — voir README.
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('new_workout','workout_cancelled','workout_updated','comment','event_reminder','message')),
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Abonnements Web Push (notifications système, hors app) — un utilisateur peut
-- avoir plusieurs abonnements (plusieurs appareils/navigateurs), identifiés
-- chacun par leur endpoint unique côté navigateur.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Check-in quotidien de forme (cf. demande V2 : niveau physique/psychologique et
-- variables importantes pour un "global" du jour). Un seul check-in par athlète et
-- par jour (UNIQUE) : l'athlète peut l'ajuster plusieurs fois dans la journée, la
-- dernière valeur écrase la précédente plutôt que d'empiler des doublons.
CREATE TABLE IF NOT EXISTS daily_checkins (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  check_date TEXT NOT NULL,
  physical_level INTEGER NOT NULL CHECK (physical_level BETWEEN 1 AND 10),
  mental_level INTEGER NOT NULL CHECK (mental_level BETWEEN 1 AND 10),
  sleep_quality INTEGER NOT NULL CHECK (sleep_quality BETWEEN 1 AND 10),
  soreness INTEGER NOT NULL CHECK (soreness BETWEEN 1 AND 10),
  stress INTEGER NOT NULL CHECK (stress BETWEEN 1 AND 10),
  notes TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(athlete_id, check_date)
);
-- Séries détaillées par exercice (cf. V2.2 : inspiré des meilleures apps de suivi de
-- musculation type Strong/Hevy — chaque série a ses propres répétitions/charge,
-- plutôt qu'un seul champ "séries" global, pour permettre des séries pyramidales,
-- des montées en charge progressives, etc. Remplace l'usage des anciennes colonnes
-- sets/reps/load de workout_blocks pour les nouvelles séances (conservées pour
-- compatibilité avec des données existantes).
CREATE TABLE IF NOT EXISTS exercise_sets (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL REFERENCES workout_blocks(id) ON DELETE CASCADE,
  set_number INTEGER NOT NULL,
  reps TEXT,
  load TEXT,
  rest_seconds INTEGER,
  rpe INTEGER,
  order_index INTEGER NOT NULL DEFAULT 0
);
-- Indisponibilités personnelles de l'athlète (rendez-vous, obligations...),
-- par créneau de la journée plutôt qu'horaire précis — l'athlète les pose
-- lui-même sur son calendrier, le coach les voit pour planifier ses séances
-- autour plutôt qu'en plein dessus.
CREATE TABLE IF NOT EXISTS availability_blocks (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  time_of_day TEXT NOT NULL CHECK (time_of_day IN ('morning','midday','afternoon','evening','full_day')),
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Discussion coach <-> athlète, indépendante d'une séance précise (cf. demande V3 :
-- fonctionnalité de discussion). Scindée par paire coach/athlète puisqu'un athlète
-- peut avoir plusieurs coachs et un coach plusieurs athlètes.
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Notes privées d'un coach sur un athlète (points forts/faibles, axes de
-- travail) — jamais visibles par l'athlète, ni par un autre coach du même
-- athlète : propres au coach qui les écrit. Une ligne par paire coach/athlète,
-- mise à jour sur place plutôt qu'un historique d'entrées séparées.
-- Rappels et tâches du coach : pense-bête personnel (« rappeler à Léa de
-- refaire son test FTP »), éventuellement rattaché à un athlète et à une
-- échéance. Jamais visible par les athlètes.
-- Notes libres de l'accueil coach (à côté des tâches) : ce qu'il veut garder
-- en tête, éventuellement rattaché au club, à une équipe ou à un athlète.
-- Jamais visibles par les athlètes.
CREATE TABLE IF NOT EXISTS coach_desk_notes (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  athlete_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  team_id TEXT REFERENCES teams(id) ON DELETE CASCADE,
  for_club INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_coach_desk_notes_coach ON coach_desk_notes(coach_id);

CREATE TABLE IF NOT EXISTS coach_reminders (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  due_date TEXT,
  done_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS coach_athlete_notes (
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  strengths TEXT,
  weaknesses TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (coach_id, athlete_id)
);
-- Périodisation : découpage de la saison de l'athlète en périodes emboîtées
-- (saison > bloc > cycle). parent_id porte l'emboîtement ; il est volontairement
-- facultatif, un coach pouvant poser un cycle isolé sans avoir décrit la saison
-- entière. Les périodes peuvent se chevaucher : c'est le cas normal, un cycle
-- vivant DANS un bloc qui vit DANS une saison.
CREATE TABLE IF NOT EXISTS training_periods (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES training_periods(id) ON DELETE SET NULL,
  level TEXT NOT NULL CHECK (level IN ('saison','bloc','cycle')),
  name TEXT NOT NULL,
  focus TEXT,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  load_pattern TEXT,
  volume TEXT,
  intensity TEXT,
  objective TEXT,
  notes TEXT,
  color TEXT,
  target_workout_id TEXT REFERENCES workouts(id) ON DELETE SET NULL,
  sport_focus TEXT,
  strength_focus TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_training_periods_athlete ON training_periods(athlete_id, start_date);
-- Notes journalières du coach sur un athlète : ajoutées au fil de l'eau et
-- datées du jour d'écriture, elles forment un historique. Distinctes de
-- coach_athlete_notes (points forts / axes de travail), qui est un portrait
-- durable réécrit, pas un journal. Privées comme elles : jamais visibles par
-- l'athlète ni par un autre coach.
CREATE TABLE IF NOT EXISTS coach_note_entries (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_date TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_coach_note_entries ON coach_note_entries(coach_id, athlete_id, entry_date);
-- Équipes de sport collectif (football, rugby, handball, basketball — cf.
-- src/lib/team-sports.ts pour la liste figée et les postes par sport). Un coach
-- peut avoir plusieurs équipes nommées (ex. "U15" et "Senior"), chacune avec son
-- propre sport et son propre effectif. Distinct de coach_athlete_links, qui reste
-- le lien d'invitation/suivi individuel sous-jacent : un athlète doit déjà avoir
-- un lien actif avec le coach avant de pouvoir être ajouté à une équipe.
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sport TEXT NOT NULL CHECK (sport IN ('football','rugby','handball','basketball')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_teams_coach ON teams(coach_id);
-- Effectif d'une équipe. position n'est volontairement PAS contraint par CHECK :
-- le référentiel de postes valides dépend du sport de l'équipe (une colonne
-- d'une AUTRE table), et une contrainte CHECK SQLite ne peut pas lire une autre
-- ligne/table. La validité du poste par rapport au sport de l'équipe est donc
-- vérifiée côté action serveur (cf. src/lib/team-sports.ts, isValidPosition).
CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(team_id, athlete_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id);

-- Tests à l'effort connus (VMA, VO2max, FTP...) : codés en dur avec leur
-- formule dans src/lib/effort-tests.ts, comme TEAM_SPORTS pour les postes —
-- cette table ne stocke que les tests personnalisés qu'un coach définit pour
-- son propre matériel (aucune formule automatique n'est possible pour un test
-- que le système ne connaît pas : le coach saisit lui-même l'indicateur et la
-- valeur qui en résultent au moment de renseigner un résultat).
CREATE TABLE IF NOT EXISTS custom_effort_tests (
  id TEXT PRIMARY KEY,
  coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sport TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_custom_effort_tests_coach ON custom_effort_tests(coach_id);

-- Historique des tests passés par un athlète : données brutes saisies
-- (data_json) et indicateur résultant (result_metric/result_value), qu'il
-- s'agisse d'un test connu (test_slug renseigné) ou personnalisé
-- (custom_test_id renseigné) — un seul des deux à la fois. Le résultat est
-- répliqué dans athlete_measurements au moment de l'enregistrement (cf.
-- addEffortTestResultAction) pour que les zones d'allure/puissance/FC et les
-- statistiques de performance déjà affichées ailleurs se mettent à jour sans
-- ressaisie ; cette table garde en plus la trace du test d'origine et des
-- données brutes qui ont produit ce résultat, que athlete_measurements seule
-- ne conserve pas.
CREATE TABLE IF NOT EXISTS effort_test_results (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  test_slug TEXT,
  custom_test_id TEXT REFERENCES custom_effort_tests(id) ON DELETE SET NULL,
  test_date TEXT NOT NULL,
  data_json TEXT NOT NULL,
  result_metric TEXT NOT NULL,
  result_value REAL NOT NULL,
  device TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_effort_test_results_athlete ON effort_test_results(athlete_id);
-- Événements du calendrier (compétition, stage, rendez-vous…), partagés entre
-- l'athlète et ses coachs : chacun peut en ajouter, modifier ou supprimer, et
-- l'autre partie est notifiée (cf. src/lib/calendar-events.ts). Distincts des
-- séances (workouts), qui restent la programmation du coach.
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'autre',
  title TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  time TEXT,
  location TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_calendar_events_athlete ON calendar_events(athlete_id, start_date);
`;

let initialized: Promise<void> | null = null;

// Migrations légères pour les bases déjà déployées (locales et Turso) : la base
// existante n'a pas cette colonne (elle n'existait pas au moment où la table a été
// créée), donc CREATE TABLE IF NOT EXISTS ne suffit pas — il faut l'ajouter
// explicitement. Sans risque pour les données déjà enregistrées : ALTER TABLE ADD
// COLUMN ne touche à aucune ligne existante, il ajoute juste la colonne (vide) en
// plus. Échoue silencieusement si la colonne existe déjà (base neuve ou migration
// déjà appliquée), ce qui la rend sûre à ré-exécuter à chaque démarrage.
const MIGRATIONS: string[] = [
  // Qui a renseigné le réalisé : l'athlète lui-même, ou le coach quand
  // l'athlète lui a transmis ses infos hors application (SMS, message vocal,
  // oral à l'entraînement). Sans cette trace, un retour saisi par le coach
  // serait indiscernable d'un retour de l'athlète.
  `ALTER TABLE workouts ADD COLUMN reported_by TEXT`,
  // Charges de référence : type de variable (charge/temps/répétitions, façon
  // Garmin qui distingue durée et répétitions) + note libre. "value_kg" reste
  // le nom de colonne pour des raisons historiques mais porte désormais la
  // valeur numérique dans l'unité pertinente (kg, secondes, ou répétitions).
  `ALTER TABLE exercise_maxes ADD COLUMN value_type TEXT DEFAULT 'charge'`,
  `ALTER TABLE exercise_maxes ADD COLUMN note TEXT`,
  // Statistiques de performance : note libre, comme pour les charges de référence.
  `ALTER TABLE athlete_measurements ADD COLUMN note TEXT`,
  // Appareil sur lequel la mesure a été faite : un FTP mesuré sur ergocycle
  // n'est pas comparable à un FTP mesuré sur route, d'où l'intérêt de le
  // tracer plutôt que de mélanger des valeurs non comparables.
  `ALTER TABLE athlete_measurements ADD COLUMN device TEXT`,
  // Liens utiles ajoutés à la construction d'une séance (plan d'entraînement
  // externe, vidéo, carte de parcours…) — stockés en JSON (tableau de
  // {label, url}), comme les modèles de séances.
  `ALTER TABLE workouts ADD COLUMN links_json TEXT`,
  // Photo ou vidéo jointe à un message (cf. workout_comments.video_path, même
  // principe : le fichier est stocké par src/lib/storage.ts, seul son
  // identifiant opaque est en base).
  `ALTER TABLE messages ADD COLUMN media_path TEXT`,
  `ALTER TABLE messages ADD COLUMN media_type TEXT`,
  // Photo prise au moment de valider la séance, façon BeReal — preuve
  // spontanée plutôt qu'une image choisie après coup.
  `ALTER TABLE workouts ADD COLUMN completion_photo_path TEXT`,
  `ALTER TABLE imported_activities ADD COLUMN activity_time TEXT`,
  `ALTER TABLE imported_activities ADD COLUMN elevation_gain_m INTEGER`,
  `ALTER TABLE imported_activities ADD COLUMN avg_power_w INTEGER`,
  `ALTER TABLE imported_activities ADD COLUMN rpe INTEGER`,
  `ALTER TABLE workout_blocks ADD COLUMN training_quality TEXT`,
  `ALTER TABLE exercise_sets ADD COLUMN rest_seconds INTEGER`,
  `ALTER TABLE exercise_sets ADD COLUMN rpe INTEGER`,
  `ALTER TABLE imported_activities ADD COLUMN route_points TEXT`,
  `ALTER TABLE workouts ADD COLUMN distance_km REAL`,
  // Périodisation : contenu dominant d'une période, par discipline (« PMA + 30/30 »
  // pour le sport, « Force max » pour la musculation). Affiché en lignes sous les
  // périodes sur la frise, pour lire d'un coup d'œil ce que chaque bloc travaille.
  `ALTER TABLE training_periods ADD COLUMN sport_focus TEXT`,
  `ALTER TABLE training_periods ADD COLUMN strength_focus TEXT`,
  `ALTER TABLE workout_blocks ADD COLUMN rep_type TEXT DEFAULT 'reps'`,
  `ALTER TABLE workouts ADD COLUMN intervals_json TEXT`,
  `ALTER TABLE workout_blocks ADD COLUMN circuit_id TEXT`,
  `ALTER TABLE workout_blocks ADD COLUMN circuit_rounds INTEGER`,
  `ALTER TABLE users ADD COLUMN sports_json TEXT`,
  // Jeton secret d'abonnement au calendrier : permet à Google Agenda / Apple
  // Calendrier de récupérer le flux .ics sans session connectée (ces clients
  // interrogent l'URL depuis leurs serveurs). Révocable en le régénérant.
  `ALTER TABLE users ADD COLUMN calendar_token TEXT`,
  // Brouillon : colonne dédiée plutôt qu'un statut supplémentaire, la contrainte
  // CHECK sur workouts.status imposerait de reconstruire la table (cf. la
  // migration de availability_blocks plus haut). Une séance en brouillon est
  // invisible pour l'athlète tant que le coach ne la publie pas.
  `ALTER TABLE workouts ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0`,
  // Musculation en trois niveaux : bloc (échauffement/corps/gainage/retour au
  // calme) > série (groupe d'exercices répété N fois, colonnes circuit_*) >
  // exercice. La récupération ENTRE séries appartient à la série ; celle entre
  // exercices est déjà portée par exercise_sets.rest_seconds.
  `ALTER TABLE workout_blocks ADD COLUMN circuit_rest_seconds INTEGER`,
  // RIR (répétitions en réserve) : complémentaire du RPE, très utilisé en
  // musculation pour doser l'effort sans passer par un pourcentage.
  `ALTER TABLE exercise_sets ADD COLUMN rir INTEGER`,
  `ALTER TABLE workouts ADD COLUMN avg_hr INTEGER`,
  `ALTER TABLE workouts ADD COLUMN elevation_gain_m INTEGER`,
  `ALTER TABLE workouts ADD COLUMN avg_power_w INTEGER`,
  `ALTER TABLE workout_comments ADD COLUMN video_path TEXT`,
  // Offre du coach : 'free' (limité en nombre d'athlètes, cf. src/lib/billing.ts)
  // ou 'pro' (illimité) — bascule manuelle pour l'instant, aucune facturation
  // automatisée (cf. page /tarifs, contact par email).
  `ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'`,
  // Essai Pro (30 jours, une seule fois) : NULL = jamais démarré. La date de
  // fin ne se stocke pas — elle se recalcule à la volée (cf. computePlanStatus
  // dans billing.ts), même logique que l'expiration des sessions déjà en place
  // dans getCurrentUser (pas de tâche cron nécessaire).
  `ALTER TABLE users ADD COLUMN trial_started_at TEXT`,
  // Identifiant client Stripe, renseigné à la première session de paiement
  // aboutie (cf. src/lib/stripe.ts, webhook checkout.session.completed) —
  // permet de retrouver le coach quand Stripe notifie plus tard l'annulation
  // ou l'échec de paiement d'un abonnement (customer.subscription.*), ces
  // événements ne portant que l'identifiant client, pas l'identifiant coach.
  `ALTER TABLE users ADD COLUMN stripe_customer_id TEXT`,
  // Test à l'effort ponctuel, hors référentiel (cf. EFFORT_TEST_CATALOG) et hors
  // tests personnalisés réutilisables (custom_effort_tests) : le coach tape
  // juste le nom du test qu'il vient de faire passer, sans le déclarer à
  // l'avance. Renseigné seulement quand test_slug et custom_test_id sont tous
  // les deux NULL (cf. addEffortTestResultAction).
  `ALTER TABLE effort_test_results ADD COLUMN custom_label TEXT`,
  // Pièce jointe (photo/vidéo/document) : un coach reçoit souvent le résultat
  // d'un test sous forme de capture d'écran de son tableur ou d'une photo de
  // la feuille imprimée par le laboratoire — plus rapide à joindre qu'à
  // retranscrire champ par champ. Même mécanisme de stockage que les autres
  // pièces jointes de l'app (cf. src/lib/storage.ts).
  `ALTER TABLE effort_test_results ADD COLUMN attachment_path TEXT`,
  `ALTER TABLE effort_test_results ADD COLUMN attachment_mime_type TEXT`,
  `ALTER TABLE effort_test_results ADD COLUMN attachment_name TEXT`,
  // Une soumission de test peut produire plusieurs lignes (un indicateur
  // calculé + plusieurs mesures directes, ex. FTP + poids + FC max + équilibre
  // de pédalage) — sans identifiant commun, l'historique ne pouvait les
  // afficher/supprimer que ligne par ligne, sans lien visible entre elles.
  // NULL sur les lignes déjà en base (tolérable : elles restent affichables
  // individuellement, seul le regroupement par lot ne s'applique pas à elles).
  `ALTER TABLE effort_test_results ADD COLUMN batch_id TEXT`,
  // Qui a saisi l'entrée : NULL = l'athlète lui-même (ou un import Garmin/
  // Strava), sinon l'identifiant du coach qui l'a renseignée à sa place
  // (séance déjà faite racontée à l'oral, indisponibilité transmise par
  // message). Permet d'afficher « renseigné par … » et de laisser le coach
  // corriger/supprimer ce qu'il a lui-même saisi, sans toucher au reste.
  `ALTER TABLE imported_activities ADD COLUMN created_by TEXT`,
  `ALTER TABLE availability_blocks ADD COLUMN created_by TEXT`,
  // RPE visé par le coach, distinct du RPE réellement ressenti (rpe) : sans lui,
  // le calendrier ne peut pas comparer prévu et réalisé ni estimer la charge prévue.
  `ALTER TABLE workouts ADD COLUMN planned_rpe INTEGER`,
  // Objectifs chiffrés propres à la discipline (distance, dénivelé, allure ou
  // puissance cible, cadence, bassin, voies…) et variante (VTT, trail, home
  // trainer…) : un JSON plutôt qu'une colonne par sport.
  `ALTER TABLE workouts ADD COLUMN plan_json TEXT`,
  // Portrait du coach en cinq rubriques (contexte, objectifs, contraintes,
  // ce qui marche = strengths, points de vigilance = weaknesses) et type des
  // notes datées (entretien, observation, décision) pour les filtrer.
  `ALTER TABLE coach_athlete_notes ADD COLUMN context TEXT`,
  `ALTER TABLE coach_athlete_notes ADD COLUMN objectives TEXT`,
  `ALTER TABLE coach_athlete_notes ADD COLUMN constraints TEXT`,
  `ALTER TABLE coach_note_entries ADD COLUMN kind TEXT`,
  // Rappels façon Apple : heure, notes, drapeau et priorité (0 à 3).
  `ALTER TABLE coach_reminders ADD COLUMN due_time TEXT`,
  `ALTER TABLE coach_reminders ADD COLUMN notes TEXT`,
  `ALTER TABLE coach_reminders ADD COLUMN flagged INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE coach_reminders ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`,
  // Tâches de l'accueil coach : « en cours » entre à faire et fait (fait =
  // done_at renseigné), et cible club ou équipe en plus d'un athlète.
  `ALTER TABLE coach_reminders ADD COLUMN in_progress INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE coach_reminders ADD COLUMN team_id TEXT`,
  `ALTER TABLE coach_reminders ADD COLUMN for_club INTEGER NOT NULL DEFAULT 0`,
  // Invitation personnalisée : prénom de l'athlète, mot du coach et date du
  // dernier envoi par e-mail (pour « Renvoyer »).
  `ALTER TABLE coach_athlete_links ADD COLUMN invite_first_name TEXT`,
  `ALTER TABLE coach_athlete_links ADD COLUMN invite_message TEXT`,
  `ALTER TABLE coach_athlete_links ADD COLUMN invite_sent_at TEXT`,
  // Statuts de séance : « partielle » disparaît (une séance écourtée est
  // réalisée, la durée réelle et le retour disent le reste) ; le coach valide
  // désormais le retour de l'athlète (coach_validated_at).
  `ALTER TABLE workouts ADD COLUMN coach_validated_at TEXT`,
  // Nom d'origine d'un document joint à un message (affiché et proposé au téléchargement).
  `ALTER TABLE messages ADD COLUMN media_name TEXT`,
  // Mesures nommées par le coach (« Autre… ») : nom et unité propres à la mesure.
  `ALTER TABLE athlete_measurements ADD COLUMN label TEXT`,
  `ALTER TABLE athlete_measurements ADD COLUMN unit TEXT`,
  // Tests à l'effort : protocole suivi et résultats complémentaires libres.
  `ALTER TABLE effort_test_results ADD COLUMN protocol TEXT`,
  `ALTER TABLE effort_test_results ADD COLUMN extras_json TEXT`,
  // Charges de référence : répétitions réalisées, pour estimer le 1RM.
  `ALTER TABLE exercise_maxes ADD COLUMN reps INTEGER`,
  // Blessures détaillées : partie du corps + côté (le libellé reste dans zone),
  // type, douleur 0-10, retour prévu, consignes et impact par sport (JSON).
  `ALTER TABLE injuries ADD COLUMN body_part TEXT`,
  `ALTER TABLE injuries ADD COLUMN side TEXT`,
  `ALTER TABLE injuries ADD COLUMN injury_type TEXT`,
  `ALTER TABLE injuries ADD COLUMN pain INTEGER`,
  `ALTER TABLE injuries ADD COLUMN return_date TEXT`,
  `ALTER TABLE injuries ADD COLUMN advice TEXT`,
  `ALTER TABLE injuries ADD COLUMN impact_json TEXT`,
  // Auto-évaluation du profil de performance : demande du coach et dernière saisie de l'athlète.
  `ALTER TABLE performance_profile_meta ADD COLUMN self_requested_at TEXT`,
  `ALTER TABLE performance_profile_meta ADD COLUMN self_eval_date TEXT`,
  `UPDATE workouts SET status = 'done' WHERE status = 'partial'`,
  // Signalement par l'athlète depuis l'onglet + : blessure, maladie ou état,
  // possibilité de s'entraîner (normal / gene / stop), médecin vu, et qui l'a
  // signalé (l'athlète lui-même ou le coach).
  `ALTER TABLE injuries ADD COLUMN category TEXT DEFAULT 'blessure'`,
  `ALTER TABLE injuries ADD COLUMN training_impact TEXT`,
  `ALTER TABLE injuries ADD COLUMN doctor_seen INTEGER`,
  `ALTER TABLE injuries ADD COLUMN reported_by TEXT`,
  // Note d'entretien du coach (texte mis en forme, HTML produit par l'éditeur).
  `ALTER TABLE coach_athlete_notes ADD COLUMN interview_html TEXT`,
  // Essai côté athlète (cf. src/lib/access.ts) : début de la période passée
  // avec des coachs non abonnés. Remis à zéro dès qu'un coach payant le suit.
  `ALTER TABLE users ADD COLUMN athlete_trial_start TEXT`,
  // Entraînement renseigné dans le calendrier partagé (type « entrainement ») :
  // sport et durée prévue (cf. src/lib/calendar-events.ts).
  `ALTER TABLE calendar_events ADD COLUMN sport TEXT`,
  `ALTER TABLE calendar_events ADD COLUMN duration_minutes INTEGER`,
  // Tempo d'exécution d'un exercice de musculation, ex. « 3-1-1-0 »
  // (excentrique-pause-concentrique-pause, en secondes).
  `ALTER TABLE workout_blocks ADD COLUMN tempo TEXT`,
  // Séance « à placer » : proposée par le coach pour une semaine (flex_week =
  // lundi), l'athlète choisit le jour. flex_placed = 0 tant qu'elle attend dans
  // le bac (date = le lundi, sans valeur), 1 une fois placée ; NULL pour une
  // séance ordinaire. Les vues par date filtrent COALESCE(flex_placed, 1) = 1.
  `ALTER TABLE workouts ADD COLUMN flex_week TEXT`,
  `ALTER TABLE workouts ADD COLUMN flex_placed INTEGER`,
  // Type d'exercice saisi librement par le coach (« Exercice principal »,
  // « Unilatéral », « Excentrique »…). block_type ne sert plus qu'au rangement
  // par partie de séance (échauffement, corps, gainage, retour au calme).
  `ALTER TABLE workout_blocks ADD COLUMN exercise_type TEXT`,
  // Type de VTT d'une sortie vélo (enduro, vttae, dh, dirt, ou « mtb » pour un
  // VTT sans type précisé ; cf. src/lib/mtb.ts). NULL : vélo de route / autre.
  `ALTER TABLE imported_activities ADD COLUMN discipline TEXT`,
  `ALTER TABLE calendar_events ADD COLUMN discipline TEXT`,
  // Dénivelé positif prévu d'un entraînement (VTT, vélo, course, rando).
  `ALTER TABLE calendar_events ADD COLUMN elevation_gain_m INTEGER`,
  // Lien d'un parcours (Strava, Komoot…) et temps total (pauses comprises ;
  // la durée déjà enregistrée est le temps effectif, en mouvement).
  `ALTER TABLE calendar_events ADD COLUMN route_url TEXT`,
  `ALTER TABLE workouts ADD COLUMN route_url TEXT`,
  `ALTER TABLE workouts ADD COLUMN elapsed_minutes INTEGER`,
  `ALTER TABLE imported_activities ADD COLUMN route_url TEXT`,
  `ALTER TABLE imported_activities ADD COLUMN elapsed_minutes INTEGER`,
  // Réparation : des séances à jour fixé modifiées ont été marquées « à placer
  // pas encore placée » par erreur et avaient disparu du calendrier.
  `UPDATE workouts SET flex_placed = NULL WHERE flex_week IS NULL AND flex_placed = 0`,
  // Journal de bord fusionné avec les notes du calendrier : chaque entrée
  // devient une note (même identifiant, même jour, même texte).
  `INSERT INTO calendar_events (id, athlete_id, author_id, updated_by, kind, title, start_date, end_date, notes, created_at)
   SELECT j.id, j.athlete_id, j.athlete_id, j.athlete_id, 'note',
          CASE WHEN length(replace(j.content, char(10), ' ')) > 60 THEN substr(replace(j.content, char(10), ' '), 1, 57) || '…' ELSE replace(j.content, char(10), ' ') END,
          substr(j.entry_date, 1, 10), substr(j.entry_date, 1, 10),
          CASE WHEN length(j.content) > 60 OR instr(j.content, char(10)) > 0 THEN j.content ELSE NULL END,
          j.created_at
   FROM journal_entries j WHERE j.id NOT IN (SELECT id FROM calendar_events)`,
  `DELETE FROM journal_entries WHERE id IN (SELECT id FROM calendar_events)`,
  // Indisponibilité : motif (stage, entraînement, santé, règles, autre) et
  // note libre, en plus de la précision (reason).
  `ALTER TABLE availability_blocks ADD COLUMN kind TEXT`,
  `ALTER TABLE availability_blocks ADD COLUMN notes TEXT`,
  // Séance ajoutée par l'athlète lui-même (NULL : programmée par le coach).
  `ALTER TABLE workouts ADD COLUMN created_by TEXT`,
  // Blocs libres de musculation : thématique et couleur choisies par le coach.
  `ALTER TABLE workout_blocks ADD COLUMN section_id TEXT`,
  `ALTER TABLE workout_blocks ADD COLUMN section_title TEXT`,
  `ALTER TABLE workout_blocks ADD COLUMN section_color TEXT`,
  // Liens cliquables ajoutés par le coach sur un exercice (tableau JSON d'URL).
  `ALTER TABLE workout_blocks ADD COLUMN links_json TEXT`,
  // Séance « à placer » sur une période choisie par le coach (du … au …),
  // pas forcément une semaine entière. NULL : du lundi flex_week au dimanche
  // (séances à placer d'avant). Cf. src/lib/flex-range.ts.
  `ALTER TABLE workouts ADD COLUMN flex_from TEXT`,
  `ALTER TABLE workouts ADD COLUMN flex_to TEXT`,
  // Séances de musculation d'avant les blocs libres : chaque exercice rejoint
  // le bloc de sa partie d'origine (même titre, même couleur qu'à l'écran,
  // même identifiant que lorsque l'éditeur les reprend). Ni les exercices, ni
  // les séries, ni les charges, ni les retours ne changent.
  `UPDATE workout_blocks SET
     section_title = CASE
       WHEN block_type IN ('warmup_mobility', 'warmup_plyo', 'warmup_proprio') THEN 'Échauffement'
       WHEN block_type = 'core' THEN 'Gainage'
       WHEN block_type = 'cooldown' THEN 'Retour au calme'
       ELSE 'Corps de séance' END,
     section_color = CASE
       WHEN block_type IN ('warmup_mobility', 'warmup_plyo', 'warmup_proprio') THEN '#c25a2e'
       WHEN block_type = 'core' THEN '#6a4cc0'
       WHEN block_type = 'cooldown' THEN '#2b7fb0'
       ELSE '#1b4b4f' END,
     section_id = 'part:' || CASE
       WHEN block_type IN ('warmup_mobility', 'warmup_plyo', 'warmup_proprio') THEN 'Échauffement'
       WHEN block_type = 'core' THEN 'Gainage'
       WHEN block_type = 'cooldown' THEN 'Retour au calme'
       ELSE 'Corps de séance' END
   WHERE section_id IS NULL`,
  // Index des recherches les plus fréquentes (séances d'un athlète sur une
  // période, exercices et séries d'une séance, messages, notifications…) :
  // sans eux, chaque page relisait les tables entières, de plus en plus
  // lentement à mesure que les données s'accumulent.
  `CREATE INDEX IF NOT EXISTS idx_workouts_athlete_date ON workouts(athlete_id, date)`,
  `CREATE INDEX IF NOT EXISTS idx_workouts_coach_date ON workouts(coach_id, date)`,
  `CREATE INDEX IF NOT EXISTS idx_workouts_athlete_flex ON workouts(athlete_id, flex_week)`,
  `CREATE INDEX IF NOT EXISTS idx_workout_blocks_workout ON workout_blocks(workout_id, order_index)`,
  `CREATE INDEX IF NOT EXISTS idx_exercise_sets_block ON exercise_sets(block_id, order_index)`,
  `CREATE INDEX IF NOT EXISTS idx_workout_comments_workout ON workout_comments(workout_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_app_sessions_user ON app_sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_links_coach ON coach_athlete_links(coach_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_links_athlete ON coach_athlete_links(athlete_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(coach_id, athlete_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_athlete ON messages(athlete_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_imported_athlete_date ON imported_activities(athlete_id, activity_date)`,
  `CREATE INDEX IF NOT EXISTS idx_availability_athlete_date ON availability_blocks(athlete_id, date)`,
  `CREATE INDEX IF NOT EXISTS idx_exercise_maxes_athlete ON exercise_maxes(athlete_id, exercise_name)`,
  `CREATE INDEX IF NOT EXISTS idx_injuries_athlete ON injuries(athlete_id)`,
  `CREATE INDEX IF NOT EXISTS idx_measurements_athlete ON athlete_measurements(athlete_id, recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_resources_coach ON resources(coach_id)`,
  `CREATE INDEX IF NOT EXISTS idx_templates_coach ON workout_templates(coach_id)`,
  `CREATE INDEX IF NOT EXISTS idx_reminders_coach ON coach_reminders(coach_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cycle_entries_athlete ON cycle_entries(athlete_id, entry_date)`,
  `CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id)`,
];

// SQLite ne permet pas de modifier une contrainte CHECK existante par ALTER
// TABLE : quand 'full_day' a été ajouté aux créneaux valides après le premier
// déploiement de availability_blocks, les bases déjà créées avaient la
// contrainte figée sans cette valeur. Reconstruit la table (renommer/copier/
// supprimer) uniquement si nécessaire — vérifié via sqlite_master plutôt
// qu'un indicateur séparé, donc sans risque à rejouer à chaque démarrage.
async function migrateAvailabilityBlocksCheck(): Promise<void> {
  try {
    const info = await client.execute(
      `SELECT sql FROM sqlite_master WHERE type='table' AND name='availability_blocks'`
    );
    const ddl = info.rows[0]?.sql as string | undefined;
    if (!ddl || ddl.includes("full_day")) return; // table absente ou déjà migrée
    await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS availability_blocks_new (
        id TEXT PRIMARY KEY,
        athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        time_of_day TEXT NOT NULL CHECK (time_of_day IN ('morning','midday','afternoon','evening','full_day')),
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO availability_blocks_new SELECT * FROM availability_blocks;
      DROP TABLE availability_blocks;
      ALTER TABLE availability_blocks_new RENAME TO availability_blocks;
    `);
  } catch {
    // Best effort — en cas d'échec, la contrainte reste stricte mais aucune donnée n'est perdue.
  }
}

// Même contrainte SQLite qu'au-dessus (CHECK non modifiable par ALTER TABLE) :
// 'workout_updated' a été ajouté aux types de notification après le premier
// déploiement de la table notifications.
async function migrateNotificationsCheck(): Promise<void> {
  try {
    const info = await client.execute(`SELECT sql FROM sqlite_master WHERE type='table' AND name='notifications'`);
    const ddl = info.rows[0]?.sql as string | undefined;
    if (!ddl || ddl.includes("workout_updated")) return;
    await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS notifications_new (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN ('new_workout','workout_cancelled','workout_updated','comment','event_reminder','message')),
        title TEXT NOT NULL,
        body TEXT,
        link TEXT,
        read_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO notifications_new SELECT * FROM notifications;
      DROP TABLE notifications;
      ALTER TABLE notifications_new RENAME TO notifications;
    `);
  } catch {
    // Best effort — en cas d'échec, la contrainte reste stricte mais aucune donnée n'est perdue.
  }
}

// Même contrainte SQLite qu'au-dessus : la liste des indicateurs de performance
// (src/lib/performance-metrics.ts) s'est étendue bien au-delà des sept valeurs
// d'origine (seuil lactique, puis toute la série vélo/course ajoutée ensuite) —
// sur une base créée avant cet ajout, la CHECK figée rejetait l'insertion de
// tout nouvel indicateur. On la supprime purement et simplement : la validité
// du champ est déjà garantie côté formulaire (select) plutôt que par la base.
async function migrateAthleteMeasurementsCheck(): Promise<void> {
  try {
    const info = await client.execute(
      `SELECT sql FROM sqlite_master WHERE type='table' AND name='athlete_measurements'`
    );
    const ddl = info.rows[0]?.sql as string | undefined;
    if (!ddl || !ddl.includes("CHECK")) return; // table absente ou déjà migrée
    await client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS athlete_measurements_new (
        id TEXT PRIMARY KEY,
        athlete_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        metric TEXT NOT NULL,
        value REAL NOT NULL,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
        note TEXT,
        device TEXT
      );
      INSERT INTO athlete_measurements_new SELECT * FROM athlete_measurements;
      DROP TABLE athlete_measurements;
      ALTER TABLE athlete_measurements_new RENAME TO athlete_measurements;
    `);
  } catch {
    // Best effort — en cas d'échec, la contrainte reste stricte mais aucune donnée n'est perdue.
  }
}

// Empreinte du schéma : change dès qu'une table ou une migration est ajoutée.
// Elle est enregistrée en base après une initialisation complète ; tant
// qu'elle n'a pas bougé, un démarrage à froid ne coûte qu'une requête au lieu
// d'une centaine d'allers-retours vers Turso (CREATE TABLE + chaque ALTER).
const SCHEMA_VERSION = createHash("sha1")
  .update(SCHEMA_SQL)
  .update(MIGRATIONS.join("\n"))
  .update("checks-v1")
  .digest("hex")
  .slice(0, 16);

async function init(): Promise<void> {
  const t0 = Date.now();
  try {
    const rs = await client.execute(`SELECT v FROM _schema_meta WHERE k = 'version'`);
    if (rs.rows[0]?.v === SCHEMA_VERSION) {
      if (isRemote) console.log(`[db] schéma à jour (${Date.now() - t0} ms) · région ${process.env.VERCEL_REGION ?? "?"} · base ${tursoRegion()}`);
      return;
    }
  } catch {
    // Table absente : première initialisation sur cette base.
  }
  await fullInit();
  await client.execute(`CREATE TABLE IF NOT EXISTS _schema_meta (k TEXT PRIMARY KEY, v TEXT)`);
  await client.execute({ sql: `INSERT INTO _schema_meta (k, v) VALUES ('version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, args: [SCHEMA_VERSION] });
  if (isRemote) console.log(`[db] schéma initialisé (${Date.now() - t0} ms) · région ${process.env.VERCEL_REGION ?? "?"} · base ${tursoRegion()}`);
}

// Région de la base d'après son hôte (…-org.aws-eu-west-1.turso.io), pour
// vérifier qu'elle est proche des fonctions Vercel — jamais l'URL entière.
function tursoRegion(): string {
  const m = url.match(/\.((?:aws|gcp|fly|azure)-[a-z0-9-]+)\.turso\.io/);
  return m ? m[1] : "inconnue";
}

async function fullInit(): Promise<void> {
  await client.executeMultiple(SCHEMA_SQL);
  await migrateAvailabilityBlocksCheck();
  await migrateNotificationsCheck();
  await migrateAthleteMeasurementsCheck();
  for (const migration of MIGRATIONS) {
    try {
      await client.execute(migration);
    } catch {
      // Colonne déjà présente — migration déjà appliquée, rien à faire.
    }
  }
}

// À appeler (et attendre) avant toute requête — memoized, donc le coût
// d'initialisation du schéma n'est payé qu'une seule fois par instance serveur.
export async function ready(): Promise<Client> {
  if (!initialized) initialized = init();
  await initialized;
  return client;
}

// Le proxy (src/proxy.ts) s'exécute près de l'utilisateur, loin de la base :
// chaque aller-retour y coûte ~0,15 s. Il ne doit donc jamais lancer la mise à
// jour du schéma (une centaine de requêtes, ~15 s depuis l'Europe après un
// déploiement) ; il ne lit que des tables toujours présentes, et ce sont les
// pages, exécutées près de la base, qui mettent le schéma à jour.
const skipSchemaInit = new AsyncLocalStorage<boolean>();
export function withoutSchemaInit<T>(fn: () => Promise<T>): Promise<T> {
  return skipSchemaInit.run(true, fn);
}
async function conn(): Promise<Client> {
  return skipSchemaInit.getStore() ? client : ready();
}

export async function dbGet<T = any>(sql: string, args: any[] = []): Promise<T | undefined> {
  const db = await conn();
  const rs = await db.execute({ sql, args });
  const row = rs.rows[0];
  // Les lignes renvoyées par le client libSQL ne sont pas de vrais objets JS
  // (indices numériques + méthodes en plus des colonnes) — on les transforme en
  // objets plain pour pouvoir les passer sans avertissement à un composant client.
  return row === undefined ? undefined : ({ ...(row as any) } as T);
}

export async function dbAll<T = any>(sql: string, args: any[] = []): Promise<T[]> {
  const db = await conn();
  const rs = await db.execute({ sql, args });
  return rs.rows.map((row) => ({ ...(row as any) })) as T[];
}

export interface RunResult {
  rowsAffected: number;
  lastInsertRowid?: bigint;
}

export async function dbRun(sql: string, args: any[] = []): Promise<RunResult> {
  const db = await conn();
  const rs = await db.execute({ sql, args });
  return { rowsAffected: rs.rowsAffected, lastInsertRowid: rs.lastInsertRowid };
}

// Exécute plusieurs requêtes en une seule transaction (utilisé là où l'ancien
// code better-sqlite3 s'appuyait sur l'atomicité implicite de plusieurs
// db.prepare(...).run() synchrones à la suite, ex. suppression en cascade
// manuelle ou insertions liées).
export async function dbBatch(statements: { sql: string; args?: any[] }[]): Promise<void> {
  const db = await conn();
  await db.batch(
    statements.map((s) => ({ sql: s.sql, args: s.args || [] })),
    "write"
  );
}

export default client;
