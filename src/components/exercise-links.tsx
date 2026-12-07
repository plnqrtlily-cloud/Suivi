// Liens cliquables d'un exercice : affichés seulement par un logo de lien.

export function LinkIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 11.5a3.5 3.5 0 0 0 5 0l3-3a3.5 3.5 0 0 0-5-5l-1 1" />
      <path d="M11.5 8.5a3.5 3.5 0 0 0-5 0l-3 3a3.5 3.5 0 0 0 5 5l1-1" />
    </svg>
  );
}

export function linkHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function ExerciseLinks({ links }: { links: string[] }) {
  if (!links.length) return null;
  return (
    <span className="inline-flex items-center gap-1">
      {links.map((url, i) => (
        <a
          key={`${url}-${i}`}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          title={url}
          aria-label={`Ouvrir le lien ${linkHost(url)}`}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-moss/10 text-moss-dark hover:bg-moss/20"
        >
          <LinkIcon />
        </a>
      ))}
    </span>
  );
}
