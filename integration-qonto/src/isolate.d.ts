/**
 * The globals the plugin-runtime isolate provides (plugin-runtime/src/executor/polyfill.ts).
 *
 * tsconfig loads no Node or DOM types, so Buffer, btoa, TextEncoder, URL,
 * URLSearchParams, process and crypto are type errors here, as they are
 * missing at runtime.
 */

interface IsolateFetchInit {
  method?: string;
  headers?: Record<string, string>;
  /** Text only: the bridge drops any other body type. */
  body?: string;
  /** `base64` returns the raw response bytes base64-encoded through `text()`. */
  responseType?: 'base64';
}

interface IsolateFetchResponse {
  readonly ok: boolean;
  /** 0 when the host could not complete the request (network error, blocked URL). */
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

declare function fetch(url: string, init?: IsolateFetchInit): Promise<IsolateFetchResponse>;
declare function setTimeout(callback: () => void, ms?: number): number;
declare function clearTimeout(id?: number): void;
