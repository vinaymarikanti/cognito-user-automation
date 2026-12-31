#!/usr/bin/env node
// CLI for creating Cognito users — single user, or bulk from an Excel (.xlsx) / CSV file.

import path from 'node:path';
import { Command, Option, InvalidArgumentError } from 'commander';
import { logger, setLogLevel, setAuditFile, maskEmail } from '../src/logger.js';
import { resolveConnection } from '../src/config.js';
import { validateConnection, INVITATION, PASSWORD_MODE } from '../src/validation.js';
import { createClient, getPoolInfo, createCognitoUser, createUsersBulk, summarizeResults, describeAwsError, Status } from '../src/cognitoService.js';
import { readUsersFile, writeReport, writeTemplate } from '../src/sheet.js';
import { isInteractive, confirm, ask, askHidden, readStdin } from '../src/prompt.js';

const collect = (v, prev) => [...prev, v];
const out = (s = '') => process.stdout.write(s + '\n');
const err = (s = '') => process.stderr.write(s + '\n');
/** Case-insensitive enum option (send/SEND/Send all work). */
const enumOpt = (flags, desc, values) => new Option(flags, `${desc} (${values.join('|')})`).argParser((v) => {
  const u = String(v).toUpperCase();
  if (!values.includes(u)) throw new InvalidArgumentError(`Allowed: ${values.join(', ')}`);
  return u;
});

function connectionOptions(cmd) {
  return cmd
    .option('-e, --env <name>', 'named environment from cognito-envs.json (e.g. gm-prod)')
    .option('--env-file <path>', 'path to environments file')
    .option('-p, --pool-id <id>', 'Cognito User Pool ID (or COGNITO_USER_POOL_ID)')
    .option('-r, --region <region>', 'AWS region (or AWS_REGION)')
    .option('--profile <name>', 'AWS named profile; default credential chain if omitted')
    .addOption(new Option('--delivery <medium...>', 'where the invitation goes when Invitation=SEND').choices(['EMAIL', 'SMS']).default(['EMAIL']))
    .addOption(new Option('--missing-group <policy>', 'when a UserGroup does not exist in the pool: warn = create user without it, error = reject user, create = create the group')
      .choices(['warn', 'error', 'create']).default('warn'))
    .option('--dry-run', 'validate and check for existing users, but create nothing')
    .option('-y, --yes', 'skip the interactive confirmation (for CI); protected envs still need --confirm-env')
    .option('--confirm-env <name>', 'non-interactive confirmation for protected envs; must equal the env name')
    .option('--json', 'print machine-readable JSON results to stdout')
    .option('--audit-log <path>', 'append redacted JSON-lines audit log to this file')
    .option('-v, --verbose', 'debug logging (still redacted)');
}

function usage(msg) { const e = new Error(msg); e.exitCode = 2; return e; }

async function setup(opts) {
  if (opts.verbose) setLogLevel('debug');
  if (opts.auditLog) setAuditFile(opts.auditLog);
  let conn;
  try { conn = resolveConnection(opts); } catch (e) { throw usage(e.message); }
  const errs = validateConnection(conn);
  if (errs.length) throw usage(errs.join('\n'));
  const client = createClient(conn);
  const poolInfo = await getPoolInfo(client, conn.userPoolId);
  if (conn.expectedPoolName && !poolInfo.available) {
    throw usage(`Safety check failed: env "${conn.envName}" sets expectedPoolName but this identity cannot call cognito-idp:DescribeUserPool to verify it.`);
  }
  if (conn.expectedPoolName && poolInfo.name !== conn.expectedPoolName) {
    throw usage(`Safety check failed: pool ${conn.userPoolId} is named "${poolInfo.name}", but env "${conn.envName}" expects "${conn.expectedPoolName}".`);
  }
  return { conn, client, poolInfo };
}

function printTarget(conn, poolInfo) {
  err(`\nTarget: ${conn.envName ? `[${conn.envName}] ` : ''}${poolInfo.name ?? '(name unavailable)'} ` +
    `${conn.userPoolId} in ${conn.region}${conn.profile ? ` via profile ${conn.profile}` : ''}`);
  if (poolInfo.available) err(`Required attributes: ${poolInfo.requiredAttributes.join(', ') || 'none'}`);
}

