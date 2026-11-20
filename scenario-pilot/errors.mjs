import { APICallError, TypeValidationError, JSONParseError, ToolChoiceViolationError, NoSuchToolError, InvalidToolInputError, NoObjectGeneratedError, NoOutputGeneratedError } from 'ai';

const trusted = new WeakMap();
const stages = new Set(['configuration', 'request', 'response', 'tool-shape', 'criterion-schema', 'role-call']);
const codes = new Set(['configuration-invalid', 'criteria-mismatch', 'criterion-map-mismatch', 'http', 'network', 'timeout', 'aborted', 'request-failed', 'sdk-validation', 'no-output', 'adapter-error', 'tool-count', 'tool-name', 'tool-invalid', 'criterion-invalid']);
const networkCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
const issueCodes = new Set(['invalid_type', 'too_big', 'too_small', 'invalid_format', 'not_multiple_of', 'unrecognized_keys', 'invalid_union', 'invalid_key', 'invalid_element', 'invalid_value', 'custom']);
const compatibilityCodes = new Set(['testing-model-protocol-error', 'model-invalid-response', 'model-request-failed', 'invalid-model-role', 'invalid-model-protocol', 'missing-live-config']);
const bounded = value => Number.isInteger(value) && value >= 0 ? Math.min(value, 255) : undefined;
function field(value, key) { try { return value?.[key]; } catch { return undefined; } }
function instance(type, value) { try { return type.isInstance(value); } catch { return false; } }

export function safeError(stage, code, details = {}, compatibility = 'testing-model-protocol-error') {
  if (!stages.has(stage) || !codes.has(code) || !compatibilityCodes.has(compatibility)) throw new Error('invalid-testing-diagnostic');
  const diagnostic = { version: 1, stage, code };
  if (Number.isInteger(details.httpStatus) && details.httpStatus >= 400 && details.httpStatus <= 599) diagnostic.httpStatus = details.httpStatus;
  if (networkCodes.has(details.networkCode)) diagnostic.networkCode = details.networkCode;
  if (bounded(details.toolCallCount) !== undefined) diagnostic.toolCallCount = bounded(details.toolCallCount);
  for (const key of ['expectedTool', 'invalid']) if (typeof details[key] === 'boolean') diagnostic[key] = details[key];
  if (details.issueCounts) {
    diagnostic.issueCounts = Object.freeze(Object.fromEntries(Object.entries(details.issueCounts).filter(([key, count]) => issueCodes.has(key) && bounded(count) > 0).map(([key, count]) => [key, bounded(count)])));
  }
  if (Array.isArray(details.criterionIndices)) diagnostic.criterionIndices = Object.freeze([...new Set(details.criterionIndices.filter(index => Number.isInteger(index) && index >= 1 && index <= 255))].sort((a, b) => a - b).slice(0, 16));
  Object.freeze(diagnostic);
  const error = new Error(compatibility);
  Object.defineProperties(error, { code: { value: compatibility, enumerable: true }, diagnostic: { value: diagnostic, enumerable: true } });
  trusted.set(error, diagnostic);
  return error;
}

export function diagnosticOf(error) { return trusted.get(error); }

export function sanitizeError(error, fallbackStage = 'role-call', compatibility) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current != null && depth < 8 && !seen.has(current); depth++, current = field(current, 'cause')) {
    seen.add(current);
    const diagnostic = diagnosticOf(current);
    if (diagnostic) return compatibility && compatibility !== field(current, 'code') ? safeError(diagnostic.stage, diagnostic.code, diagnostic, compatibility) : current;
    if (instance(APICallError, current)) {
      const status = field(current, 'statusCode');
      if (Number.isInteger(status) && status >= 400 && status <= 599) return safeError('request', 'http', { httpStatus: status }, compatibility);
    }
    if (field(current, 'name') === 'AbortError') return safeError('request', 'aborted', {}, compatibility);
    if (field(current, 'name') === 'TimeoutError') return safeError('request', 'timeout', {}, compatibility);
    const networkCode = field(current, 'code');
    if (networkCodes.has(networkCode)) return safeError('request', networkCode === 'ETIMEDOUT' || networkCode === 'UND_ERR_CONNECT_TIMEOUT' ? 'timeout' : 'network', { networkCode }, compatibility);
    if (instance(ToolChoiceViolationError, current)) {
      const content = field(current, 'content');
      const count = Array.isArray(content) ? content.slice(0, 256).filter(part => field(part, 'type') === 'tool-call').length : 0;
      return safeError('tool-shape', count === 0 ? 'tool-count' : 'tool-name', { toolCallCount: count, expectedTool: false }, compatibility);
    }
    if (instance(NoSuchToolError, current)) return safeError('tool-shape', 'tool-name', { expectedTool: false }, compatibility);
    if (instance(InvalidToolInputError, current)) return safeError('tool-shape', 'tool-invalid', { invalid: true }, compatibility);
    if (instance(NoOutputGeneratedError, current)) return safeError('response', 'no-output', {}, compatibility);
    if (instance(NoObjectGeneratedError, current)) return safeError(fallbackStage === 'role-call' ? fallbackStage : 'response', 'sdk-validation', {}, compatibility);
    if (instance(TypeValidationError, current) || instance(JSONParseError, current)) return safeError(fallbackStage === 'role-call' ? fallbackStage : 'response', 'sdk-validation', {}, compatibility);
  }
  return safeError(fallbackStage, fallbackStage === 'request' ? 'request-failed' : fallbackStage === 'configuration' ? 'configuration-invalid' : 'adapter-error', {}, compatibility);
}

export function criterionError(issues, entries, details = {}) {
  const counts = {}, indices = [];
  for (const issue of issues.slice(0, 255)) {
    if (issueCodes.has(issue.code)) counts[issue.code] = (counts[issue.code] ?? 0) + 1;
    if (issue.path[0] === 'criteria') {
      const index = entries.findIndex(entry => entry.id === issue.path[1]);
      if (index >= 0) indices.push(index + 1);
    }
  }
  return safeError('criterion-schema', 'criterion-invalid', { ...details, issueCounts: counts, criterionIndices: indices });
}

export function roleBoundary(agent, role, collectDiagnostic) {
  if (typeof agent.call !== 'function') return agent;
  const call = agent.call.bind(agent);
  agent.call = async input => {
    try { return await call(input); }
    catch (error) {
      const safe = sanitizeError(error, 'role-call', 'testing-model-protocol-error');
      collectDiagnostic?.({ role, diagnostic: diagnosticOf(safe) });
      throw safe;
    }
  };
  return agent;
}
