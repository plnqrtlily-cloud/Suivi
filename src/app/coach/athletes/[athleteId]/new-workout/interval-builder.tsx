// Types des séances structurées enregistrées avant le constructeur de
// séance actuel (structure-builder) : toujours lus pour reprendre une séance
// existante (cf. toBlocs). L'ancien constructeur lui-même n'est plus utilisé.

export type StepType = "warmup" | "work" | "recovery" | "rest" | "cooldown";
export type DurationType = "time" | "distance" | "manual";
export type TargetType = "none" | "hr_zone" | "pace_zone" | "power_zone" | "free";

export interface IntervalTarget {
  type: TargetType;
  zone?: number;
  freeText?: string;
}

export interface IntervalStepItem {
  id: string;
  kind: "step";
  stepType: StepType;
  durationType: DurationType;
  durationValue: string; // "10:00" (temps), "1000" (mètres), vide si manuelle
  target: IntervalTarget;
}

export interface RepeatGroupItem {
  id: string;
  kind: "repeat";
  count: number;
  steps: IntervalStepItem[];
}

export type IntervalItem = IntervalStepItem | RepeatGroupItem;