/** Require confirmation before any write. Protected envs need the env name typed. */
async function requireConfirmation(opts, conn, what) {
  if (opts.dryRun) return;
  if (conn.protected) {
    if (opts.confirmEnv) {
      if (opts.confirmEnv !== conn.envName) throw usage(`--confirm-env must be exactly "${conn.envName}"`);
      return;
    }
    if (!isInteractive()) throw usage(`"${conn.envName}" is protected: pass --confirm-env ${conn.envName} when running non-interactively.`);
    const typed = await ask(`\n⚠  ${conn.envName} is a PROTECTED environment. ${what}\nType "${conn.envName}" to proceed: `);
    if (typed !== conn.envName) throw usage('Confirmation did not match — nothing was created.');
    return;
  }
  if (opts.yes) return;
  if (!isInteractive()) throw usage('Refusing to create users without confirmation. Re-run interactively or pass --yes.');
  if (!(await confirm(`\n${what} Proceed?`))) throw usage('Cancelled — nothing was created.');
}

function printResult(r) {
  const ok = r.status === Status.CREATED || r.status === Status.DRY_RUN;
  const icon = { CREATED: '✅', DRY_RUN: '🔎', SKIPPED_EXISTS: '⏭ ', INVALID: '❌', FAILED: '❌' }[r.status] ?? '•';
  out(`${icon} ${r.status.padEnd(14)} ${r.row ? `row ${r.row}  ` : ''}${r.email ?? '(no email)'}`);
  if (r.username && r.username !== r.email) out(`   Username:     ${r.username}`);
  if (r.userStatus) out(`   User status:  ${r.userStatus}`);
  if (r.sub) out(`   Sub (ID):     ${r.sub}`);
  if (ok && r.invitation) out(`   Invitation:   ${r.invitation}   PasswordMode: ${r.passwordMode}   EmailVerified: ${r.emailVerified}   PhoneVerified: ${r.phoneVerified}`);
  if (r.groups?.length) out(`   UserGroup:    ${r.groups.join(', ')}`);
  if (r.error) out(`   ${ok ? 'Note' : 'Reason'}:       ${r.error}`);
  if (r.warning) out(`   ⚠ Warning:    ${r.warning}`);
}

function parseAttrs(list) {
  const attrs = {};
  for (const kv of list) {
    const i = kv.indexOf('=');
    if (i < 1) throw usage(`--attr expects name=value, got "${kv}"`);
    attrs[kv.slice(0, i).trim()] = kv.slice(i + 1);
  }
  return attrs;
}

async function resolvePassword(opts) {
  if (opts.passwordStdin) return (await readStdin()) || undefined;
  if (process.env.COGNITO_TEMP_PASSWORD) return process.env.COGNITO_TEMP_PASSWORD;
  const wantPrompt = opts.promptPassword || (opts.passwordMode === 'SET' && isInteractive());
  if (wantPrompt) {
    if (!isInteractive()) throw usage('--prompt-password needs an interactive terminal; use --password-stdin instead.');
    const a = await askHidden('Temporary password (input hidden): ');
    const b = await askHidden('Confirm temporary password: ');
    if (a !== b) throw usage('Passwords did not match.');
    return a || undefined;
  }
  if (opts.passwordMode === 'SET') {
    throw usage('--password-mode SET needs a password: use --prompt-password, --password-stdin or COGNITO_TEMP_PASSWORD.');
  }
  return undefined; // GENERATE: Cognito creates one
}

const program = new Command();
program
  .name('cognito-users')
  .description('Create AWS Cognito users without the console. Credentials come from IAM roles / AWS profiles — never flags.')
  .version('1.1.0');

