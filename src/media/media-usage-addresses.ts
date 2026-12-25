import { ServiceUnavailableException } from '@nestjs/common';

export interface MediaUsageAddresses {
  webOrigins: string[];
  apiBases: Array<{ origin: string; path: string }>;
}
const invalidConfiguration = () =>
  new ServiceUnavailableException(
    'Media usage address configuration is invalid',
  );
export const unsafe = /[\\\x00-\x20\x7f]/;
export function rawPath(value: string): string {
  return value.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0] || '/';
}
export function safePath(path: string): boolean {
  return (
    !path.includes('%') &&
    !path.split('/').some((part) => part === '.' || part === '..')
  );
}
export function parseMediaUsageAddresses(
  web: string | undefined,
  api: string | undefined,
): MediaUsageAddresses {
  const parse = (input: string | undefined, originsOnly: boolean) => {
    if (!input?.trim()) throw invalidConfiguration();
    return input.split(',').map((entry) => {
      const value = entry.trim();
      try {
        if (
          !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) ||
          unsafe.test(value) ||
          /[?#*]/.test(value) ||
          !safePath(rawPath(value))
        )
          throw new Error();
        const url = new URL(value);
        if (
          url.username ||
          url.password ||
          (originsOnly && url.pathname !== '/')
        )
          throw new Error();
        return { origin: url.origin, path: url.pathname.replace(/\/$/, '') };
      } catch {
        throw invalidConfiguration();
      }
    });
  };
  return {
    webOrigins: parse(web, true).map((entry) => entry.origin),
    apiBases: api?.trim() === 'none' ? [] : parse(api, false),
  };
}
