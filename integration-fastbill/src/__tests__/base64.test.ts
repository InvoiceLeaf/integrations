import { describe, expect, it } from 'vitest';
import { basicAuthHeader, encodeBase64 } from '../fastbill/base64.js';

describe('encodeBase64', () => {
  it('matches the RFC 4648 test vectors', () => {
    expect(encodeBase64('')).toBe('');
    expect(encodeBase64('f')).toBe('Zg==');
    expect(encodeBase64('fo')).toBe('Zm8=');
    expect(encodeBase64('foo')).toBe('Zm9v');
    expect(encodeBase64('foob')).toBe('Zm9vYg==');
    expect(encodeBase64('fooba')).toBe('Zm9vYmE=');
    expect(encodeBase64('foobar')).toBe('Zm9vYmFy');
  });

  it('encodes multi-byte UTF-8 input', () => {
    expect(encodeBase64('ü')).toBe('w7w=');
    expect(encodeBase64('grüße@example.com:key')).toBe('Z3LDvMOfZUBleGFtcGxlLmNvbTprZXk=');
  });
});

describe('basicAuthHeader', () => {
  it('builds a Basic auth header from login email and API key', () => {
    expect(basicAuthHeader('owner@example.com', 'fastbill-key')).toBe('Basic b3duZXJAZXhhbXBsZS5jb206ZmFzdGJpbGwta2V5');
  });
});
