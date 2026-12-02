export const ALWAYS_FORBIDDEN_SYNTAX = /file:\/\/|\\\\|[\uE200-\uE202]|\b[a-f0-9]{16}\/[A-Za-z0-9:_-]+/i;
export const WINDOWS_DRIVE_PATH = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s<>"'`，。！？；、（）【】「」《》]*/gu;
export const POSIX_HOST_PATH = /(?:^|[\s（(【「])((?:~\/|\/(?:etc|home|root|var|tmp|Users|proc|sys|mnt)\/)[^\s<>"'`，。！？；、（）【】「」《》]+)/gu;
export const NON_HTTP_LINK = /(?:ftp:\/\/|mailto:)[^\s<>"'`，。！？；、（）【】「」《》]+/giu;

const INTERNAL_OR_HOST_LEAK_SYNTAX = /file:\/\/|\\\\|~\/[^\s]+|(?:^|[\s（(【「])\/(?:etc|home|root|var|tmp|Users|proc|sys|mnt)\/[^\s]+|(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|[\uE200-\uE202]|\b[a-f0-9]{16}\/[A-Za-z0-9:_-]+/i;

export function hasInternalOrHostLeakSyntax(value: string): boolean {
  return INTERNAL_OR_HOST_LEAK_SYNTAX.test(value);
}
