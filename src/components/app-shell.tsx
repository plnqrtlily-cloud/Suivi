import type { ReactNode } from "react";
import type { User } from "@/lib/auth";
import { Nav } from "./nav";
import { CoachSidebar } from "./coach-sidebar";

/**
 * Cadre commun des pages partagées entre coach et athlète (séance, réglages) :
 * le coach y retrouve sa barre latérale sur ordinateur, comme partout ailleurs,
 * au lieu d'une barre du haut différente ; l'athlète garde sa barre du haut.
 */
export function AppShell({ user, activeHref, children }: { user: User; activeHref?: string; children: ReactNode }) {
  if (user.role === "coach") {
    return (
      <div className="flex min-h-screen bg-paper">
        <CoachSidebar user={user} activeHref={activeHref} />
        <div className="min-w-0 flex-1">
          <div className="lg:hidden">
            <Nav user={user} />
          </div>
          {children}
        </div>
      </div>
    );
  }
  return (
    <div className="min-h-screen bg-paper">
      <Nav user={user} />
      {children}
    </div>
  );
}
