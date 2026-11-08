// Every lifecycle the app keeps in a column, written down once.
//
// A "state machine" here is a plain graph: { from: [to, …] }. Handlers ask the graph whether a move is legal instead of
// re-deriving it from scattered `status === '…'` checks, the database CHECK constraints are generated from the same
// lists, and `test/states.test.js` fails when code and graph drift apart. The module is pure (no I/O) so it can be
// imported by the server, the scripts and the tests alike.
//
//   campaign      draft ⇄ pending → published → closed          (owner + operator)
//   organizer     unsubmitted → pending → verified | rejected    (owner submits, operator decides)
//   donation      pending → confirmed                            (only a signed bank notification confirms)
//   bank message  matched | verification | ignored | quarantined | rejected   (decided once, on arrival)

const quote = value => `'${String(value).replaceAll("'", "''")}'`;
/** `'a','b'` for use inside SQL `IN (…)` and CHECK constraints; values come from the frozen lists below, never from input. */
export const sqlList = values => values.map(quote).join(',');

function machine(name, graph) {
  const states = Object.freeze(Object.keys(graph));
  for (const [from, targets] of Object.entries(graph)) for (const to of targets) if (!states.includes(to)) throw new Error(`${name}: ${from} → ${to} is not a state`);
  const can = (from, to) => Boolean(graph[from]?.includes(to));
  return Object.freeze({
    name, states,
    can,
    /** States that may move to `to` (the guard for an atomic `UPDATE … WHERE status IN (…)`). */
    sources: to => Object.freeze(states.filter(from => can(from, to))),
    /** States reachable from `from`. */
    targets: from => Object.freeze([...(graph[from] || [])]),
    assert(from, to) { if (!can(from, to)) throw new Error(`Illegal ${name} transition ${from} → ${to}`); },
    is: value => states.includes(value),
  });
}

// ---- Campaign ---------------------------------------------------------------------------------------------------------
// Saving always lands in draft or pending (editing a live campaign sends it back through moderation), the operator
// publishes or rejects a pending one, and an owner or a suspended organizer closes whatever is not closed yet.
export const campaign = machine('campaign', {
  draft: ['draft', 'pending', 'closed'],
  pending: ['draft', 'pending', 'published', 'rejected', 'closed'],
  published: ['draft', 'pending', 'closed'],
  closed: ['draft', 'pending'],
  rejected: ['draft', 'pending', 'closed'],
});
/** Visible to the public (and to the owner's supporters); everything else is only visible to its owner and the operator. */
export const CAMPAIGN_PUBLIC = Object.freeze(['published', 'closed']);
/** Campaigns that are in front of donors or the operator and must stop when their organizer is suspended. */
export const CAMPAIGN_LIVE = Object.freeze(['published', 'pending']);
export const campaignLabels = Object.freeze({ draft: 'Szkic', pending: 'Czeka na publikację', published: 'Opublikowana', closed: 'Zakończona', rejected: 'Wymaga poprawy' });
/** The one definition of "donors may pay this campaign right now". `today` is a Europe/Warsaw YYYY-MM-DD date. */
export const acceptsDonations = (campaignRow, today) =>
  campaignRow.status === 'published' && campaignRow.verification_status === 'verified' && (!campaignRow.deadline || campaignRow.deadline >= today);
/** SQL twin of `acceptsDonations` for listings (campaigns aliased `c`, owners aliased `u`). */
export const acceptsDonationsSql = today => `c.status='published' AND u.verification_status='verified' AND (c.deadline IS NULL OR c.deadline='' OR c.deadline >= '${today}')`;

// ---- Organizer verification -------------------------------------------------------------------------------------------
// The operator may refuse or suspend at any point; a rejected organizer fixes the data and submits again. Verified data is
// locked: changing it means a new submission after the operator reset it.
export const organizer = machine('organizer', {
  unsubmitted: ['pending', 'rejected'],
  pending: ['verified', 'rejected'],
  verified: ['rejected'],
  rejected: ['pending', 'rejected'],
});
/** Operator form action → resulting organizer state. */
export const organizerDecisions = Object.freeze({ verify: 'verified', reject: 'rejected', suspend: 'rejected' });

const verificationSteps = Object.freeze({
  pending: { when: user => user.verification_status === 'pending', label: 'zgłoszenie danych rachunku' },
  email: { when: user => Boolean(user.email_verified), label: 'potwierdzony adres e-mail' },
  account: { when: user => Boolean(user.phone && user.iban), label: 'numer telefonu BLIK i rachunek' },
  bankNotification: { when: user => Boolean(user.bank_notification_seen), label: 'podpisane powiadomienie z przelewu testowego' },
  phoneConfirmation: { when: user => Boolean(user.phone_identity_confirmed_at), label: 'telefoniczne potwierdzenie imienia i nazwiska' },
});
/** What still stands between an organizer and "verified". Empty means the operator may approve. */
export const verificationBlockers = user => Object.entries(verificationSteps).filter(([, step]) => !step.when(user)).map(([key]) => key);
export const verificationBlockerLabels = keys => keys.map(key => verificationSteps[key].label);
/** The bank test needs a submitted, e-mail-confirmed organizer whose test notification has not been received yet. */
export const canStartBankTest = user => user.verification_status === 'pending' && Boolean(user.email_verified && user.iban && user.phone) && !user.bank_notification_seen;

// ---- Donation ---------------------------------------------------------------------------------------------------------
export const donation = machine('donation', { pending: ['confirmed'], confirmed: [] });

// ---- Bank messages ----------------------------------------------------------------------------------------------------
// Decided once when the message arrives. A quarantined one may be re-run by the operator (it is replaced, never edited);
// the others are final. `duplicate` is only ever a return value, a fingerprint is stored once.
export const bankMessage = machine('bank message', { matched: [], verification: [], ignored: [], quarantined: [], rejected: [] });
/** Evidence that is kept past the transient-data retention window. */
export const BANK_RETAINED = Object.freeze(['matched', 'verification']);
/** Reasons an organizer may see in their own list of unmatched payments (a positive list: nothing else is ever shown). */
export const BANK_OWNER_VISIBLE_REASONS = Object.freeze(['unknown_or_ambiguous_reference', 'amount_mismatch', 'owner_unverified_or_demo', 'notification_predates_intent', 'already_confirmed', 'verification_not_pending_or_stale']);
