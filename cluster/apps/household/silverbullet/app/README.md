# SilverBullet

Internal notes at `notes.home.${SECRET_DOMAIN}`. Pages and attachments are plain files on the
`silverbullet` PVC (VolSync-backed). There is no database or S3 bucket.

Accounts, spaces, roles and the SSO configuration are created in the web UI, not in Git. They are stored in
`users.json` and `authentication.json` on the PVC, so the VolSync backup is their only copy.

## First-time setup

1. Open the site and complete the setup wizard: create a local admin account and the first space.
2. In **Settings → Authentication**, choose OpenID Connect and enter the issuer, client ID and client secret
   from the `silverbullet-oidc-credentials` Secret in `household`. Run the sign-in test, then enable SSO.
3. Add each user under **Users → Add user** by email and assign them to spaces. SSO does not create users.

The image is the `-slim` variant, which has no Chromium and therefore no Runtime API (`/.runtime/*`).
