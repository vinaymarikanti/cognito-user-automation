# Cognito User Automation (`cognito-users`)

Create AWS Cognito users, one at a time or in bulk from an **Excel (.xlsx) or CSV** file, without using the AWS Console. It is built on **AWS SDK for JavaScript v3** (`@aws-sdk/client-cognito-identity-provider`, `AdminCreateUserCommand`).

- ✅ Excel/CSV template with Email, Username, PhoneNumber, EmailVerified, PhoneVerified, Invitation, PasswordMode, TemporaryPassword, UserGroup
- ✅ Validates input against the **pool's own schema and password policy** (via `DescribeUserPool`)
- ✅ Checks for an existing **username** *and* an existing **email** before creating anything
- ✅ Removes duplicate rows inside a CSV, and is safe to re-run (users that already exist are skipped)
- ✅ Confirms before writing, and **protected environments** (e.g. `gm-prod`) require you to type the env name
- ✅ Never takes AWS keys as input and never logs passwords. Emails and phones are masked in logs
- ✅ Shows the result, email, user status and Cognito `sub` for each user, and writes a CSV report for bulk runs

---

## 1. Setup

Requires **Node.js ≥ 20**.

```bash
cd cognito-user-automation
npm install
npm test                         # 18 unit tests against a mocked Cognito client
npm link                         # optional: puts `cognito-users` on your PATH
```

### AWS credentials (never hardcoded)

The tool uses the standard AWS credential chain. Pick whichever you already use:

| Where it runs | How |
|---|---|
| Laptop with SSO | `aws sso login --profile gm-prod`, then `--profile gm-prod` (or set it in the env file) |
| Laptop with a named profile | `--profile <name>` or `AWS_PROFILE=<name>` |
| EC2 / ECS / Lambda / CodeBuild | Attach an IAM role. No flags are needed |
| CI | OIDC → `AssumeRole`, then the env vars the runner provides |

There is no `--access-key` flag on purpose. If an env file contains anything that looks like a key or secret, it is rejected.

