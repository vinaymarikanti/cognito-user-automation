// Reusable Cognito service functions (AWS SDK for JavaScript v3).
// Credentials come from the default provider chain (IAM role, SSO, env, ~/.aws profile).
// Nothing in here hardcodes keys or logs passwords.

import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminAddUserToGroupCommand,
  CreateGroupCommand,
  DescribeUserPoolCommand,
  GetGroupCommand,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { fromIni } from '@aws-sdk/credential-providers';
import { logger } from './logger.js';
import { normalizeUser, validateUser } from './validation.js';

export const Status = {
  CREATED: 'CREATED',
  SKIPPED_EXISTS: 'SKIPPED_EXISTS',
  INVALID: 'INVALID',
  FAILED: 'FAILED',
  DRY_RUN: 'DRY_RUN',
};

/** Build a Cognito client. `profile` is optional; otherwise the default chain is used. */
export function createClient({ region, profile } = {}) {
  return new CognitoIdentityProviderClient({
    region,
    maxAttempts: 5, // SDK adaptive retries cover throttling during bulk runs
    retryMode: 'adaptive',
    ...(profile ? { credentials: fromIni({ profile }) } : {}),
  });
}

/** Turn AWS SDK errors into messages a human can act on. */
export function describeAwsError(err) {
  const name = err?.name ?? 'Error';
  const map = {
    UsernameExistsException: 'A user with this username already exists in the pool.',
    AliasExistsException: 'Another user already uses this email/phone as an alias.',
    InvalidPasswordException: 'Temporary password does not meet the pool password policy.',
    InvalidParameterException: 'Cognito rejected a parameter (check attribute names/format, and that the attribute is writable).',
    ResourceNotFoundException: 'User pool or group not found — check the pool ID, region and group name.',
    UserNotFoundException: 'User not found.',
    NotAuthorizedException: 'Not authorized for this Cognito action.',
    AccessDeniedException: 'Your AWS identity lacks IAM permission for this action.',
    UnrecognizedClientException: 'AWS credentials are invalid or expired.',
    ExpiredTokenException: 'AWS session token has expired — refresh your credentials (e.g. aws sso login).',
    CredentialsProviderError: 'No AWS credentials found. Configure a profile, SSO session, env vars or an IAM role.',
    TooManyRequestsException: 'Cognito throttled the request even after retries — try again or slow down.',
    LimitExceededException: 'A Cognito service limit was hit.',
    CodeDeliveryFailureException: 'User was not created because the invitation message could not be delivered.',
    UnsupportedUserStateException: 'User is in a state that does not allow this operation.',
  };
  const hint = map[name];
  return hint ? `${name}: ${hint} (${err.message})` : `${name}: ${err?.message ?? String(err)}`;
}

/**
 * Read pool metadata: name, required attributes, password policy, username config.
 * Degrades gracefully if cognito-idp:DescribeUserPool is not permitted.
 */
export async function getPoolInfo(client, userPoolId) {
  try {
    const { UserPool } = await client.send(new DescribeUserPoolCommand({ UserPoolId: userPoolId }));
    const requiredAttributes = (UserPool.SchemaAttributes ?? [])
      .filter((a) => a.Required && a.Name !== 'sub' && a.Name !== 'identities')
      .map((a) => a.Name);
    return {
      name: UserPool.Name,
      id: UserPool.Id,
      requiredAttributes,
      passwordPolicy: UserPool.Policies?.PasswordPolicy,
      usernameAttributes: UserPool.UsernameAttributes ?? [], // e.g. ['email'] → email is the username
      aliasAttributes: UserPool.AliasAttributes ?? [],
      available: true,
    };
  } catch (err) {
    if (!['AccessDeniedException', 'NotAuthorizedException'].includes(err.name)) {
      const e = new Error(describeAwsError(err));
      e.exitCode = 2;
      throw e;
    }
    logger.warn(`Could not describe user pool; required-attribute checks limited. ${describeAwsError(err)}`);
    return { id: userPoolId, requiredAttributes: ['email'], usernameAttributes: [], aliasAttributes: [], available: false };
  }
}

/** Confirm a group exists. Returns true/false; throws on unexpected errors. */
export async function groupExists(client, userPoolId, groupName) {
  try {
    await client.send(new GetGroupCommand({ UserPoolId: userPoolId, GroupName: groupName }));
    return true;
  } catch (err) {
    if (err.name === 'ResourceNotFoundException') return false;
    throw err;
  }
}

/** Look up a user by username (or alias). Returns the user or null. */
export async function getUserByUsername(client, userPoolId, username) {
  try {
    const res = await client.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }));
    return res;
  } catch (err) {
    if (err.name === 'UserNotFoundException') return null;
    throw err;
  }
}

