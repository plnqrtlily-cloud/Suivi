import Link from "next/link";
import { isPasswordResetTokenValid } from "@/lib/auth";
import { ResetPasswordForm } from "./reset-password-form";

export default async function ResetPasswordPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  // Lien expiré ou déjà utilisé : on le dit tout de suite, plutôt qu'après
  // avoir fait taper deux fois un nouveau mot de passe.
  if (!(await isPasswordResetTokenValid(token))) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-paper px-6">
        <div className="w-full max-w-sm">
          <h1 className="mb-1 font-display text-3xl text-ink">Lien expiré</h1>
          <p className="mb-8 text-slate">Ce lien de réinitialisation n&apos;est plus valable (il sert une seule fois, pendant une heure).</p>
          <Link href="/forgot-password" className="font-semibold text-moss-dark hover:underline">
            Recevoir un nouveau lien
          </Link>
        </div>
      </main>
    );
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-6">
      <div className="w-full max-w-sm">
        <h1 className="mb-1 font-display text-3xl text-ink">Nouveau mot de passe</h1>
        <p className="mb-8 text-slate">Choisissez un nouveau mot de passe pour votre compte.</p>
        <ResetPasswordForm token={token} />
      </div>
    </main>
  );
}
