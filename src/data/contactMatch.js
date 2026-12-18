

export const CONTACT_MATCH_TIER = Object.freeze({
  HEX_EXACT: 0,
  CALLSIGN_EXACT: 1,
  REGISTRATION_EXACT: 2,
  CALLSIGN_PREFIX: 3,
  REGISTRATION_PREFIX: 4,
  CALLSIGN_SUBSTRING: 5,
  REGISTRATION_SUBSTRING: 6,
  NONE: Number.POSITIVE_INFINITY,
});

export function canonicalizeContactId(value) {
  return String(value ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase();
}

export function rankContactMatch({ query, hex = '', callsign = '', registration = '' }) {
  const rawQuery = String(query ?? '').trim().toLowerCase();
  if (!rawQuery) return CONTACT_MATCH_TIER.NONE;

  if (String(hex ?? '').trim().toLowerCase() === rawQuery) return CONTACT_MATCH_TIER.HEX_EXACT;

  const callsignText = String(callsign ?? '').trim().toLowerCase();

  if (callsignText && callsignText === rawQuery) return CONTACT_MATCH_TIER.CALLSIGN_EXACT;

  const canonicalQuery = canonicalizeContactId(rawQuery);
  const canonicalRegistration = canonicalizeContactId(registration);
  if (canonicalQuery && canonicalRegistration === canonicalQuery) {
    return CONTACT_MATCH_TIER.REGISTRATION_EXACT;
  }

  if (callsignText && callsignText.startsWith(rawQuery)) return CONTACT_MATCH_TIER.CALLSIGN_PREFIX;
  if (canonicalQuery && canonicalRegistration.startsWith(canonicalQuery)) {
    return CONTACT_MATCH_TIER.REGISTRATION_PREFIX;
  }
  if (callsignText && callsignText.includes(rawQuery)) return CONTACT_MATCH_TIER.CALLSIGN_SUBSTRING;
  if (canonicalQuery && canonicalRegistration.includes(canonicalQuery)) {
    return CONTACT_MATCH_TIER.REGISTRATION_SUBSTRING;
  }
  return CONTACT_MATCH_TIER.NONE;
}

export function contactMatchWins(candidate, incumbent) {
  if (!candidate || candidate.tier === CONTACT_MATCH_TIER.NONE) return false;
  if (!incumbent) return true;
  if (candidate.tier !== incumbent.tier) return candidate.tier < incumbent.tier;
  return String(candidate.id) < String(incumbent.id);
}