/** Find users whose email attribute matches (case-insensitive storage is lower-cased on input). */
export async function findUsersByEmail(client, userPoolId, email) {
  const safe = email.replace(/["\\]/g, ''); // the filter grammar uses double quotes
  const res = await client.send(new ListUsersCommand({
    UserPoolId: userPoolId,
    Filter: `email = "${safe}"`,
    Limit: 2,
  }));
  return res.Users ?? [];
}

/**
 * Check whether a user already exists, by username and by email.
 * Returns { exists, reason, user }.
 */
export async function checkExistingUser(client, userPoolId, { username, email }) {
  const byUsername = await getUserByUsername(client, userPoolId, username);
  if (byUsername) {
    return { exists: true, reason: `username "${username}" already exists`, user: summarize(byUsername.UserAttributes, byUsername) };
  }
  const byEmail = await findUsersByEmail(client, userPoolId, email);
  if (byEmail.length > 0) {
    const u = byEmail[0];
    return { exists: true, reason: `email already in use by user "${u.Username}"`, user: summarize(u.Attributes, u) };
  }
  return { exists: false };
}

function summarize(attrs = [], u = {}) {
  const get = (n) => attrs.find((a) => a.Name === n)?.Value;
  return {
    username: u.Username,
    email: get('email'),
    sub: get('sub'),
    status: u.UserStatus,
    enabled: u.Enabled,
  };
}

/**
 * Resolve the user's groups against the pool according to `missingGroup` policy:
 *   'warn'   (default) – create the user anyway, skip the missing group, add a warning
 *   'error'  – reject the user as INVALID
 *   'create' – create the group (cognito-idp:CreateGroup) and add the user to it
 * Caches lookups in `groupCache` (Map name → true|false) across a bulk run.
 */
async function resolveGroups(client, userPoolId, groups, { missingGroup = 'warn', groupCache, dryRun }) {
  const assign = [];
  const toCreate = [];
  const warnings = [];
  for (const g of groups) {
    if (!groupCache.has(g)) groupCache.set(g, await groupExists(client, userPoolId, g));
    if (groupCache.get(g)) { assign.push(g); continue; }
    if (missingGroup === 'error') return { error: `UserGroup "${g}" does not exist in the pool` };
    if (missingGroup === 'create') {
      toCreate.push(g);
      assign.push(g);
      if (dryRun) warnings.push(`UserGroup "${g}" does not exist and would be created`);
    } else {
      warnings.push(`UserGroup "${g}" does not exist in the pool — group assignment skipped`);
    }
  }
  return { assign, toCreate, warnings };
}

/**
 * Create one user end-to-end:
 *   normalise → validate → group check → existence/duplicate check → AdminCreateUser → add to group(s).
 *
 * options:
 *   userPoolId (required), poolInfo (from getPoolInfo), dryRun,
 *   defaults: values for blank fields { invitation, passwordMode, emailVerified, phoneVerified, groups }
 *   desiredDeliveryMediums: ['EMAIL'] | ['SMS'] | ['EMAIL','SMS']   (used when Invitation = SEND)
 *   missingGroup: 'warn' | 'error' | 'create'
 *   groupCache: Map shared across a bulk run
 *
 * Always resolves (never throws) with a result object safe to print/log (never contains the password).
 */
export async function createCognitoUser(client, rawUser, options) {
  const {
    userPoolId, poolInfo = {}, dryRun = false, defaults = {},
    desiredDeliveryMediums = ['EMAIL'], missingGroup = 'warn', groupCache = new Map(),
  } = options;
  const user = normalizeUser(rawUser, defaults);

  // If the pool uses email as the username, Cognito requires Username to be the email.
  if (poolInfo.usernameAttributes?.includes('email') && user.username !== user.email) {
    logger.warn(`Pool uses email as username; ignoring supplied username for ${user.email}`);
    user.username = user.email;
  }

  const base = {
    email: user.email, username: user.username, groups: user.groups,
    invitation: user.invitation, passwordMode: user.passwordMode,
    emailVerified: user.emailVerified, phoneVerified: user.phoneVerified,
  };
  const { errors, warnings } = validateUser(user, {
    requiredAttributes: poolInfo.requiredAttributes ?? ['email'],
    passwordPolicy: poolInfo.passwordPolicy,
  });
  if (errors.length) return { ...base, status: Status.INVALID, error: errors.join('; ') };

  try {
    const grp = await resolveGroups(client, userPoolId, user.groups, { missingGroup, groupCache, dryRun });
    if (grp.error) return { ...base, status: Status.INVALID, error: grp.error };
    warnings.push(...grp.warnings);
    const warn = () => (warnings.length ? { warning: warnings.join('; ') } : {});

    const existing = await checkExistingUser(client, userPoolId, user);
    if (existing.exists) {
      return { ...base, status: Status.SKIPPED_EXISTS, error: existing.reason, sub: existing.user?.sub, userStatus: existing.user?.status };
    }

    if (dryRun) return { ...base, status: Status.DRY_RUN, userStatus: 'WOULD_CREATE', ...warn() };

    const UserAttributes = Object.entries(user.attributes).map(([Name, Value]) => ({ Name, Value }));
    UserAttributes.push({ Name: 'email_verified', Value: String(user.emailVerified) });
    if (user.attributes.phone_number) {
      UserAttributes.push({ Name: 'phone_number_verified', Value: String(user.phoneVerified) });
    }

    const suppress = user.invitation === 'SUPPRESS';
    const input = {
      UserPoolId: userPoolId,
      Username: user.username,
      UserAttributes,
      ...(suppress ? { MessageAction: 'SUPPRESS' } : { DesiredDeliveryMediums: desiredDeliveryMediums }),
      ...(user.passwordMode === 'SET' ? { TemporaryPassword: user.temporaryPassword } : {}),
    };
    logger.debug('AdminCreateUser', input); // redacted by logger

    const res = await client.send(new AdminCreateUserCommand(input));
    const created = summarize(res.User?.Attributes, res.User);

    for (const g of grp.toCreate) {
      if (groupCache.get(g)) continue; // created earlier in this run
      try {
        await client.send(new CreateGroupCommand({ UserPoolId: userPoolId, GroupName: g }));
        groupCache.set(g, true);
        warnings.push(`created UserGroup "${g}"`);
      } catch (err) {
        if (err.name === 'GroupExistsException') groupCache.set(g, true);
        else warnings.push(`could not create UserGroup "${g}": ${describeAwsError(err)}`);
      }
    }
    const joined = [];
    for (const g of grp.assign) {
      if (!groupCache.get(g)) continue;
      try {
        await client.send(new AdminAddUserToGroupCommand({ UserPoolId: userPoolId, Username: res.User.Username, GroupName: g }));
        joined.push(g);
      } catch (err) {
        warnings.push(`user created but not added to UserGroup "${g}": ${describeAwsError(err)}`);
      }
    }

    return {
      ...base,
      username: created.username ?? user.username,
      groups: joined,
      status: Status.CREATED,
      userStatus: created.status,
      sub: created.sub,
      enabled: created.enabled,
      ...warn(),
    };
  } catch (err) {
    return { ...base, status: Status.FAILED, error: describeAwsError(err) };
  }
}

/**
 * Create many users one at a time. Duplicate emails/usernames inside the batch
 * are skipped before any AWS call. `onResult` is called after each user.
 */
export async function createUsersBulk(client, rawUsers, options, onResult = () => {}) {
  const seenEmails = new Set();
  const seenUsernames = new Set();
  const groupCache = new Map();
  const results = [];

  for (let i = 0; i < rawUsers.length; i++) {
    const raw = rawUsers[i];
    const n = normalizeUser(raw, options.defaults);
    let result;
    const emailKey = n.email?.toLowerCase();
    const userKey = n.username?.toLowerCase();
    if (emailKey && seenEmails.has(emailKey)) {
      result = { email: n.email, username: n.username, status: Status.SKIPPED_EXISTS, error: 'duplicate email earlier in this file' };
    } else if (userKey && seenUsernames.has(userKey)) {
      result = { email: n.email, username: n.username, status: Status.SKIPPED_EXISTS, error: 'duplicate username earlier in this file' };
    } else {
      if (emailKey) seenEmails.add(emailKey);
      if (userKey) seenUsernames.add(userKey);
      result = await createCognitoUser(client, raw, { ...options, groupCache });
    }
    result.row = raw.__row ?? i + 1;
    results.push(result);
    onResult(result, i, rawUsers.length);
  }
  return { results, summary: summarizeResults(results) };
}

export function summarizeResults(results) {
  const count = (s) => results.filter((r) => r.status === s).length;
  return {
    total: results.length,
    created: count(Status.CREATED),
    skippedExisting: count(Status.SKIPPED_EXISTS),
    invalid: count(Status.INVALID),
    failed: count(Status.FAILED),
    dryRun: count(Status.DRY_RUN),
    withWarnings: results.filter((r) => r.warning).length,
  };
}
