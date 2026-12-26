# Security Policy

## Supported versions

Only the latest commit on the default branch is supported.

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability, credential leak, or privacy problem. Use GitHub's private vulnerability reporting for this repository when available; otherwise contact the repository owner privately with:

- the affected file or endpoint;
- reproduction steps using placeholder data only;
- the expected and actual behavior;
- whether any real credential or personal data may have been exposed.

Never include a real API key, LMS password, student ID, timetable, notebook, or other personal data in a report.

## Local-service assumptions

The workbench is designed for a trusted local machine. Keep it bound to loopback, do not expose it directly to the public internet, and do not enable `MOYU_ALLOW_INSECURE=1` outside isolated local debugging.
