/**
 * The part of the fetch API that the plugin runtime's isolate provides
 * (plugin-runtime/src/executor/polyfill.ts). tsconfig loads no ambient types,
 * so Node and DOM globals such as Buffer or btoa stay unavailable in src; these
 * declarations type the SDK's request helpers against what the isolate offers.
 */
interface RequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Runtime extension: `text()` returns the raw response bytes base64-encoded. */
  responseType?: 'base64';
}

interface Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}
