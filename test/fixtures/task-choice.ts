import type { TaskChoice } from '../../src/agent/domain.ts';

export async function syntheticReadyTaskChoice(): Promise<TaskChoice> { return { kind: 'ready' }; }
