// Input validation for user records. Pure functions — no AWS calls.

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const E164_RE = /^\+[1-9]\d{6,14}$/;
export const POOL_ID_RE = /^[a-z]{2}-[a-z]+-\d_[0-9A-Za-z]+$/;
export const REGION_RE = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;

export const INVITATION = ['SEND', 'SUPPRESS'];
export const PASSWORD_MODE = ['SET', 'GENERATE'];

// Keys in a user record that are NOT Cognito attributes.
const CONTROL_KEYS = new Set([
  'username', 'temporaryPassword', 'group', 'groups', 'userGroup',
  'emailVerified', 'email_verified', 'phoneVerified', 'phone_number_verified',
  'invitation', 'passwordMode',
]);

/**
 * Parse a boolean cell. Accepts TRUE/FALSE/YES/NO/Y/N/1/0 (any case) and real booleans.
 * Blank → undefined. Anything else → { invalid: <original> }.
 */
export function parseBool(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim();
  if (s === '') return undefined;
  if (/^(true|yes|y|1)$/i.test(s)) return true;
  if (/^(false|no|n|0)$/i.test(s)) return false;
  return { invalid: s };
}

const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const str = (v) => (blank(v) ? undefined : String(v).trim());

/**
 * Default Cognito password policy check (min 8, upper, lower, digit, symbol).
 * Pass the pool's actual policy (from DescribeUserPool) when available.
 */
