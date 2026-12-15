export const resourceAutomation = {
  open: 'Shadow review', title: 'Source policies and shadow review', description: 'Shows local rule suggestions only. It cannot approve candidates, copy files, or publish to Halo.',
  source: 'Resource source', close: 'Close', refresh: 'Refresh', loading: 'Loading…', saving: 'Saving…', footer: 'Shadow suggestions do not replace the existing manual review.',
  safety: 'Shadow mode evaluates new collection input only. Confirm the source, message watermark, and current local analysis permission before enabling it.',
  reason: 'Change reason (no sensitive data)', unknown: 'Unknown', empty: { sources: 'No available sources.', assessments: 'No shadow assessments for this source.', cases: 'No pending cases.' },
  tabs: { label: 'Automation sections', policy: 'Policy and gates', assessments: 'Shadow results', cases: 'Review cases' },
  pagination: { label: 'Automation pagination', range: '{{start}}–{{end}} / {{total}}', previous: 'Previous page', next: 'Next page' },
  errors: { failed: 'The operation failed. Try again.', conflict: 'The version or state changed. Refresh and review before retrying. {{detail}}' },
  notices: { policySaved: 'Policy saved as a new revision. It is not enabled.', gateEnabled: 'Shadow gate updated.', gatePaused: 'Shadow evaluation paused.', replayed: 'Replay created.', caseSaved: 'Case action recorded.' },
  gates: {
    title: 'Shadow gates', help: 'Paused is the default. A pause at any level blocks new assessments.', scope: { global: 'Global', site: 'Site', source: 'Source' },
    mode: { paused: 'Paused', shadow: 'Shadow only' }, enable: 'Enable shadow', pause: 'Pause', watermark: 'Telegram message watermark', policy: 'Bound policy', noPolicy: 'No policy (diagnostic mode)', reason: 'Gate change reason', reasonRequired: 'Enter a reason for changing the gate.',
  },
  policy: {
    title: 'Policy revisions', help: 'Current binding: {{bound}}. Saving creates a revision and does not enable it.', unbound: 'Unbound', revision: 'Revision {{revision}}',
    resourceTypes: 'Applicable resource types', action: 'Action', decision: 'Policy result', missing: 'Unset (review)', rightsActions: 'Actions covered by evidence', rightsValidFrom: 'Rights effective from', rightsValidUntil: 'Rights expire at', validFrom: 'Policy effective from (optional)', values: { allow: 'Allow suggestion', deny: 'Deny', review: 'Manual review' },
    rightsRef: 'Rights evidence version reference', rightsPlaceholder: 'Enter the evidence UUID; do not paste the evidence text', validUntil: 'Policy expiration (optional)', preview: 'Preview selected samples', save: 'Save new revision', previewCount: 'Evaluated {{count}} samples', insufficient: 'Insufficient evidence: {{count}}',
  },
  assessments: {
    title: 'Shadow assessment records', help: 'Select input revisions for a policy preview or an audited replay. Results are not execution commands.',
    select: 'Select', selectRevision: 'Select input revision {{revision}}', result: 'Suggested result', actions: 'Actions and reasons', evidence: 'Redacted evidence fields', created: 'Time',
    revision: 'Input revision {{revision}}', historical: 'Historical result', selected: '{{count}} selected', replay: 'Replay selected inputs',
    replayReason: 'Review shadow assessment results', selectionLimit: 'Select up to 50 input revisions per request.',
  },
  cases: {
    title: 'Review cases', help: 'Handling a case closes or snoozes this case only. It does not approve candidates or change source rights.', filter: 'State', allActive: 'All active',
    open: 'Open', snoozed: 'Snoozed', resolved: 'Resolved', dismissed: 'Dismissed', affected: '{{count}} affected candidates', lastSeen: 'Last seen: {{date}}',
    review: 'Handle case', cancel: 'Hide', snoozeUntil: 'Snooze until', snoozeAction: 'Snooze', dismiss: 'Dismiss cycle', resolve: 'Resolve cycle',
  },
  summary: { blocked: 'Blocked', needs_review: 'Needs review', eligible_for_next_gate: 'Eligible for next gate', not_evaluated: 'Not evaluated' },
  actions: { analyzeLocal: 'Analyze locally', sendToModel: 'Send to model', copy: 'Copy', modify: 'Modify', insertAds: 'Insert ads', redistribute: 'Redistribute', commercialUse: 'Commercial use' },
  decisions: { allow: 'Suggested allow', deny: 'Deny', review: 'Review', not_applicable: 'Not applicable' },
  reasons: {
    POLICY_MISSING: 'Source policy missing', ACTION_UNSET: 'Action not configured', REVIEW_REQUIRED: 'Policy requires review', EVIDENCE_MISSING: 'Applicable rights evidence missing', EVIDENCE_EXPIRED: 'Rights evidence expired',
    SHARE_CODE_CONFLICT: 'Conflicting share details', OUT_OF_SCOPE: 'Outside policy scope', ACTION_DENIED: 'Action denied by policy', DESCRIPTION_MISSING: 'Description missing',
  },
  evidence: { resourceType: 'Resource type', title: 'Title', description: 'Description', titlePresent: 'Title present', descriptionPresent: 'Description present', providers: 'Cloud providers', linkCount: 'Share count', shareCodeConflict: 'Share code conflict' },
  types: { '影视': 'Film and TV', '课程': 'Courses', '游戏': 'Games', '小说': 'Books', '软件': 'Software', '通用资源': 'General' },
};
