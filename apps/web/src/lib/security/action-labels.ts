/** Plain names of security action types (the approvals page and GET /api/needs-you). */
export const ACTION_LABELS: Record<string, string> = {
  crowdsec_decision_create: 'Block IP (CrowdSec)',
  crowdsec_decision_delete: 'Unblock IP (CrowdSec)',
  wazuh_active_response: 'Active Response (Wazuh)',
  firewall_block: 'Firewall Block',
  investigate: 'Investigate (Elasticsearch)',
  incident_close: 'Close Incident',
  suppression_add: 'Add Suppression',
}