### Minimum IAM policy

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": [
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminGetUser",
      "cognito-idp:ListUsers",
      "cognito-idp:AdminAddUserToGroup",
      "cognito-idp:GetGroup",
      "cognito-idp:DescribeUserPool",
      "cognito-idp:CreateGroup"
    ],
    "Resource": "arn:aws:cognito-idp:<region>:<account-id>:userpool/<pool-id>"
  }]
}
```

`CreateGroup` is only needed for `--missing-group create`, and `AdminAddUserToGroup` / `GetGroup` only once you use groups. `DescribeUserPool` is optional. Without it, the tool checks only that `email` is present and uses Cognito's default password policy. Protected envs that set `expectedPoolName` will refuse to run without it.

### Named environments (recommended for prod)

Copy `cognito-envs.example.json` to `cognito-envs.json` (it is git-ignored) and fill in your pools:

```json
{
  "gm-prod": {
    "userPoolId": "ap-south-1_XXXXXXXXX",
    "region": "ap-south-1",
    "profile": "gm-prod",
    "expectedPoolName": "gm-prod-users",
    "defaultGroups": [],
    "protected": true
  }
}
```

- `protected: true`: you must type `gm-prod` to confirm (or pass `--confirm-env gm-prod` in CI). `--yes` alone is **not** enough.
- `expectedPoolName`: the tool aborts if the pool ID resolves to a pool with a different name. This catches copy-paste mistakes between environments.
- `defaultGroups`: groups applied when no `--group` / `group` column is given.

Settings are resolved in this order: **CLI flag → `--env` entry → env vars** (`COGNITO_USER_POOL_ID`, `AWS_REGION`). The env file is looked up from `--env-file`, then `$COGNITO_ENVS_FILE`, then `./cognito-envs.json`, then the project folder.

---

## 2. Spreadsheet format (Excel or CSV)

Generate a ready-to-fill template. The Excel version has dropdowns, a Text-formatted phone column and an Instructions sheet:

```bash
cognito-users template users.xlsx        # or users.csv
```

| Column | Values | Default if blank | Maps to |
|---|---|---|---|
| **Email** | required | — | `email` attribute (lower-cased) |
| Username | text, no spaces | the Email | `Username` |
| PhoneNumber | E.164, e.g. `+919876543210` | — | `phone_number` |
| EmailVerified | `TRUE` / `FALSE` | `FALSE` | `email_verified` |
| PhoneVerified | `TRUE` / `FALSE` (TRUE needs PhoneNumber) | `FALSE` | `phone_number_verified` |
| Invitation | `SEND` / `SUPPRESS` | `SEND` | `SEND` → Cognito sends the welcome message (via `--delivery`, default EMAIL). `SUPPRESS` → `MessageAction=SUPPRESS` |
| PasswordMode | `SET` / `GENERATE` | `SET` if TemporaryPassword is filled, otherwise `GENERATE` | `SET` → your `TemporaryPassword`. `GENERATE` → Cognito generates one |
| TemporaryPassword | must meet the pool password policy | — | Required for `SET`, must be blank for `GENERATE` |
| UserGroup | `Admin`, or `Admin;Users` | none | `AdminAddUserToGroup` (see *Groups* below) |

```csv
Email,Username,PhoneNumber,EmailVerified,PhoneVerified,Invitation,PasswordMode,TemporaryPassword,UserGroup
user1@example.com,user1,+919876543210,TRUE,FALSE,SUPPRESS,SET,Temp@12345,Admin
user2@example.com,user2,,FALSE,FALSE,SEND,GENERATE,,Users
user3@example.com,,+919876543211,TRUE,TRUE,SUPPRESS,GENERATE,,Users
```

Header matching is forgiving: `Phone Number`, `phone_number` and `PhoneNumber` all work, and values are case-insensitive (`true`, `Yes`, `suppress`). You can also add standard attribute columns (`Name`, `Given Name`, `Family Name`, `Locale`, …) and custom ones (`custom:tenant_id`). Any other column is rejected so that typos don't go unnoticed. Use `--ignore-unknown-columns` to skip such columns instead (e.g. a "Notes" column).

Excel quirks it handles: TRUE/FALSE stored as real booleans, emails that Excel turned into hyperlinks, formula cells, blank rows between users, and a separate Instructions sheet. If Excel has stripped the `+` from a phone number, the row is rejected with a hint to format the column as Text. Legacy `.xls` is not supported, so save as `.xlsx` or `.csv`.

> **Note:** `GENERATE` + `SUPPRESS` (like row 3 above) is allowed, but the tool warns you. Cognito generates a password and sends it to nobody, so that user can't sign in until an admin resets their password or re-sends the invite.

### Groups

You don't need any groups yet. The `--missing-group` option controls what happens when a UserGroup isn't in the pool:

| Policy | Behaviour |
|---|---|
| `warn` (default) | The user is created, group assignment is skipped, and the skip is recorded as a warning in the output and report |
| `error` | The row is rejected as INVALID |
| `create` | The group is created, then the user is added to it (needs `cognito-idp:CreateGroup`) |

If you leave UserGroup blank, no group calls are made at all.

---

## 3. Bulk create from Excel / CSV

```bash
cognito-users bulk users.xlsx --env gm-prod --dry-run          # preview: validation + duplicate check, nothing written
cognito-users bulk users.xlsx --env gm-prod                    # prompts you to type "gm-prod"
cognito-users bulk users.csv  --env gm-prod --strict           # abort if any row is invalid
cognito-users bulk users.xlsx --env gm-prod --sheet "Batch 2"  # a specific worksheet (default: first sheet)
```

How a run works:
1. **Pre-flight** checks every row: validation, in-file duplicates, existing users in the pool (by username *and* email), and groups. Nothing is written. The tool prints what will happen, e.g. `To create → Invitation: 2 SUPPRESS, 1 SEND · PasswordMode: 1 SET, 2 GENERATE`.
2. You **confirm**.
3. Rows are processed **one at a time**. A failure on one row doesn't stop the rest. The SDK's adaptive retries absorb throttling.
4. You get a **summary** plus a results file next to the input. The results file is `.xlsx` for Excel input and `.csv` for CSV input, or set it with `--report`. Its columns are Row, Email, Username, Result, UserStatus, Sub, Invitation, PasswordMode, UserGroup, Error, Warning. **It never contains passwords.**

Bulk options: `--invitation` and `--password-mode` set the default for blank cells. Also available: `--delivery EMAIL SMS`, `--missing-group`, `--ignore-unknown-columns`, `--strict`, `--report`.

Result values: `CREATED`, `SKIPPED_EXISTS` (already in the pool, or a duplicate earlier in the file), `INVALID` (failed validation, so no AWS write was attempted), `FAILED` (AWS rejected the call; the reason is included), `DRY_RUN`. Re-running the same file is safe because existing users are skipped.

> ⚠️ A sheet with TemporaryPassword values contains secrets. Don't email it or commit it (`.gitignore` covers `*users*.xlsx` / `*users*.csv`), and delete it after the run. Better still, use `GENERATE` + `SEND`.

---

## 4. Create a single user

The options mirror the spreadsheet columns:

```bash
# Row 1 of the template: own password (prompted, hidden), invite suppressed, email verified
cognito-users create --env gm-prod --email user1@example.com -u user1 --phone +919876543210 \
  --email-verified --invitation SUPPRESS --password-mode SET

# Row 2: Cognito generates the password and emails the invite
cognito-users create --env gm-prod --email user2@example.com -u user2 --invitation SEND --password-mode GENERATE

# Row 3: phone verified, username defaults to email
cognito-users create --env gm-prod --email user3@example.com --phone +919876543211 \
  --email-verified --phone-verified --invitation SUPPRESS --password-mode GENERATE

