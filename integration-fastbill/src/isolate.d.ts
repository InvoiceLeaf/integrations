/**
 * The globals the plugin runtime isolate provides (plugin-runtime/src/executor/polyfill.ts).
 *
 * tsconfig sets `"types": []` and `"lib": ["ES2022"]`, so Node and browser
 * globals such as `Buffer`, `btoa` or `TextEncoder` do not compile in src:
 * the isolate has none of them.
 */

interface AbortSignal {
  readonly aborted: boolean;
}

declare class AbortController {
  readonly signal: AbortSignal;
  abort(): void;
}

interface RequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Runtime extension: return the raw response bytes base64-encoded from `text()`. */
  responseType?: 'base64';
}

interface Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

declare function fetch(url: string, init?: RequestInit): Promise<Response>;
declare function setTimeout(callback: () => void, ms?: number): number;
declare function clearTimeout(id: number | undefined): void;
