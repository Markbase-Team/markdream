# Hosting
Written 1 October 2026 by Sam. Replaces the hosting plan of 2025: we left our own servers on 20 September.
- Everything runs at a cloud host in Amsterdam, two regions of machines, managed Postgres 16.
- Deploys happen on merge to main. Nobody logs in to a machine.
- Backups: the managed database keeps 14 days.
- On call rotates weekly between Lee, Sam and Ana.
Why we moved: a disk failed in August and we lost four hours of orders.
