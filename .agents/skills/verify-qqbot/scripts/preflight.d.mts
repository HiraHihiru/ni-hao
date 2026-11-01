export type RouteName = 'publicNetwork' | 'notion' | 'qqFixture';
export type PrerequisiteState = 'present' | 'missing' | 'unknown';
export type Routes = Partial<Record<RouteName, PrerequisiteState>>;
export interface PreflightReport {
  schemaVersion: 1;
  scope: 'core' | 'full';
  status: 'READY_FOR_DECLARED_SCOPE' | 'PREREQUISITES_INCOMPLETE';
  prerequisites: { id: string; state: PrerequisiteState; source: string }[];
  externalPrerequisitesComplete: boolean;
  execution: 'NOT_RUN';
  changeReadiness: 'NOT_ASSESSED';
  externalCoverage: 'NOT_VERIFIED';
  blockedForScope: string[];
}
export function parseRoutes(value: unknown): Routes;
export function preflightReport(options: {
  scope?: 'core' | 'full';
  env?: Record<string, string | undefined>;
  routes?: Routes;
  coreReady?: boolean;
}): PreflightReport;
