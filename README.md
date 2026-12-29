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
npm run build
```

To check the API after building, run `node --test tests/api.test.js` with fictional mailboxes. The host qualification script and one local agent client test are absent. That limits `test:local`, `check:local` and `check`. A passing build leaves host access and message recovery unverified.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

The [package metadata](package.json) lists MIT, but the [license file](LICENSE) is incomplete. Ask the maintainer for the full notice and copyright attribution before reusing the code. Third-party components retain their own terms.
