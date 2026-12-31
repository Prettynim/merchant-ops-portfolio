export type Verdict = 'HEALTHY' | 'PASSWORD_PROTECTED' | 'WIDGET_MISSING' | 'UNKNOWN';

export interface Signals {
  loaded: boolean;
  passwordForm: boolean;
  widget: boolean;
}

/** Missing evidence is UNKNOWN, never a failure. */
export function storeVerdict(signals: Signals | null): Verdict {
  if (!signals || !signals.loaded) return 'UNKNOWN';
  if (signals.passwordForm) return 'PASSWORD_PROTECTED';
  return signals.widget ? 'HEALTHY' : 'WIDGET_MISSING';
}
