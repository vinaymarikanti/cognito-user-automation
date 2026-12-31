import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { mockClient } from 'aws-sdk-client-mock';
import {
  CognitoIdentityProviderClient, AdminCreateUserCommand, AdminGetUserCommand, CreateGroupCommand,
  AdminAddUserToGroupCommand, ListUsersCommand, GetGroupCommand, DescribeUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { createCognitoUser, createUsersBulk, getPoolInfo, Status } from '../src/cognitoService.js';
import { validateUser, normalizeUser, validateConnection } from '../src/validation.js';
import { redact } from '../src/logger.js';
import { readUsersFile, writeReport, writeTemplate } from '../src/sheet.js';

const POOL = 'ap-south-1_Test123';
const cog = mockClient(CognitoIdentityProviderClient);
const client = new CognitoIdentityProviderClient({ region: 'ap-south-1' });
const awsErr = (name) => Object.assign(new Error(name), { name });
const opts = { userPoolId: POOL, poolInfo: { requiredAttributes: ['email'], usernameAttributes: [] } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cog-'));
const createInput = (i = 0) => cog.commandCalls(AdminCreateUserCommand)[i].args[0].input;
const attr = (input, name) => input.UserAttributes.find((a) => a.Name === name)?.Value;

beforeEach(() => {
  cog.reset();
  cog.on(AdminGetUserCommand).rejects(awsErr('UserNotFoundException'));
  cog.on(ListUsersCommand).resolves({ Users: [] });
  cog.on(GetGroupCommand).rejects(awsErr('ResourceNotFoundException')); // no groups yet
  cog.on(AdminCreateUserCommand).callsFake((input) => ({
    User: { Username: input.Username, UserStatus: 'FORCE_CHANGE_PASSWORD', Enabled: true,
      Attributes: [...input.UserAttributes, { Name: 'sub', Value: 'sub-123' }] },
  }));
  cog.on(AdminAddUserToGroupCommand).resolves({});
  cog.on(CreateGroupCommand).resolves({});
});

// ---------- the screenshot template ----------

const SCREENSHOT_CSV = `Email,Username,PhoneNumber,EmailVerified,PhoneVerified,Invitation,PasswordMode,TemporaryPassword,UserGroup
user1@example.com,user1,+919876543210,TRUE,FALSE,SUPPRESS,SET,Temp@12345,Admin
user2@example.com,user2,,FALSE,FALSE,SEND,GENERATE,,Users
user3@example.com,,+919876543211,TRUE,TRUE,SUPPRESS,GENERATE,,Users
`;

test('screenshot rows (CSV) map to the right AdminCreateUser calls', async () => {
  const f = path.join(tmp(), 'users.csv');
  fs.writeFileSync(f, SCREENSHOT_CSV);
  const users = await readUsersFile(f);
  const { summary, results } = await createUsersBulk(client, users, opts);
  assert.equal(summary.created, 3);

  const [u1, u2, u3] = [0, 1, 2].map(createInput);
  assert.equal(u1.Username, 'user1');
  assert.equal(u1.MessageAction, 'SUPPRESS');
  assert.equal(u1.TemporaryPassword, 'Temp@12345');
  assert.equal(attr(u1, 'email_verified'), 'true');
  assert.equal(attr(u1, 'phone_number'), '+919876543210');
  assert.equal(attr(u1, 'phone_number_verified'), 'false');

  assert.equal(u2.Username, 'user2');
  assert.equal(u2.MessageAction, undefined);
  assert.deepEqual(u2.DesiredDeliveryMediums, ['EMAIL']);
  assert.equal(u2.TemporaryPassword, undefined);
  assert.equal(attr(u2, 'email_verified'), 'false');
  assert.equal(attr(u2, 'phone_number_verified'), undefined);

  assert.equal(u3.Username, 'user3@example.com'); // blank Username → email
  assert.equal(attr(u3, 'phone_number_verified'), 'true');

  // No groups exist yet → users created, group skipped with a warning
  assert.equal(cog.commandCalls(AdminAddUserToGroupCommand).length, 0);
  assert.match(results[0].warning, /UserGroup "Admin" does not exist/);
  assert.match(results[2].warning, /GENERATE with Invitation SUPPRESS/);
  assert.ok(!JSON.stringify(results).includes('Temp@12345'));
});

test('screenshot rows (Excel) parse identically, incl. booleans, hyperlinks and text phones', async () => {
  const f = path.join(tmp(), 'users.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  ws.addRow(['Email', 'Username', 'PhoneNumber', 'EmailVerified', 'PhoneVerified', 'Invitation', 'PasswordMode', 'TemporaryPassword', 'UserGroup']);
  ws.addRow([{ text: 'user1@example.com', hyperlink: 'mailto:user1@example.com' }, 'user1', '+919876543210', true, false, 'SUPPRESS', 'SET', 'Temp@12345', 'Admin']);
  ws.addRow(['user2@example.com', 'user2', null, false, false, 'SEND', 'GENERATE', null, 'Users']);
  ws.addRow([]); // blank row skipped
  ws.addRow(['user3@example.com', null, '+919876543211', true, true, 'suppress', 'generate', null, 'Users']);
  await wb.xlsx.writeFile(f);

  const users = await readUsersFile(f);
  assert.equal(users.length, 3);
  assert.deepEqual(users.map((u) => u.__row), [2, 3, 5]);
  const n = users.map((u) => normalizeUser(u));
  assert.deepEqual(n.map((u) => u.email), ['user1@example.com', 'user2@example.com', 'user3@example.com']);
  assert.deepEqual(n.map((u) => u.invitation), ['SUPPRESS', 'SEND', 'SUPPRESS']);
  assert.deepEqual(n.map((u) => u.passwordMode), ['SET', 'GENERATE', 'GENERATE']);
  assert.deepEqual(n.map((u) => u.emailVerified), [true, false, true]);
  assert.deepEqual(n.map((u) => u.phoneVerified), [false, false, true]);
  assert.deepEqual(n.map((u) => u.groups), [['Admin'], ['Users'], ['Users']]);
});

test('template round-trips: generated xlsx and csv are readable', async () => {
  const d = tmp();
  for (const f of ['t.xlsx', 't.csv']) {
    await writeTemplate(path.join(d, f));
    const users = await readUsersFile(path.join(d, f));
    assert.equal(users.length, 3, f);
    assert.equal(normalizeUser(users[0]).temporaryPassword, 'Temp@12345');
  }
});

test('flexible headers ("Phone Number", email_verified) and unknown-column guard', async () => {
  const d = tmp();
  const f = path.join(d, 'a.csv');
  fs.writeFileSync(f, 'E-mail Address,Phone Number,email_verified,Name,custom:tenant\na@b.co,+14155550123,yes,Ann,gm\n');
  const [u] = await readUsersFile(f);
  const n = normalizeUser(u);
  assert.equal(n.attributes.phone_number, '+14155550123');
  assert.equal(n.attributes.name, 'Ann');
  assert.equal(n.attributes['custom:tenant'], 'gm');
  assert.equal(n.emailVerified, true);

  const g = path.join(d, 'b.csv');
  fs.writeFileSync(g, 'Email,Department\na@b.co,Ops\n');
  await assert.rejects(readUsersFile(g), /Unknown column\(s\): Department/);
  assert.equal((await readUsersFile(g, { ignoreUnknownColumns: true })).length, 1);
  await assert.rejects(readUsersFile(path.join(d, 'x.xls')), /not found/);
});

// ---------- validation rules ----------

const v = (input) => validateUser(normalizeUser(input), { requiredAttributes: ['email'] });

test('PasswordMode rules', () => {
  assert.match(v({ email: 'a@b.co', passwordMode: 'SET' }).errors.join(), /TemporaryPassword is empty/);
  assert.match(v({ email: 'a@b.co', passwordMode: 'GENERATE', temporaryPassword: 'Temp@12345' }).errors.join(), /must be blank/);
  assert.match(v({ email: 'a@b.co', passwordMode: 'SET', temporaryPassword: 'weak' }).errors.join(), /at least 8/);
  assert.deepEqual(v({ email: 'a@b.co', temporaryPassword: 'Temp@12345' }).errors, []); // inferred SET
  assert.match(v({ email: 'a@b.co', passwordMode: 'MAYBE' }).errors.join(), /PasswordMode must be one of SET\/GENERATE/);
});

test('boolean, invitation and phone rules', () => {
  assert.match(v({ email: 'a@b.co', emailVerified: 'ture' }).errors.join(), /EmailVerified must be TRUE or FALSE/);
  assert.match(v({ email: 'a@b.co', invitation: 'EMAIL' }).errors.join(), /Invitation must be one of SEND\/SUPPRESS/);
  assert.match(v({ email: 'a@b.co', phoneVerified: 'TRUE' }).errors.join(), /PhoneNumber is empty/);
  assert.match(v({ email: 'a@b.co', attributes: { phone_number: '919876543210' } }).errors.join(), /dropped the leading "\+"/);
  assert.match(v({ email: 'nope' }).errors.join(), /not a valid address/);
  assert.match(v({ email: 'a@b.co', invitation: 'SUPPRESS' }).warnings.join(), /nobody receives/);
});

test('required attributes from pool schema are enforced', () => {
  const { errors } = validateUser(normalizeUser({ email: 'a@b.co' }), { requiredAttributes: ['email', 'name'] });
  assert.deepEqual(errors, ['required attribute "name" is missing']);
});

// ---------- groups ----------

test('missing group policy: warn (default) / error / create', async () => {
  const w = await createCognitoUser(client, { email: 'a@b.co', groups: ['Admin'] }, opts);
  assert.equal(w.status, Status.CREATED);
  assert.deepEqual(w.groups, []);

  const e = await createCognitoUser(client, { email: 'b@b.co', groups: ['Admin'] }, { ...opts, missingGroup: 'error' });
  assert.equal(e.status, Status.INVALID);
  assert.equal(cog.commandCalls(AdminCreateUserCommand).length, 1);

  const c = await createCognitoUser(client, { email: 'c@b.co', groups: ['Admin'] }, { ...opts, missingGroup: 'create' });
  assert.equal(c.status, Status.CREATED);
  assert.deepEqual(c.groups, ['Admin']);
  assert.equal(cog.commandCalls(CreateGroupCommand).length, 1);
  assert.match(c.warning, /created UserGroup "Admin"/);
});

test('existing group: user is added', async () => {
  cog.on(GetGroupCommand).resolves({ Group: { GroupName: 'Users' } });
  const r = await createCognitoUser(client, { email: 'a@b.co', groups: ['Users'] }, opts);
  assert.deepEqual(r.groups, ['Users']);
  assert.equal(r.warning, undefined);
});

// ---------- existence / errors ----------

test('skips when username exists', async () => {
  cog.on(AdminGetUserCommand).resolves({ Username: 'a@b.co', UserStatus: 'CONFIRMED', UserAttributes: [{ Name: 'sub', Value: 's1' }] });
  const r = await createCognitoUser(client, { email: 'a@b.co' }, opts);
  assert.equal(r.status, Status.SKIPPED_EXISTS);
  assert.equal(r.sub, 's1');
  assert.equal(cog.commandCalls(AdminCreateUserCommand).length, 0);
});

test('skips when email is used by a different username', async () => {
  cog.on(ListUsersCommand).resolves({ Users: [{ Username: 'other', UserStatus: 'CONFIRMED', Attributes: [{ Name: 'email', Value: 'a@b.co' }] }] });
  const r = await createCognitoUser(client, { email: 'a@b.co', username: 'newname' }, opts);
  assert.equal(r.status, Status.SKIPPED_EXISTS);
  assert.match(r.error, /email already in use by user "other"/);
});

test('AWS errors become readable failures', async () => {
  cog.on(AdminCreateUserCommand).rejects(awsErr('InvalidPasswordException'));
  const r = await createCognitoUser(client, { email: 'a@b.co' }, opts);
  assert.equal(r.status, Status.FAILED);
  assert.match(r.error, /password policy/);
});

test('dry run creates nothing', async () => {
  const r = await createCognitoUser(client, { email: 'a@b.co' }, { ...opts, dryRun: true });
  assert.equal(r.status, Status.DRY_RUN);
  assert.equal(cog.commandCalls(AdminCreateUserCommand).length, 0);
});

test('bulk: in-file duplicates skipped, summary correct', async () => {
  const users = [{ email: 'a@b.co' }, { email: 'A@b.co' }, { email: 'bad' }, { email: 'c@d.co' }];
  const { summary, results } = await createUsersBulk(client, users, opts);
  assert.deepEqual(
    { total: summary.total, created: summary.created, skipped: summary.skippedExisting, invalid: summary.invalid },
    { total: 4, created: 2, skipped: 1, invalid: 1 },
  );
  assert.match(results[1].error, /duplicate email/);
});

// ---------- output / misc ----------

test('reports (xlsx and csv) never contain passwords', async () => {
  const d = tmp();
  const f = path.join(d, 'users.csv');
  fs.writeFileSync(f, SCREENSHOT_CSV);
  const { results } = await createUsersBulk(client, await readUsersFile(f), opts);
  await writeReport(path.join(d, 'r.csv'), results);
  await writeReport(path.join(d, 'r.xlsx'), results);
  assert.ok(!fs.readFileSync(path.join(d, 'r.csv'), 'utf8').includes('Temp@12345'));
  const back = await readUsersFile(path.join(d, 'r.xlsx'), { ignoreUnknownColumns: true });
  assert.ok(!JSON.stringify(back.map((u) => normalizeUser(u))).includes('Temp@12345'));
});

test('redact strips secrets and masks PII', () => {
  const r = redact({ TemporaryPassword: 'p@ss', Username: 'asha@example.com', UserAttributes: [{ Name: 'phone_number', Value: '+919876543210' }] });
  assert.equal(r.TemporaryPassword, '[REDACTED]');
  assert.equal(r.Username, 'as***@example.com');
  assert.equal(r.UserAttributes[0].Value, '+9***');
});

test('connection validation catches region/pool mismatch', () => {
  assert.match(validateConnection({ userPoolId: 'us-east-1_abc', region: 'ap-south-1' }).join(), /does not belong/);
  assert.deepEqual(validateConnection({ userPoolId: 'ap-south-1_abc', region: 'ap-south-1' }), []);
});

test('pool info reads required attributes and degrades on AccessDenied', async () => {
  cog.on(DescribeUserPoolCommand).resolves({ UserPool: { Name: 'gm', Id: POOL, SchemaAttributes: [{ Name: 'email', Required: true }, { Name: 'name', Required: true }, { Name: 'phone_number', Required: false }] } });
  assert.deepEqual((await getPoolInfo(client, POOL)).requiredAttributes, ['email', 'name']);
  cog.on(DescribeUserPoolCommand).rejects(awsErr('AccessDeniedException'));
  assert.equal((await getPoolInfo(client, POOL)).available, false);
});
