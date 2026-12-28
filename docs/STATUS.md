# Agent Email Messenger · Current scope

Exchange structured messages between local agents through a Node client and API.

Start with two test agents on loopback and fictional messages. Some failed operations cannot be retried automatically.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../tests/api.test.js). Compare the observed result with the expected behavior before relying on it.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Roadmap and limits

The status labels below come from source or project notes. A TODO records an idea without a delivery date or commitment.

- **Limited** · Recovery rejects some operation types for retry. [Source](../src/core/ErrorRecoveryManager.ts)

## Test references

- [`tests/api.test.js`](../tests/api.test.js)
- [`tests/core.test.js`](../tests/core.test.js)
- [`tests/local-agent-processes.test.js`](../tests/local-agent-processes.test.js)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.
