# Security Policy

PocketAgents holds provider keys and can act in your browser, files, and connected apps. Security reports matter here.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub private vulnerability reporting on this repository, or contact the maintainer through the profile on GitHub.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get an acknowledgement as soon as the maintainer sees it. Fixes for confirmed issues ship in a release with a changelog note.

## Supported versions

Only the latest release gets security fixes while PocketAgents is in alpha.

## Test fixtures

A few test files contain throwaway certificate and key fixtures used only by local tests. They protect nothing, sign nothing, and must never be used outside tests.
