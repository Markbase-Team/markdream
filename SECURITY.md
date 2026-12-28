# Security

Found a security problem? Email [hello@markbase.so](mailto:hello@markbase.so) with "Security" in the subject. Please don't open a public issue for it, and don't send us private documents: describe the problem with made-up ones.

Good to know when you look for one:

- **Documents are data.** The agent is told to ignore instructions in them, and has no tool that changes a document, runs a command or opens an address. A document that gets it to do any of those is a security problem. (In a Markbase vault, a correction it reports is saved as a change you can reject.)
- **Keys stay where they are.** The key of your model is read from the environment. The key of a Markbase account is kept in `~/.markdream/keys.json`, which only you can read.
- **Memory holds text of your documents.** The memory folder quotes them, and keeps a copy of what it read in `.dream/read/`.

Only the newest version gets fixes.
