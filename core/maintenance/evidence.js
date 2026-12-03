// Native history is authenticated by the trusted Host, never synthesized from
// a displayed receipt or a caller-supplied hash. This is a capability contract,
// not a JavaScript security sandbox.
export function requireMaintenanceEvidence(authority) {
  if (typeof authority?.readEvidence !== 'function' || typeof authority?.verifyCuts !== 'function') {
    throw new Error('Maintenance requires the trusted native/Git evidence adapter')
  }
}
