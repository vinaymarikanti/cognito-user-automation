// Spreadsheet import/export (Excel .xlsx/.xlsm and .csv) for bulk user creation.

import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { parse } from 'csv-parse/sync';

/**
 * Template columns (header text → internal field). Header matching ignores case,
 * spaces, underscores and hyphens, so "Phone Number", "phone_number" and "PhoneNumber" all work.
 */
export const TEMPLATE_COLUMNS = [
  { header: 'Email', field: 'email', required: true, note: 'Required. Becomes the email attribute (lower-cased).' },
  { header: 'Username', field: 'username', note: 'Optional. Defaults to Email. Ignored if the pool uses email as the username.' },
  { header: 'PhoneNumber', field: 'phone_number', note: 'Optional. E.164 with leading + e.g. +919876543210. Keep this column formatted as Text.' },
  { header: 'EmailVerified', field: 'emailVerified', values: ['TRUE', 'FALSE'], note: 'TRUE / FALSE (blank = FALSE).' },
  { header: 'PhoneVerified', field: 'phoneVerified', values: ['TRUE', 'FALSE'], note: 'TRUE / FALSE (blank = FALSE). TRUE needs a PhoneNumber.' },
  { header: 'Invitation', field: 'invitation', values: ['SEND', 'SUPPRESS'], note: 'SEND = Cognito sends the welcome message; SUPPRESS = no message (blank = SEND).' },
  { header: 'PasswordMode', field: 'passwordMode', values: ['SET', 'GENERATE'], note: 'SET = use TemporaryPassword; GENERATE = Cognito generates one (blank = SET if TemporaryPassword is filled, else GENERATE).' },
  { header: 'TemporaryPassword', field: 'temporaryPassword', note: 'Required when PasswordMode = SET, must be blank for GENERATE. Must meet the pool password policy.' },
  { header: 'UserGroup', field: 'userGroup', note: 'Optional. One group, or several separated by ";". Missing groups: see --missing-group.' },
];

const norm = (h) => String(h ?? '').toLowerCase().replace(/[\s_\-]/g, '');

const HEADER_ALIASES = {
  email: 'email', emailaddress: 'email',
  username: 'username', user: 'username',
  phonenumber: 'phone_number', phone: 'phone_number', mobile: 'phone_number',
  emailverified: 'emailVerified',
  phoneverified: 'phoneVerified', phonenumberverified: 'phoneVerified',
  invitation: 'invitation', invite: 'invitation', messageaction: 'invitation',
  passwordmode: 'passwordMode',
  temporarypassword: 'temporaryPassword', temppassword: 'temporaryPassword', password: 'temporaryPassword',
  usergroup: 'userGroup', usergroups: 'userGroup', group: 'userGroup', groups: 'userGroup',
  // Standard Cognito attributes, so friendly headers like "Name" or "Given Name" work.
  name: 'name', givenname: 'given_name', firstname: 'given_name', familyname: 'family_name', lastname: 'family_name',
  middlename: 'middle_name', nickname: 'nickname', preferredusername: 'preferred_username', locale: 'locale',
  zoneinfo: 'zoneinfo', birthdate: 'birthdate', gender: 'gender', address: 'address', website: 'website',
  picture: 'picture', profile: 'profile',
};
const ATTRIBUTE_FIELDS = new Set(['email', 'phone_number', 'name', 'given_name', 'family_name', 'middle_name', 'nickname',
  'preferred_username', 'locale', 'zoneinfo', 'birthdate', 'gender', 'address', 'website', 'picture', 'profile']);

/** Map raw headers to fields. Unknown columns are an error unless ignoreUnknown. `custom:*` passes through. */
export function mapHeaders(headers, { ignoreUnknown = false } = {}) {
  const mapping = [];
  const unknown = [];
  const seen = new Map();
  headers.forEach((h, i) => {
    const raw = String(h ?? '').trim();
    if (!raw) { mapping[i] = null; return; }
    let field = /^custom:/i.test(raw) ? `custom:${raw.slice(7).trim()}` : HEADER_ALIASES[norm(raw)];
    if (!field) { unknown.push(raw); mapping[i] = null; return; }
    if (seen.has(field)) throw new Error(`Columns "${seen.get(field)}" and "${raw}" both map to ${field}`);
    seen.set(field, raw);
    mapping[i] = field;
  });
  if (!seen.has('email')) throw new Error(`Spreadsheet must have an "Email" column (found: ${headers.filter(Boolean).join(', ')})`);
  if (unknown.length && !ignoreUnknown) {
    throw new Error(`Unknown column(s): ${unknown.join(', ')}. Expected: ${TEMPLATE_COLUMNS.map((c) => c.header).join(', ')} ` +
      '(plus standard attributes like Name, or custom:<attr>). Use --ignore-unknown-columns to skip them.');
  }
  return { mapping, unknown };
}

