"use client";

import dynamic from "next/dynamic";

// L'éditeur d'entretien (Tiptap) est lourd : chargé à part, après l'affichage
// de la fiche athlète, pour que le calendrier et les autres onglets
// s'affichent et réagissent plus vite.
export const InterviewPanelLazy = dynamic(() => import("./interview-panel").then((m) => m.InterviewPanel), {
  ssr: false,
  loading: () => <div className="min-h-[240px] rounded-2xl bg-white" aria-busy="true" />,
});
