@echo off
rem Copy this file to dev-settings.cmd (next to it); start-server-dev.cmd reads it. dev-settings.cmd is not kept in git.
rem GitHub sign-in on the test server: the Client ID of your GitHub OAuth App (Device Flow enabled). It is not a secret.
rem set CT_GITHUB_CLIENT_ID=your-client-id
rem Only these GitHub accounts may sign in (comma separated); without it anybody with a GitHub account can.
rem set CT_ALLOWED_LOGINS=your-login