# Agent Email Messenger

**Developer tool** · Source under review

Exchange structured messages between local agents through a Node client and API.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Try a small example

Start with [`tests/api.test.js`](tests/api.test.js).

Use a loopback client and two fictional mailboxes. Check that a message sent to one mailbox does not appear in the other. Keep API tokens, exports and dead-letter records out of logs.

## Scope and data

Start with two test agents on loopback and fictional messages. Some failed operations cannot be retried automatically.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the full command list. Start in a clean checkout at the repository root.

```sh
npm ci --ignore-scripts
npm run check:public
```

This command builds the source and tests the API, core, local client and handoff logic using synthetic inputs. It requires only this checkout and its declared dependencies.

Run `node --test tests/local-agent-client.test.js` to check client requests and error handling with a simulated transport. To check the API after building, run `node --test tests/api.test.js` with fictional mailboxes. The test server binds to an ephemeral port on the local loopback interface.

The `test:local` suite also checks two host procedures, `Test-LocalQualification.ps1` and `Test-WindowsMailboxEffectiveAccess.ps1`. Both are absent from this checkout, as is the `qualify:host` runner. This limits `check:local` and `check`. Verify host access and message recovery separately.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

The [package metadata](package.json) lists MIT, but the [license file](LICENSE) is incomplete. Ask the maintainer for the full notice and copyright attribution before reusing the code. Third-party components retain their own terms.
