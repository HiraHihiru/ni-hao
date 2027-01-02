export type FenceState = Readonly<{
  char: '`' | '~';
  length: number;
}>;

type FenceStep = Readonly<{
  next: FenceState | undefined;
  inFence: boolean;
}>;

const CODE_SPACE = 32;
const CODE_TAB = 9;
const CODE_CR = 13;
const CODE_BACKTICK = 96;
const CODE_TILDE = 126;

function trimmedLineEnd(line: string): number {
  let end = line.length;
  if (end > 0 && line.charCodeAt(end - 1) === CODE_CR) end--;
  return end;
}

function skipLeadingSpaces(line: string, end: number): number {
  let index = 0;
  while (index < end && index < 4 && line.charCodeAt(index) === CODE_SPACE) {
    index++;
  }
  return index;
}

function parseOpeningFence(line: string, end: number): FenceState | undefined {
  let index = skipLeadingSpaces(line, end);
  if (index >= 4 || index >= end) return undefined;
  const marker = line.charCodeAt(index);
  if (marker !== CODE_BACKTICK && marker !== CODE_TILDE) return undefined;
  let length = 0;
  while (index < end && line.charCodeAt(index) === marker) {
    length++;
    index++;
  }
  if (length < 3) return undefined;
  if (marker === CODE_BACKTICK) {
    for (let i = index; i < end; i++) {
      if (line.charCodeAt(i) === CODE_BACKTICK) return undefined;
    }
  }
  return { char: marker === CODE_BACKTICK ? '`' : '~', length };
}

function isClosingFence(line: string, end: number, open: FenceState): boolean {
  let index = skipLeadingSpaces(line, end);
  if (index >= 4 || index >= end) return false;
  const expected = open.char === '`' ? CODE_BACKTICK : CODE_TILDE;
  let length = 0;
  while (index < end && line.charCodeAt(index) === expected) {
    length++;
    index++;
  }
  if (length < open.length) return false;
  for (let i = index; i < end; i++) {
    const code = line.charCodeAt(i);
    if (code !== CODE_SPACE && code !== CODE_TAB) return false;
  }
  return true;
}

export function advanceFenceState(state: FenceState | undefined, line: string): FenceStep {
  const end = trimmedLineEnd(line);
  if (!state) {
    const opened = parseOpeningFence(line, end);
    return opened ? { next: opened, inFence: true } : { next: undefined, inFence: false };
  }
  if (isClosingFence(line, end, state)) {
    return { next: undefined, inFence: true };
  }
  return { next: state, inFence: true };
}
