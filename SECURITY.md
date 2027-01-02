# Security Policy



## Reporting a Vulnerability



Please do not report security vulnerabilities through public GitHub issues or discussions.



If you discover a security vulnerability affecting APAP, report it privately by emailing:



**security@accordproject.org**



Please include:



- The repository and affected component.

- The affected version, release tag, or commit, if known.

- A description of the vulnerability and its potential impact.

- Steps to reproduce the issue.

- Any relevant configuration or prerequisites.



Please avoid including secrets, credentials, or sensitive personal information.



The Accord Project security team will follow up to coordinate investigation and remediation. Please allow maintainers time to investigate and address the issue before making vulnerability details public.



## What isn't a vulnerability



The APAP server is a reference implementation that trusts its templates and its REST and MCP callers. Issues that need an untrusted template author or caller, or that come from exposing the server directly to the internet, are known limitations rather than vulnerabilities. See [Won't fix](server/docs/threat-model.md#wont-fix) in the threat model. If you're unsure whether a report is covered, send it anyway.



## Supported Versions



APAP currently has pre-release versions using the `1.0.0-alpha.N` format.



When reporting a vulnerability, include the exact version or commit you are using so that its impact can be assessed.