// ---------------- create (single user) ----------------
connectionOptions(
  program.command('create')
    .description('create a single user (options mirror the spreadsheet columns)')
    .requiredOption('--email <email>', 'Email (required)')
    .option('-u, --username <username>', 'Username (defaults to the email)')
    .option('--phone <e164>', 'PhoneNumber in E.164, e.g. +919876543210')
    .option('--email-verified', 'EmailVerified = TRUE (default FALSE)')
    .option('--phone-verified', 'PhoneVerified = TRUE (default FALSE; needs --phone)')
    .addOption(enumOpt('--invitation <mode>', 'Invitation: SEND the Cognito welcome message, or SUPPRESS it', INVITATION))
    .option('--suppress-invite', 'shorthand for --invitation SUPPRESS')
    .addOption(enumOpt('--password-mode <mode>', 'PasswordMode: SET your own temporary password, or let Cognito GENERATE one', PASSWORD_MODE))
    .option('--prompt-password', 'prompt for the temporary password (hidden input); implies SET')
    .option('--password-stdin', 'read the temporary password from stdin; implies SET')
    .option('-g, --user-group <name>', 'UserGroup, repeatable', collect, [])
    .option('--group <name>', 'alias for --user-group', collect, [])
    .option('--name <name>', 'name attribute')
    .option('-a, --attr <name=value>', 'extra attribute, repeatable (e.g. custom:tenant=gm)', collect, []),
).action(async (opts) => {
  if (opts.suppressInvite) opts.invitation = 'SUPPRESS';
  const { conn, client, poolInfo } = await setup(opts);
  const temporaryPassword = await resolvePassword(opts);
  const groups = [...opts.userGroup, ...opts.group];
  const raw = {
    email: opts.email,
    username: opts.username,
    temporaryPassword,
    passwordMode: opts.passwordMode,
    invitation: opts.invitation ?? 'SEND',
    emailVerified: Boolean(opts.emailVerified),
    phoneVerified: Boolean(opts.phoneVerified),
    groups: groups.length ? groups : conn.defaultGroups,
    attributes: { ...parseAttrs(opts.attr), ...(opts.name ? { name: opts.name } : {}), ...(opts.phone ? { phone_number: opts.phone } : {}) },
  };
  const common = { userPoolId: conn.userPoolId, poolInfo, desiredDeliveryMediums: opts.delivery, missingGroup: opts.missingGroup };

  printTarget(conn, poolInfo);
  // Pre-flight (validation, groups, existence) before asking, so we don't confirm a doomed request.
  const pre = await createCognitoUser(client, raw, { ...common, dryRun: true });
  err(`User:   ${raw.email}${raw.username ? ` (username ${raw.username})` : ''}   Phone: ${opts.phone ?? '—'}`);
  err(`        EmailVerified ${raw.emailVerified ? 'TRUE' : 'FALSE'} · PhoneVerified ${raw.phoneVerified ? 'TRUE' : 'FALSE'} · ` +
    `Invitation ${pre.invitation} · PasswordMode ${pre.passwordMode}${temporaryPassword ? ' (hidden)' : ''} · UserGroup ${raw.groups.join(', ') || '—'}`);
  if (pre.warning) err(`⚠ ${pre.warning}`);
  if (pre.status !== Status.DRY_RUN || opts.dryRun) return finish([pre], opts);

  await requireConfirmation(opts, conn, `Create 1 user in ${poolInfo.name ?? conn.userPoolId}.`);
  const result = await createCognitoUser(client, raw, common);
  logger.info('create result', { email: maskEmail(result.email), status: result.status, sub: result.sub, error: result.error });
  return finish([result], opts);
});

