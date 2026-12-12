export function encodeState(random: string, destination: string): string;
export function destinationOf(state: string): string | null;
export function forwardUrl(destination: string, search: string): string;
export function allowed(destination: string, patterns: string[]): boolean;
export function framed(w: { top: unknown; self: unknown }): boolean;
export function arm(
  buttons: { disabled: boolean }[],
  w?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: any): void; addEventListener(type: 'blur' | 'focus', fn: () => void): void },
): void;
export function allowlist(fetchFn: (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>): Promise<string[] | null>;
