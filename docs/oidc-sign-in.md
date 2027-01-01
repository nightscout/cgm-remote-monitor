# Sign-in through an identity provider (OIDC), beta

**This feature is beta in Nightscout 16.** It is included so that people can try
it and report back. Settings, pages and behaviour may change in a later release.
Try it on a test site first, and keep a working `API_SECRET` and tokens so you
can still sign in, and your uploaders and followers keep working, if it fails.

With OIDC (OpenID Connect) people sign in through a separate identity provider,
such as one your organisation already uses, instead of typing the API secret or
sharing a token. A list you write says which Nightscout roles each person gets.

It is **off unless you turn it on**. Without `oidc` in `ENABLE`, no provider is
contacted and nothing changes. With it on, the API secret and existing tokens
keep working. This page covers a single site. Multitenant settings are in the
[technical reference](../lib/human-session/README.md).

## Turn it on

1. Register Nightscout at your provider as a confidential client using
   `client_secret_post`. Its callback address is
   `https://<your site>/api/v2/oidc/callback`.
2. Create the two keys:

   ```sh
   openssl rand -base64 32                 # OIDC_COOKIE_KEY
   openssl genpkey -algorithm ed25519      # OIDC_ACCESS_SIGNING_KEY
   ```

3. Add `oidc` to `ENABLE`, set the values below and restart.

If a required value is missing or wrong, **the site does not start**. It shows
the boot error page, and the server log gives the cause. To recover, remove
`oidc` from `ENABLE` and restart.

## Settings

| Setting | Needed | Meaning |
|---|---|---|
| `OIDC_ISSUER` | yes | The provider's exact HTTPS issuer address. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | yes | The client registration from step 1. |
| `OIDC_ORIGIN` | yes | Your site's public HTTPS address, with no path and no trailing slash. |
| `OIDC_COOKIE_KEY` | yes | 32 random bytes in base64. |
| `OIDC_ACCESS_SIGNING_KEY` or `OIDC_ACCESS_SIGNING_KEY_FILE` | yes, unless you use `OIDC_ACCESS_CONFIG` | One Ed25519 private key in PEM form, inline (`\n` for line breaks is accepted) or in a file. Not both. |
| `OIDC_ACCESS_CONFIG` or `OIDC_ACCESS_CONFIG_FILE` | no | Advanced alternative to the signing key: signing through Vault. See the [technical reference](../lib/human-session/README.md). |
| `OIDC_IDENTITIES` or `OIDC_IDENTITIES_FILE` | recommended | Who may sign in and which roles they get. Not both. |
| `OIDC_FALLBACK_ROLES` | no | Roles for anyone the provider signs in who is not on your list. Only roles that read, such as `readable`. Unset, they are refused. |
| `OIDC_SIGNING_ALGORITHM` | no | The provider's token algorithm: `RS256` (default), `PS256`, `ES256` or `EdDSA`. |

Keep the secrets and keys private, as you do `API_SECRET`.

## Choose who can sign in

Name each person by the provider's subject (`sub`) or by email address, with
roles that already exist on your site joined by `+`:

```text
OIDC_IDENTITIES=sub:248289761001=careportal+readable,email:carer@example.test=readable
```

An email entry matches only when the provider says the address is verified, so
it is as trustworthy as that check. The file form is a `.csv`, `.tsv` or `.json`
file. The list is applied each time Nightscout starts: removing someone from it
and restarting removes their access, and a role changed in Admin Tools for a
listed person is put back at the next start.

**Be careful with `OIDC_FALLBACK_ROLES`.** It gives its roles to everyone the
provider signs in who is not on your list. If anyone can open an account at the
provider, that is anyone. Use `readable`, or leave it unset.

A fallback role may only read. If a role named there can do more, the site does
not start, and the server log names the role and the permission. Nightscout
looks at what the role allows, not at its name: every permission must have
`read` as its third part, as in `*:*:read` or `api:entries:read`. Adding
records, administering and acknowledging alarms (`notifications:*:ack`) are all
more than reading. To give someone more, put them on your list.

This is checked when Nightscout starts. If you later give that role more
permissions in Admin Tools, everyone who has the fallback gets them at once, and
the next start is refused. To recover, remove the role from
`OIDC_FALLBACK_ROLES` and restart.

## Before you rely on it

- Sign in and out in each browser you use, and check that someone who is not on
  the list is refused.
- Confirm uploaders, followers and alarms still work with their own tokens.
- Check that you can still sign in with the API secret.

Report problems in the [issue tracker](https://github.com/nightscout/cgm-remote-monitor/issues).
Do not include keys, tokens, client secrets or health data.
