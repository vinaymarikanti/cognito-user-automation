// Tiny in-memory Cognito emulator for local end-to-end testing of the CLI.
// Usage: node test/fake-cognito-server.js 4599
//        AWS_ENDPOINT_URL=http://localhost:4599 AWS_ACCESS_KEY_ID=x AWS_SECRET_ACCESS_KEY=x node bin/cognito-users.js ...
import http from 'node:http';
import crypto from 'node:crypto';

const port = Number(process.argv[2] ?? 4599);
const users = new Map([['existing@example.com', { Username: 'existing@example.com', UserStatus: 'CONFIRMED', Enabled: true,
  Attributes: [{ Name: 'email', Value: 'existing@example.com' }, { Name: 'sub', Value: 'sub-existing' }] }]]);
const groups = new Set(process.env.FAKE_GROUPS ? process.env.FAKE_GROUPS.split(',') : []); // no groups by default
const err = (res, name, msg) => { res.writeHead(400, { 'content-type': 'application/x-amz-json-1.1' }); res.end(JSON.stringify({ __type: name, message: msg })); };

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const op = (req.headers['x-amz-target'] ?? '').split('.').pop();
    const input = JSON.parse(body || '{}');
    const ok = (o) => { res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' }); res.end(JSON.stringify(o)); };
    switch (op) {
      case 'DescribeUserPool':
        return ok({ UserPool: { Id: input.UserPoolId, Name: 'gm-prod-users', SchemaAttributes: [{ Name: 'email', Required: true }],
          Policies: { PasswordPolicy: { MinimumLength: 8, RequireUppercase: true, RequireLowercase: true, RequireNumbers: true, RequireSymbols: true } } } });
      case 'GetGroup':
        return groups.has(input.GroupName) ? ok({ Group: { GroupName: input.GroupName } }) : err(res, 'ResourceNotFoundException', 'Group not found');
      case 'AdminGetUser': {
        const u = users.get(input.Username);
        return u ? ok({ ...u, UserAttributes: u.Attributes }) : err(res, 'UserNotFoundException', 'User does not exist.');
      }
      case 'ListUsers': {
        const email = /email = "(.*)"/.exec(input.Filter ?? '')?.[1];
        return ok({ Users: [...users.values()].filter((u) => u.Attributes.some((a) => a.Name === 'email' && a.Value === email)) });
      }
      case 'AdminCreateUser': {
        if (users.has(input.Username)) return err(res, 'UsernameExistsException', 'User account already exists');
        const u = { Username: input.Username, UserStatus: 'FORCE_CHANGE_PASSWORD', Enabled: true,
          Attributes: [...input.UserAttributes, { Name: 'sub', Value: crypto.randomUUID() }] };
        users.set(input.Username, u);
        return ok({ User: u });
      }
      case 'CreateGroup':
        groups.add(input.GroupName);
        return ok({ Group: { GroupName: input.GroupName } });
      case 'AdminAddUserToGroup':
        return ok({});
      default:
        return err(res, 'InvalidAction', op);
    }
  });
}).listen(port, () => console.error(`fake cognito on :${port}`));
