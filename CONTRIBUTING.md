# Contributing to Markdream

Thanks for wanting to help. For anything bigger than a small fix, open an issue first, so that we agree on it before you write it.

## Before you open a pull request

```bash
npm ci
npm run typecheck
npm test
```

The tests call no model and need no key. A change comes with a test of it. When you change a prompt, say in the pull request which model you ran it with and what came out: the tests can't tell.

**Never put a real document in an issue, a test or a pull request.** Make one up that shows the same thing, as in `examples/billing`. The same goes for what a run wrote about your documents, because it quotes them.

## Licence

Markdream is [Apache-2.0](LICENSE), and contributions are accepted under the same licence (its section 5 says so). There is no separate agreement to sign.

Sign your commits off with `git commit -s`. That certifies you wrote the change, or may submit it under this licence: the [Developer Certificate of Origin](https://developercertificate.org/).

Say in the pull request when code comes from somewhere else, and under which licence. We can take MIT, BSD, ISC and Apache-2.0, for a new dependency too. We can't take GPL, AGPL, LGPL or SSPL.
