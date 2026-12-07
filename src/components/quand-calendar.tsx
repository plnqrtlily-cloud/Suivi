"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getMonthGrid, monthLabel } from "@/lib/dates";
import type { Period } from "@/lib/flex-range";

// « Quand ? » d'une séance, en un seul calendrier :
//  - un clic (ou un toucher) sur un jour le fixe ; un second clic le retire ;
//  - appuyer et glisser sur plusieurs jours pose une période : la séance est
//    « à placer » par l'athlète, le jour de son choix dans cette période.
// On peut mêler jours fixés et périodes : une séance est créée par jour fixé
// et une par période. En modification (`single`), une seule date ou période.

export interface QuandValue {
  days: string[];
  periods: Period[];
}

const DAY_LETTERS = ["L", "M", "M", "J", "V", "S", "D"];
// Appui long au doigt avant de pouvoir glisser (sinon c'est un défilement).
const HOLD_MS = 280;

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const sortPair = (a: string, b: string): Period => (a <= b ? { from: a, to: b } : { from: b, to: a });

export function QuandCalendar({
  value,
  onChange,
  single = false,
}: {
  value: QuandValue;
  onChange: (v: QuandValue) => void;
  /** Une seule date ou une seule période (modification d'une séance). */
  single?: boolean;
}) {
  const first = [...value.days, ...value.periods.map((p) => p.from)].sort()[0] ?? todayISO();
  const [viewYear, setViewYear] = useState(Number(first.slice(0, 4)));
  const [viewMonth, setViewMonth] = useState(Number(first.slice(5, 7)));
  const today = todayISO();

  // Glisser en cours : premier jour touché et jour survolé.
  type Drag = { anchor: string; hover: string; active: boolean } | null;
  const [drag, setDragState] = useState<Drag>(null);
  const dragRef = useRef<Drag>(null);
  // État du glisser lu par les écouteurs (doigt, souris) sans attendre l'affichage.
  const setDrag = useCallback((d: Drag) => {
    dragRef.current = d;
    setDragState(d);
  }, []);
  const valueRef = useRef(value);
  useLayoutEffect(() => {
    valueRef.current = value;
  });
  const touch = useRef<{ anchor: string; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const lastTouch = useRef(0);
  const grid = useRef<HTMLDivElement>(null);

  const cells = getMonthGrid(viewYear, viewMonth);
  const daySet = new Set(value.days);
  const periodOf = (d: string) => value.periods.find((p) => d >= p.from && d <= p.to) ?? null;
  const preview = drag?.active ? sortPair(drag.anchor, drag.hover) : null;

  function shiftMonth(delta: number) {
    const d = new Date(viewYear, viewMonth - 1 + delta, 1);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth() + 1);
  }

  // Clic simple : fixe le jour, ou le retire s'il l'était. Dans une période,
  // le clic retire la période entière.
  function tap(date: string) {
    const v = valueRef.current;
    const inPeriod = v.periods.find((p) => date >= p.from && date <= p.to);
    if (inPeriod) return onChange({ ...v, periods: v.periods.filter((p) => p !== inPeriod) });
    if (v.days.includes(date)) return onChange({ ...v, days: v.days.filter((d) => d !== date) });
    if (single) return onChange({ days: [date], periods: [] });
    onChange({ ...v, days: [...v.days, date].sort() });
  }

  // Fin du glisser : la période remplace les jours fixés qu'elle couvre et
  // fusionne avec les périodes qu'elle chevauche.
  function commit(a: string, b: string) {
    if (a === b) return tap(a);
    let p = sortPair(a, b);
    if (single) return onChange({ days: [], periods: [p] });
    const v = valueRef.current;
    const keep: Period[] = [];
    for (const q of v.periods) {
      if (q.to < p.from || q.from > p.to) keep.push(q);
      else p = { from: q.from < p.from ? q.from : p.from, to: q.to > p.to ? q.to : p.to };
    }
    onChange({
      days: v.days.filter((d) => d < p.from || d > p.to),
      periods: [...keep, p].sort((x, y) => (x.from < y.from ? -1 : 1)),
    });
  }

  // Souris : relâcher n'importe où termine le glisser.
  useEffect(() => {
    if (!drag || touch.current) return;
    const up = () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d) return;
      if (d.active) commit(d.anchor, d.hover);
      else tap(d.anchor);
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!drag]);

  // Doigt : tant que l'appui long n'a pas pris, la page défile normalement ;
  // une fois pris, le glisser ne fait plus défiler.
  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    const move = (e: TouchEvent) => {
      const t = e.touches[0];
      const tc = touch.current;
      if (!tc || !t) return;
      const d = dragRef.current;
      if (!d) {
        if (Math.hypot(t.clientX - tc.x, t.clientY - tc.y) > 8) {
          clearTimeout(tc.timer);
          touch.current = null;
        }
        return;
      }
      e.preventDefault();
      const date = (document.elementFromPoint(t.clientX, t.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-date]")?.dataset.date;
      if (date && date !== d.hover) setDrag({ ...d, hover: date, active: d.active || date !== d.anchor });
    };
    el.addEventListener("touchmove", move, { passive: false });
    return () => el.removeEventListener("touchmove", move);
  }, [setDrag]);

  function touchStart(e: React.TouchEvent, date: string) {
    const t = e.touches[0];
    if (touch.current) clearTimeout(touch.current.timer);
    touch.current = {
      anchor: date,
      x: t.clientX,
      y: t.clientY,
      timer: setTimeout(() => {
        navigator.vibrate?.(12);
        setDrag({ anchor: date, hover: date, active: false });
      }, HOLD_MS),
    };
  }

  function touchEnd(e: React.TouchEvent) {
    const tc = touch.current;
    touch.current = null;
    lastTouch.current = Date.now();
    if (!tc) return;
    clearTimeout(tc.timer);
    // Pas de clic ni de souris émulés après le doigt.
    e.preventDefault();
    const d = dragRef.current;
    setDrag(null);
    if (d?.active) commit(d.anchor, d.hover);
    else tap(tc.anchor);
  }

  return (
    <div className="rounded-2xl border border-line bg-white p-4">
      <p className="mb-2 text-center text-xs text-slate">
        {single ? "Touchez le jour, ou appuyez et glissez sur une période." : "Touchez un ou plusieurs jours, ou appuyez et glissez sur une période."}
      </p>

      <div className="mb-2 flex items-center justify-between">
        <button type="button" aria-label="Mois précédent" onClick={() => shiftMonth(-1)} className="flex h-8 w-8 items-center justify-center rounded-full text-slate hover:bg-paper-dim hover:text-ink">
          ‹
        </button>
        <p className="text-sm font-semibold capitalize text-ink-soft">{monthLabel(viewYear, viewMonth)}</p>
        <button type="button" aria-label="Mois suivant" onClick={() => shiftMonth(1)} className="flex h-8 w-8 items-center justify-center rounded-full text-slate hover:bg-paper-dim hover:text-ink">
          ›
        </button>
      </div>

      <div className="mb-1 grid grid-cols-7">
        {DAY_LETTERS.map((l, i) => (
          <span key={i} className="text-center text-[10px] uppercase text-slate">
            {l}
          </span>
        ))}
      </div>
      <div ref={grid} className="grid select-none grid-cols-7 gap-y-1" style={{ WebkitTouchCallout: "none" }} onContextMenu={(e) => e.preventDefault()}>
        {cells.map((cell, idx) => {
          const col = idx % 7;
          const fixed = daySet.has(cell.date);
          const band = preview && cell.date >= preview.from && cell.date <= preview.to ? { ...preview, previewing: true } : (() => {
            const p = periodOf(cell.date);
            return p ? { ...p, previewing: false } : null;
          })();
          // Bande de la période : arrondie à ses extrémités et en bout de ligne.
          const capL = band && (cell.date === band.from || col === 0);
          const capR = band && (cell.date === band.to || col === 6);
          const isAnchor = drag && !drag.active && drag.anchor === cell.date;
          return (
            <button
              key={cell.date}
              type="button"
              data-date={cell.date}
              aria-pressed={fixed || !!band}
              aria-label={cell.date}
              onMouseDown={(e) => {
                if (e.button !== 0 || Date.now() - lastTouch.current < 800) return;
                e.preventDefault();
                setDrag({ anchor: cell.date, hover: cell.date, active: false });
              }}
              onMouseEnter={() => {
                const d = dragRef.current;
                if (d && d.hover !== cell.date) setDrag({ ...d, hover: cell.date, active: d.active || cell.date !== d.anchor });
              }}
              onTouchStart={(e) => touchStart(e, cell.date)}
              onTouchEnd={touchEnd}
              onTouchCancel={() => {
                if (touch.current) clearTimeout(touch.current.timer);
                touch.current = null;
                setDrag(null);
              }}
              // Clavier (Entrée / Espace) : comme un clic.
              onClick={(e) => {
                if (e.detail === 0) tap(cell.date);
              }}
              className="relative flex h-9 items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-moss"
            >
              {band && (
                <span
                  aria-hidden
                  className={`absolute inset-y-0.5 left-0 right-0 ${band.previewing ? "bg-[#cfe3df]" : "bg-[#d7e8e5]"} ${capL ? "left-0.5 rounded-l-full" : ""} ${capR ? "right-0.5 rounded-r-full" : ""}`}
                />
              )}
              <span
                className={`relative flex h-8 w-8 items-center justify-center rounded-full text-[13px] font-semibold transition-colors ${
                  fixed && !band
                    ? "bg-moss-dark text-white"
                    : band
                      ? cell.date === band.from || cell.date === band.to
                        ? "bg-[#2f6f69] text-white"
                        : cell.inMonth
                          ? "text-ink"
                          : "text-slate/60"
                      : isAnchor
                        ? "bg-[#e3eeed] text-ink"
                        : !cell.inMonth
                          ? "text-slate/40 hover:bg-paper-dim"
                          : cell.date === today
                            ? "text-[#a4492a] hover:bg-paper-dim"
                            : "text-ink hover:bg-paper-dim"
                }`}
              >
                {cell.day}
              </span>
            </button>
          );
        })}
      </div>

      {/* Légende. */}
      <div className="mt-3 border-t border-line pt-3">
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-slate">
          <span className="flex items-center gap-1.5">
            <span className="h-3 w-3 rounded-full bg-moss-dark" /> Jour fixé
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-3 w-6 rounded-full bg-[#d7e8e5]" /> Période : l&apos;athlète choisit le jour
          </span>
        </div>
      </div>
    </div>
  );
}