/** Turn a mapped row into the raw user shape consumed by normalizeUser(). */
function rowToUser(values, mapping, rowNumber) {
  const user = { attributes: {} };
  mapping.forEach((field, i) => {
    if (!field) return;
    const v = values[i];
    if (v === undefined || v === null || v === '') return;
    if (ATTRIBUTE_FIELDS.has(field) || field.startsWith('custom:')) user.attributes[field] = String(v).trim();
    else user[field] = typeof v === 'boolean' ? v : String(v).trim();
  });
  if (user.attributes.email) user.email = user.attributes.email;
  Object.defineProperty(user, '__row', { value: rowNumber, enumerable: false });
  return user;
}

const isEmptyRow = (vals) => vals.every((v) => v === undefined || v === null || String(v).trim() === '');

/** Convert an ExcelJS cell value to a plain string/boolean. Handles hyperlinks, formulas, rich text, dates. */
function cellValue(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v) return cellValue(v.result);                // formula
    if ('text' in v) return cellValue(v.text);                    // hyperlink (Excel auto-links emails)
    if (Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('');
    if ('error' in v) return undefined;
  }
  return String(v);
}

async function readXlsx(file, { sheet }) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = sheet ? wb.getWorksheet(sheet) : wb.worksheets.find((w) => w.state !== 'hidden' && w.name !== 'Instructions');
  if (!ws) {
    throw new Error(sheet ? `Worksheet "${sheet}" not found (sheets: ${wb.worksheets.map((w) => w.name).join(', ')})` : 'Workbook has no worksheets');
  }
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const vals = [];
    for (let c = 1; c <= ws.columnCount; c++) vals.push(cellValue(row.getCell(c).value));
    rows.push({ rowNumber, vals });
  });
  return { rows, source: `${path.basename(file)} › ${ws.name}` };
}

function readCsv(file) {
  const text = fs.readFileSync(file, 'utf8');
  const records = parse(text, { skip_empty_lines: true, bom: true, relax_column_count: true });
  return { rows: records.map((vals, i) => ({ rowNumber: i + 1, vals })), source: path.basename(file) };
}

/**
 * Read users from .xlsx/.xlsm or .csv. The first non-empty row is the header.
 * Returns an array of raw users (each with a non-enumerable __row = spreadsheet row number).
 */
export async function readUsersFile(file, { sheet, ignoreUnknownColumns = false } = {}) {
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const ext = path.extname(file).toLowerCase();
  let data;
  if (ext === '.xlsx' || ext === '.xlsm') data = await readXlsx(file, { sheet });
  else if (ext === '.csv' || ext === '.txt') data = readCsv(file);
  else if (ext === '.xls') throw new Error('Legacy .xls is not supported — open it in Excel and "Save As" .xlsx (or .csv).');
  else throw new Error(`Unsupported file type "${ext}". Use .xlsx or .csv.`);

  const rows = data.rows.filter((r) => !isEmptyRow(r.vals));
  if (rows.length < 2) throw new Error(`${data.source} has no data rows below the header`);
  const [header, ...body] = rows;
  const { mapping, unknown } = mapHeaders(header.vals, { ignoreUnknown: ignoreUnknownColumns });
  const users = body.map((r) => rowToUser(r.vals, mapping, r.rowNumber));
  return Object.assign(users, { source: data.source, ignoredColumns: unknown });
}

// ---------- output ----------

const REPORT_COLS = [
  ['row', 'Row'], ['email', 'Email'], ['username', 'Username'], ['status', 'Result'], ['userStatus', 'UserStatus'],
  ['sub', 'Sub'], ['invitation', 'Invitation'], ['passwordMode', 'PasswordMode'], ['groups', 'UserGroup'],
  ['error', 'Error'], ['warning', 'Warning'],
];
const reportValue = (r, k) => (k === 'groups' ? (r.groups ?? []).join(';') : r[k] ?? '');

