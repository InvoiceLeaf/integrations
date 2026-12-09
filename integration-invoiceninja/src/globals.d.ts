/**
 * The runtime globals this plugin uses, typed as the plugin runtime isolate
 * provides them (see plugin-runtime `executor/polyfill.ts`). The isolate has
 * no DOM and no Node APIs, so the tsconfig loads no ambient types: using
 * `Buffer`, `btoa`, `URL` or `TextEncoder` in `src` fails to compile.
 */

interface RuntimeResponseHeaders {
  get(name: string): string | null;
}

interface Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: RuntimeResponseHeaders;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

interface AbortSignal {
  readonly aborted: boolean;
}

interface RequestInit {
  method?: string;
  headers?: Record<string, string>;
  /** Text only: the runtime bridge forwards string bodies and nothing else. */
  body?: string;
  signal?: AbortSignal;
  /** `'base64'` returns a binary body base64-encoded from `text()`. */
  responseType?: 'base64';
}

declare function fetch(url: string, init?: RequestInit): Promise<Response>;