export function validatePassword(pw, policy = {}) {
  const p = {
    MinimumLength: 8, RequireUppercase: true, RequireLowercase: true,
    RequireNumbers: true, RequireSymbols: true, ...policy,
  };
  const errs = [];
  if (pw.length < p.MinimumLength) errs.push(`temporary password must be at least ${p.MinimumLength} characters`);
  if (p.RequireUppercase && !/[A-Z]/.test(pw)) errs.push('temporary password needs an uppercase letter');
  if (p.RequireLowercase && !/[a-z]/.test(pw)) errs.push('temporary password needs a lowercase letter');
  if (p.RequireNumbers && !/\d/.test(pw)) errs.push('temporary password needs a number');
  if (p.RequireSymbols && !/[\^$*.\[\]{}()?"!@#%&/\\,><':;|_~`=+\-]/.test(pw)) errs.push('temporary password needs a symbol');
  return errs;
}

/**
 * Normalise a loosely-shaped input (CLI flags or spreadsheet row) into a user record:
 *   { email, username, temporaryPassword?, passwordMode, invitation,
 *     emailVerified, phoneVerified, groups[], attributes{}, inputErrors[] }
 *
 * `defaults` supplies values for blank fields (e.g. CLI --invitation for rows without one).
 */
export function normalizeUser(input, defaults = {}) {
  const inputErrors = [];
  const attributes = {};
  for (const [k, v] of Object.entries(input.attributes ?? {})) {
    if (!blank(v)) attributes[k] = String(v).trim();
  }
  // Flat keys that aren't control keys become attributes.
  for (const [k, v] of Object.entries(input)) {
    if (k === 'attributes' || CONTROL_KEYS.has(k)) continue;
    if (!blank(v)) attributes[k] = String(v).trim();
  }
  if (attributes.email) attributes.email = attributes.email.toLowerCase();

  // Groups: "Admin", "Admin;Users", or an array.
  const rawGroups = input.groups ?? input.userGroup ?? input.group ?? defaults.groups ?? [];
  const groups = (Array.isArray(rawGroups) ? rawGroups : String(rawGroups).split(/[;|,]/))
    .map((g) => String(g).trim()).filter(Boolean);

  const bool = (label, ...vals) => {
    const v = vals.find((x) => !blank(x) || typeof x === 'boolean');
    const parsed = parseBool(v);
    if (parsed && typeof parsed === 'object') {
      inputErrors.push(`${label} must be TRUE or FALSE (got "${parsed.invalid}")`);
      return false;
    }
    return parsed ?? false;
  };
  const emailVerified = bool('EmailVerified', input.emailVerified, input.email_verified, defaults.emailVerified);
  const phoneVerified = bool('PhoneVerified', input.phoneVerified, input.phone_number_verified, defaults.phoneVerified);

  const enumField = (label, allowed, ...vals) => {
    const v = vals.map(str).find(Boolean);
    if (!v) return undefined;
    const up = v.toUpperCase();
    if (!allowed.includes(up)) inputErrors.push(`${label} must be one of ${allowed.join('/')} (got "${v}")`);
    return up;
  };
  const invitation = enumField('Invitation', INVITATION, input.invitation, defaults.invitation) ?? 'SEND';

  const temporaryPassword = blank(input.temporaryPassword) ? undefined : String(input.temporaryPassword);
  // PasswordMode defaults to SET when a password is supplied, otherwise GENERATE.
  const passwordMode = enumField('PasswordMode', PASSWORD_MODE, input.passwordMode, defaults.passwordMode)
    ?? (temporaryPassword ? 'SET' : 'GENERATE');

  const username = str(input.username) || attributes.email;

  return {
    email: attributes.email, username, temporaryPassword, passwordMode, invitation,
    emailVerified, phoneVerified, groups, attributes, inputErrors,
  };
}

/**
 * Validate a normalised user. `requiredAttributes` comes from the pool schema
 * (DescribeUserPool) when it can be read; `passwordPolicy` likewise.
 * Returns { errors: string[], warnings: string[] }.
 */
export function validateUser(user, { requiredAttributes = [], passwordPolicy } = {}) {
  const errs = [...(user.inputErrors ?? [])];
  const warnings = [];

  if (!user.email) errs.push('Email is required');
  else if (!EMAIL_RE.test(user.email)) errs.push(`Email "${user.email}" is not a valid address`);

  if (!user.username) errs.push('Username could not be determined');
  else if (/\s/.test(user.username)) errs.push('Username must not contain spaces');
  else if (user.username.length > 128) errs.push('Username must be 128 characters or fewer');

  const phone = user.attributes.phone_number;
  if (phone && !E164_RE.test(phone)) {
    const hint = /^\d{8,15}$/.test(phone) ? ' — Excel may have dropped the leading "+"; format the PhoneNumber column as Text' : '';
    errs.push(`PhoneNumber "${phone}" must be E.164 format, e.g. +919876543210${hint}`);
  }
  if (user.phoneVerified && !phone) errs.push('PhoneVerified is TRUE but PhoneNumber is empty');

  for (const name of Object.keys(user.attributes)) {
    if (!/^(custom:)?[\w:.-]{1,32}$/.test(name)) errs.push(`attribute name "${name}" is invalid`);
  }
  for (const req of requiredAttributes) {
    if (!user.attributes[req]) errs.push(`required attribute "${req}" is missing`);
  }
  for (const reserved of ['email_verified', 'phone_number_verified']) {
    if (user.attributes[reserved] !== undefined) {
      errs.push(`set ${reserved} with the EmailVerified/PhoneVerified columns or flags, not as an attribute`);
    }
  }

  if (user.passwordMode === 'SET') {
    if (!user.temporaryPassword) errs.push('PasswordMode is SET but TemporaryPassword is empty');
    else errs.push(...validatePassword(user.temporaryPassword, passwordPolicy));
  } else if (user.passwordMode === 'GENERATE' && user.temporaryPassword) {
    errs.push('TemporaryPassword must be blank when PasswordMode is GENERATE');
  }

  if (user.passwordMode === 'GENERATE' && user.invitation === 'SUPPRESS') {
    warnings.push('PasswordMode GENERATE with Invitation SUPPRESS: Cognito generates a password nobody receives — ' +
      'the user cannot sign in until an admin resets the password or re-sends the invite');
  }
  return { errors: errs, warnings };
}

export function validateConnection({ userPoolId, region }) {
  const errs = [];
  if (!userPoolId) errs.push('Cognito User Pool ID is required (--pool-id or COGNITO_USER_POOL_ID)');
  else if (!POOL_ID_RE.test(userPoolId)) errs.push(`User Pool ID "${userPoolId}" looks malformed (expected e.g. ap-south-1_AbCdEf123)`);
  if (!region) errs.push('AWS region is required (--region or AWS_REGION)');
  else if (!REGION_RE.test(region)) errs.push(`region "${region}" looks malformed`);
  if (userPoolId && region && POOL_ID_RE.test(userPoolId) && !userPoolId.startsWith(`${region}_`)) {
    errs.push(`User Pool ${userPoolId} does not belong to region ${region}`);
  }
  return errs;
}