/** Write a results report as .xlsx or .csv (by extension). Never contains passwords. */
export async function writeReport(file, results) {
  if (/\.xlsx$/i.test(file)) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Results');
    ws.columns = REPORT_COLS.map(([key, header]) => ({ header, key, width: Math.max(10, header.length + 4) }));
    for (const r of results) ws.addRow(Object.fromEntries(REPORT_COLS.map(([k]) => [k, reportValue(r, k)])));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const fill = { CREATED: 'FFD9F2D9', DRY_RUN: 'FFE3ECFA', SKIPPED_EXISTS: 'FFFFF4CC', INVALID: 'FFF9D6D5', FAILED: 'FFF9D6D5' };
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const c = fill[row.getCell('status').value];
      if (c) row.getCell('status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c } };
    });
    ['email', 'error', 'warning', 'sub'].forEach((k) => { ws.getColumn(k).width = k === 'sub' ? 38 : 40; });
    await wb.xlsx.writeFile(file);
  } else {
    const esc = (v) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [REPORT_COLS.map(([, h]) => h).join(',')];
    for (const r of results) lines.push(REPORT_COLS.map(([k]) => esc(reportValue(r, k))).join(','));
    fs.writeFileSync(file, lines.join('\n') + '\n');
  }
  fs.chmodSync(file, 0o600);
}

const EXAMPLE_ROWS = [
  ['user1@example.com', 'user1', '+919876543210', 'TRUE', 'FALSE', 'SUPPRESS', 'SET', 'Temp@12345', 'Admin'],
  ['user2@example.com', 'user2', '', 'FALSE', 'FALSE', 'SEND', 'GENERATE', '', 'Users'],
  ['user3@example.com', '', '+919876543211', 'TRUE', 'TRUE', 'SUPPRESS', 'GENERATE', '', 'Users'],
];

/** Write a ready-to-fill template (.xlsx with dropdowns + Instructions sheet, or .csv). */
export async function writeTemplate(file, { examples = true } = {}) {
  const headers = TEMPLATE_COLUMNS.map((c) => c.header);
  if (/\.csv$/i.test(file)) {
    const lines = [headers.join(','), ...(examples ? EXAMPLE_ROWS.map((r) => r.join(',')) : [])];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return;
  }
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Users');
  ws.columns = TEMPLATE_COLUMNS.map((c) => ({ header: c.header, key: c.field, width: Math.max(14, c.header.length + 6) }));
  ws.getColumn('email').width = 28;
  ws.getColumn('temporaryPassword').width = 20;
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF232F3E' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  // Text format so Excel keeps the leading "+" on phone numbers and doesn't reformat passwords.
  ['phone_number', 'temporaryPassword', 'username'].forEach((k) => { ws.getColumn(k).numFmt = '@'; });
  if (examples) EXAMPLE_ROWS.forEach((r) => ws.addRow(r));

  TEMPLATE_COLUMNS.forEach((c, i) => {
    for (let r = 2; r <= 1000; r++) {
      const cell = ws.getCell(r, i + 1);
      if (c.values) {
        cell.dataValidation = {
          type: 'list', allowBlank: true, formulae: [`"${c.values.join(',')}"`],
          showErrorMessage: true, errorTitle: c.header, error: `Choose ${c.values.join(' or ')}`,
        };
      }
      if (['phone_number', 'temporaryPassword', 'username'].includes(c.field)) cell.numFmt = '@';
    }
    ws.getCell(1, i + 1).note = c.note;
  });

  const info = wb.addWorksheet('Instructions');
  info.columns = [{ header: 'Column', key: 'h', width: 20 }, { header: 'Rules', key: 'n', width: 110 }];
  info.getRow(1).font = { bold: true };
  TEMPLATE_COLUMNS.forEach((c) => info.addRow({ h: c.header, n: c.note }));
  info.addRow({});
  info.addRow({ h: 'Security', n: 'This sheet may contain temporary passwords. Do not email or commit it; delete it after the run.' });
  info.addRow({ h: 'Run', n: 'cognito-users bulk <this-file>.xlsx --env gm-prod --dry-run   then without --dry-run' });
  await wb.xlsx.writeFile(file);
}