// ---------------- bulk (Excel / CSV) ----------------
connectionOptions(
  program.command('bulk')
    .description('create users from an Excel (.xlsx) or CSV file — see `cognito-users template`')
    .argument('<file>', 'path to .xlsx or .csv')
    .option('--sheet <name>', 'worksheet name (default: first sheet)')
    .option('--ignore-unknown-columns', 'skip columns that are not recognised instead of failing')
    .option('--report <path>', 'results file (.xlsx or .csv); default: <input>-results-<timestamp> in the input format')
    .addOption(enumOpt('--invitation <mode>', 'default Invitation for rows where the cell is blank', INVITATION))
    .addOption(enumOpt('--password-mode <mode>', 'default PasswordMode for rows where the cell is blank', PASSWORD_MODE))
    .option('--strict', 'abort before creating anything if any row is invalid or errored in pre-flight'),
).action(async (file, opts) => {
  let users;
  try {
    users = await readUsersFile(file, { sheet: opts.sheet, ignoreUnknownColumns: opts.ignoreUnknownColumns });
  } catch (e) { throw usage(e.message); }
  const ext = /\.csv$/i.test(file) ? '.csv' : '.xlsx';
  const report = opts.report ?? path.join(path.dirname(file),
    `${path.basename(file, path.extname(file))}-${opts.dryRun ? 'dryrun' : 'results'}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${ext}`);

  const { conn, client, poolInfo } = await setup(opts);
  const options = {
    userPoolId: conn.userPoolId, poolInfo, desiredDeliveryMediums: opts.delivery, missingGroup: opts.missingGroup,
    defaults: { invitation: opts.invitation, passwordMode: opts.passwordMode, groups: conn.defaultGroups.length ? conn.defaultGroups : undefined },
  };

  printTarget(conn, poolInfo);
  err(`Source: ${users.source} — ${users.length} row(s)${users.ignoredColumns.length ? ` (ignored columns: ${users.ignoredColumns.join(', ')})` : ''}. Running pre-flight checks…`);
  const pre = await createUsersBulk(client, users, { ...options, dryRun: true });
  const s = pre.summary;
  const toCreate = pre.results.filter((r) => r.status === Status.DRY_RUN);
  const tally = (k) => Object.entries(toCreate.reduce((m, r) => ({ ...m, [r[k]]: (m[r[k]] ?? 0) + 1 }), {})).map(([v, n]) => `${n} ${v}`).join(', ');
  err(`Pre-flight: ${s.dryRun} to create, ${s.skippedExisting} already exist/duplicate, ${s.invalid} invalid, ${s.failed} errored.`);
  if (toCreate.length) err(`  To create → Invitation: ${tally('invitation')} · PasswordMode: ${tally('passwordMode')}`);
  for (const r of pre.results) {
    if (r.status !== Status.DRY_RUN) err(`  row ${r.row}: ${r.status} ${r.email ?? ''} — ${r.error}`);
    if (r.warning) err(`  row ${r.row}: ⚠ ${r.warning}`);
  }

  if (opts.strict && (s.invalid || s.failed) && !opts.dryRun) {
    await writeReport(report, pre.results);
    throw usage(`--strict: ${s.invalid + s.failed} row(s) failed pre-flight; nothing was created. Fix them (see ${report}) and re-run.`);
  }
  if (opts.dryRun || s.dryRun === 0) {
    if (s.dryRun === 0 && !opts.dryRun) err('Nothing to create.');
    await writeReport(report, pre.results);
    err(`Report: ${report}`);
    return finish(pre.results, opts, true);
  }
  await requireConfirmation(opts, conn, `Create ${s.dryRun} user(s) in ${poolInfo.name ?? conn.userPoolId}.`);

  const { results } = await createUsersBulk(client, users, options, (r, i, n) => {
    err(`[${i + 1}/${n}] ${r.status} ${maskEmail(r.email)}`);
    logger.debug('bulk row', { row: r.row, email: r.email, status: r.status, sub: r.sub, error: r.error });
  });
  await writeReport(report, results);
  err(`Report: ${report}`);
  return finish(results, opts, true);
});

// ---------------- template ----------------
program.command('template')
  .description('write a ready-to-fill spreadsheet template (.xlsx with dropdowns, or .csv)')
  .argument('[file]', 'output path', 'cognito-users-template.xlsx')
  .option('--no-examples', 'leave out the three example rows')
  .action(async (file, opts) => {
    await writeTemplate(file, { examples: opts.examples });
    err(`Template written: ${file}`);
  });

function finish(results, opts, bulk = false) {
  const summary = summarizeResults(results);
  if (opts.json) {
    out(JSON.stringify({ summary, results }, null, 2));
  } else {
    out('');
    if (!bulk || results.length <= 50) results.forEach(printResult);
    if (bulk) {
      out(`\nSummary: ${summary.total} rows — ${summary.created} created, ${summary.skippedExisting} skipped (existing/duplicate), ` +
        `${summary.invalid} invalid, ${summary.failed} failed${summary.dryRun ? `, ${summary.dryRun} would be created (dry run)` : ''}` +
        `${summary.withWarnings ? `, ${summary.withWarnings} with warnings` : ''}.`);
    }
  }
  process.exitCode = summary.failed || summary.invalid ? 1 : 0;
}

program.parseAsync().catch((e) => {
  const msg = e.exitCode || e.name === 'Error' ? e.message : describeAwsError(e);
  process.stderr.write(`\nError: ${msg}\n`);
  process.exitCode = e.exitCode ?? 1;
});
