'use strict';

/**
 * Staging-only consumer for Task B transport evidence decisions.
 * This is a REAL downstream consumer of autoSelectAllowed/selectedTransport
 * produced by the config-audit workflow. It does NOT control the frozen
 * server-mcp-manager.cjs install/compatibility engine (which remains unchanged
 * and keeps its own runtime MCP initialize probe as authoritative).
 *
 * Safety rules (enforced here):
 * - CONFIRMED => may be auto-selected for staging config plan
 * - INFERRED/UNKNOWN/UNVERIFIABLE/NOT_FOUND/INACCESSIBLE/missing => blocked
 * - Runtime MCP initialize remains mandatory for compatibility success
 * - No secret values handled
 */

const SUPPORTED_TRANSPORTS = new Set(['stdio', 'streamable-http', 'legacy-sse']);

function normalizeTransportValue(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s;
}

function consumeTransportDecision(item) {
  const transport = item && item.transport ? item.transport : {};
  const decision = item && item.decision ? item.decision : {};
  const status = String(transport.status || 'UNKNOWN').toUpperCase();
  const requestedRaw = decision.selectedTransport;
  const requested = normalizeTransportValue(requestedRaw);
  const transportValue = normalizeTransportValue(transport.value);
  const autoSelectAllowed = decision.autoSelectAllowed === true;
  const exactVersion = transport.exactVersion || item?.version || null;
  const evidence = transport.evidence || null;

  const statusEligible = status === 'CONFIRMED';
  const transportSupported = transportValue !== null && SUPPORTED_TRANSPORTS.has(transportValue);
  const requestedSupported = requested !== null && SUPPORTED_TRANSPORTS.has(requested);
  const hasRequested = !(requestedRaw === undefined || requestedRaw === null || (typeof requestedRaw === 'string' && requestedRaw.trim() === ''));
  const requestedValidType = requestedRaw === undefined || requestedRaw === null || typeof requestedRaw === 'string';
  const valuesConsistent = (!hasRequested) || (requested !== null && transportValue !== null && requested === transportValue);
  const eligible = statusEligible && transportSupported && requestedSupported && autoSelectAllowed && requestedValidType && valuesConsistent;
  const selectedTransport = eligible ? requested : null;
  const blocked = !selectedTransport;

  let blockReason = null;
  if (blocked) {
    if (!statusEligible) blockReason = `blocked:${status}`;
    else if (!transportSupported) blockReason = 'blocked:unsupported-transport-value';
    else if (!autoSelectAllowed) blockReason = 'blocked:auto-select-not-allowed';
    else if (!requestedValidType) blockReason = 'blocked:invalid-selected-transport-type';
    else if (!hasRequested) blockReason = 'blocked:missing-selected-transport';
    else if (!requestedSupported) blockReason = 'blocked:unsupported-selected-transport';
    else if (!valuesConsistent) blockReason = 'blocked:transport-mismatch';
    else blockReason = `blocked:${status}`;
  }

  return {
    server: item?.server || null,
    ecosystem: item?.ecosystem || null,
    package: item?.package || null,
    exactVersion,
    transportStatus: status,
    transportValue: transportValue || 'unknown',
    evidenceBoundToVersion: exactVersion,
    evidence,
    autoSelectAllowed: eligible,
    selectedTransport,
    blocked,
    blockReason,
    // Separated runtime status concepts (never collapse into transport CONFIRMED)
    transportDetectionStatus: status,
    runtimeDependencyResolutionStatus: item?.runtimeDependencyResolutionStatus || 'UNKNOWN',
    runtimeInstallationStatus: item?.runtimeInstallationStatus || 'UNKNOWN',
    runtimeHandshakeStatus: item?.runtimeHandshakeStatus || 'UNKNOWN',
    runtimeCompatibilityStatus: item?.runtimeCompatibilityStatus || 'UNKNOWN',
    runtimeHandshakeRequired: true,
    runtimeHandshakeAuthoritative: true,
    note: blocked
      ? 'No automatic transport selection. Runtime MCP initialize required before compatibility can be claimed.'
      : 'Automatic selection allowed from CONFIRMED evidence only. Runtime MCP initialize still required before compatibility can be claimed.'
  };
}

function consumeAuditTransportDecisions(auditResult) {
  const items = Array.isArray(auditResult?.taskBTransportEvidence) ? auditResult.taskBTransportEvidence : [];
  const consumed = items.map(consumeTransportDecision);
  const summary = {
    total: consumed.length,
    autoSelectable: consumed.filter(x => x.autoSelectAllowed && x.selectedTransport).length,
    blocked: consumed.filter(x => x.blocked).length,
    byStatus: consumed.reduce((acc, x) => { acc[x.transportStatus] = (acc[x.transportStatus] || 0) + 1; return acc; }, {}),
  };
  return {
    consumer: 'taskBConfigDecisionConsumer',
    stagingOnly: true,
    frozenManagerUntouched: true,
    runtimeHandshakeRequired: true,
    summary,
    effectiveTransportPlan: consumed,
  };
}

module.exports = { consumeTransportDecision, consumeAuditTransportDecisions, SUPPORTED_TRANSPORTS: Array.from(SUPPORTED_TRANSPORTS) };
