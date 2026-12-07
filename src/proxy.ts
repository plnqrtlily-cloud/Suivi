import { NextResponse, type NextRequest } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { dbGet, withoutSchemaInit } from "@/lib/db";
import { coachRowBlocked, isAthleteSuspended } from "@/lib/access";

// Fin de l'essai gratuit (3 mois, cf. src/lib/billing.ts) : l'espace coach est
// bloqué jusqu'au paiement. Le contrôle se fait ici plutôt que dans un layout,
// qui ne se ré-exécute pas à chaque navigation et n'empêche pas les pages en
// dessous de s'exécuter. /tarifs, /settings et la déconnexion restent
// accessibles (hors matcher) pour pouvoir payer ou gérer son compte. Les
// athlètes du coach sont suspendus avec lui (page /suspendu).
//
// Rapidité : session et abonnement lus en une seule requête, et un accès
// autorisé est gardé une minute en mémoire — une navigation ne refait pas ce
// contrôle à chaque clic. Un refus n'est jamais gardé : après un paiement,
// l'accès revient tout de suite (une fin d'essai s'applique en 1 min au plus).
const DECISION_TTL_MS = 60_000;
const allowed = new Map<string, number>(); // jeton de session → valable jusqu'à

// Le proxy s'exécute près de l'utilisateur (Europe) alors que la base est aux
// États-Unis : chaque contrôle coûtait ~0,4 s de requêtes transatlantiques,
// sur chaque page, chaque préchargement et chaque clic qui enregistre — la
// mémoire ci-dessus ne sert que si la même instance resservait. Un accès
// autorisé est donc aussi gardé 5 min dans un cookie signé (lié au jeton de
// session) : le contrôle en base n'a lieu qu'une fois toutes les 5 min.
// Sans clé (base locale de développement), pas de cookie : contrôle à chaque fois.
const PASS_COOKIE = "acces_ok";
const PASS_TTL_S = 300;
const PASS_KEY = process.env.TURSO_AUTH_TOKEN ? createHmac("sha256", "rythme-acces").update(process.env.TURSO_AUTH_TOKEN).digest() : null;

function passSignature(token: string, exp: number, key: Buffer) {
  return createHmac("sha256", key).update(`${token}.${exp}`).digest("base64url");
}

function hasValidPass(value: string | undefined, token: string, key: Buffer): boolean {
  if (!value) return false;
  const [expRaw, sig] = value.split(".");
  const exp = Number(expRaw);
  if (!exp || !sig || exp * 1000 < Date.now()) return false;
  const want = Buffer.from(passSignature(token, exp, key));
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function proxy(request: NextRequest) {
  const token = request.cookies.get("session_token")?.value;
  if (!token) return NextResponse.next();

  if ((allowed.get(token) ?? 0) > Date.now()) return NextResponse.next();
  if (PASS_KEY && hasValidPass(request.cookies.get(PASS_COOKIE)?.value, token, PASS_KEY)) return NextResponse.next();

  try {
    return await withoutSchemaInit(() => checkAccess(request, token));
  } catch {
    // Base injoignable ou pas encore initialisée : la page vérifie elle-même la
    // session ; le contrôle d'abonnement sera refait à la navigation suivante.
    return NextResponse.next();
  }
}

async function checkAccess(request: NextRequest, token: string) {
  {
    const row = await dbGet<{ id: string; role: string; expires_at: string; plan: string; created_at: string; email: string; athlete_trial_start: string | null }>(
      `SELECT u.id, u.role, s.expires_at, u.plan, u.created_at, u.email, u.athlete_trial_start
       FROM app_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`,
      [token]
    );
    if (!row || new Date(row.expires_at).getTime() < Date.now()) return NextResponse.next();
    const verdict =
      row.role === "coach"
        ? coachRowBlocked(row)
          ? "blocked"
          : "ok"
        : row.role === "athlete" && (await isAthleteSuspended(row.id, row.athlete_trial_start))
          ? "suspended"
          : "ok";
    if (verdict === "blocked") {
      // Un coach garde l'accès à l'aperçu de l'espace athlète.
      if (request.nextUrl.pathname.startsWith("/athlete")) return NextResponse.next();
      return NextResponse.redirect(new URL("/tarifs?essai=termine", request.url));
    }
    if (verdict === "suspended") return NextResponse.redirect(new URL("/suspendu", request.url));
    if (allowed.size > 5000) allowed.clear();
    allowed.set(token, Date.now() + DECISION_TTL_MS);
    const res = NextResponse.next();
    if (PASS_KEY) {
      const exp = Math.floor(Date.now() / 1000) + PASS_TTL_S;
      res.cookies.set(PASS_COOKIE, `${exp}.${passSignature(token, exp, PASS_KEY)}`, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: PASS_TTL_S,
      });
    }
    return res;
  }
}

export const config = {
  matcher: ["/coach/:path*", "/workouts/:path*", "/athlete/:path*", "/sante/:path*"],
};