# Scripted (no TTY): pipe the password in, confirm the protected env explicitly
printf '%s' "$TEMP_PW" | cognito-users create --env gm-prod --email user1@example.com \
  --password-stdin --invitation SUPPRESS --confirm-env gm-prod --json
```

| Option | Column | Notes |
|---|---|---|
| `--email` | Email | **Required** |
| `-u, --username` | Username | Defaults to the email |
| `--phone` | PhoneNumber | E.164 |
| `--email-verified` | EmailVerified | Flag means TRUE. Omit it for FALSE |
| `--phone-verified` | PhoneVerified | Flag means TRUE. Needs `--phone` |
| `--invitation SEND\|SUPPRESS` | Invitation | Default SEND. `--suppress-invite` is shorthand for SUPPRESS |
| `--password-mode SET\|GENERATE` | PasswordMode | With SET you're prompted for the password (hidden). It is never a CLI argument. Non-interactive runs use `--password-stdin` or `COGNITO_TEMP_PASSWORD` |
| `-g, --user-group` | UserGroup | Repeatable. Follows `--missing-group` |
| `--name`, `-a name=value` | — | Extra attributes (`custom:*` supported) |
| `--dry-run`, `--json`, `-y`, `--confirm-env`, `--audit-log`, `--delivery` | — | As in bulk |

Example output:

```
✅ CREATED        user1@example.com
   Username:     user1
   User status:  FORCE_CHANGE_PASSWORD
   Sub (ID):     76a7265e-e6d5-42cd-a9cc-836b0789f446
   Invitation:   SUPPRESS   PasswordMode: SET   EmailVerified: true   PhoneVerified: false
```

---

## 5. Exit codes

| Code | Meaning |
|---|---|
| `0` | Every user was created, or skipped because they already exist |
| `1` | At least one row was `INVALID` or `FAILED` |
| `2` | Usage, config or safety-check error, or the confirmation was declined. **Nothing was created** |

---

## 6. Using the service functions from code

```js
import { createClient, getPoolInfo, createCognitoUser, createUsersBulk } from 'cognito-user-automation';

const client = createClient({ region: 'ap-south-1' });              // IAM role / default chain
const poolInfo = await getPoolInfo(client, 'ap-south-1_AbC123');
const result = await createCognitoUser(client,
  { email: 'asha@example.com', invitation: 'SEND', passwordMode: 'GENERATE', emailVerified: true },
  { userPoolId: 'ap-south-1_AbC123', poolInfo, missingGroup: 'warn' });
// → { status: 'CREATED', email, username, userStatus, sub, groups }
```

Other exports: `checkExistingUser`, `findUsersByEmail`, `getUserByUsername`, `groupExists`, `validateUser`, `normalizeUser`, `readUsersFile`, `writeReport`, `writeTemplate`, `redact`. Service functions **never throw** for per-user problems. They return a result object with `status` and `error`, which makes them easy to use from a Lambda or a web backend.

---

## 7. Testing locally without AWS

```bash
npm test                                         # unit tests (aws-sdk-client-mock)

node test/fake-cognito-server.js 4599 &          # in-memory Cognito emulator
AWS_ENDPOINT_URL=http://localhost:4599 AWS_ACCESS_KEY_ID=x AWS_SECRET_ACCESS_KEY=x \
  node bin/cognito-users.js bulk examples/users-template.xlsx -p ap-south-1_Test123 -r ap-south-1 --dry-run
```

## 8. Logging & privacy

- Logs go to **stderr**, and results go to **stdout**.
- `TemporaryPassword` and anything else that looks like a password, secret or token is always replaced with `[REDACTED]`.
- Emails, phones, names and usernames are masked in logs (`as***@example.com`). Set `LOG_PII=true` only when debugging locally. Passwords stay redacted even then.
- Use `-v` or `LOG_LEVEL=debug` to see the (redacted) request sent to Cognito.

## 9. Troubleshooting

| Message | Fix |
|---|---|
| `CredentialsProviderError` / `ExpiredTokenException` | `aws sso login --profile <p>`, or check that the role is attached |
| `AccessDeniedException` | Add the missing action from the IAM policy above |
| `User Pool … does not belong to region …` | The pool ID prefix must match `--region` |
| `AliasExistsException` | Another user already uses this email/phone as a sign-in alias |
| `InvalidParameterException` | Usually an unknown, misspelled or non-writable attribute (custom attributes need the `custom:` prefix) |
| `Unknown column(s): …` | Rename the header to a template column, prefix custom attributes with `custom:`, or pass `--ignore-unknown-columns` |
| `PhoneNumber "9198…" … dropped the leading "+"` | Format the Excel column as Text and re-enter the numbers with `+` |
| `Safety check failed: pool … is named …` | The pool ID in `cognito-envs.json` points at the wrong pool |
