// Patches the Rowboat Spaces web app (apps/x/apps/renderer) for self-hosting.
// Upstream's web app takes its apex (Harbor's deployment address) at build time,
// registers itself with the sign-in server (DCR), and signs in through Rowboat's
// own account app (Google/Microsoft/Apple). Pocket ID has no DCR, there is no
// Rowboat account app here, and the domain must not be baked into a public
// workflow or image. So the apex and a fixed OIDC client ID come from
// /config.js at runtime, and sign-in goes straight to the issuer.
// Every anchor is asserted: an upstream change that moves one fails the build.
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = process.argv[2]

function rewrite(file, change) {
  const path = join(root, file)
  writeFileSync(path, change(readFileSync(path, "utf8"), file))
}

function replaceOnce(src, file, from, to) {
  const at = src.indexOf(from)
  if (at === -1) throw new Error(`patch anchor not found in ${file}: ${from}`)
  if (src.indexOf(from, at + 1) !== -1)
    throw new Error(`patch anchor is not unique in ${file}: ${from}`)
  return src.slice(0, at) + to + src.slice(at + from.length)
}

function replaceFrom(src, file, start, to) {
  const at = src.indexOf(start)
  if (at === -1) throw new Error(`patch anchor not found in ${file}: ${start}`)
  return src.slice(0, at) + to
}

function replaceBetween(src, file, start, end, to) {
  const from = src.indexOf(start)
  const until = src.indexOf(end, from + start.length)
  if (from === -1 || until === -1)
    throw new Error(`patch anchors not found in ${file}: ${start} … ${end}`)
  return src.slice(0, from) + to + src.slice(until)
}

rewrite("src/web/config.ts", (src, file) =>
  replaceOnce(
    src,
    file,
    "export const APEX_URL = (env.VITE_SPACES_APEX_URL ?? 'https://spaces.x.rowboatlabs.com')",
    "const runtime = (window as unknown as { __ROWBOAT__?: { apexUrl?: string; clientId?: string } }).__ROWBOAT__\n" +
      "export const CLIENT_ID = runtime?.clientId\n" +
      "export const APEX_URL = (runtime?.apexUrl ?? env.VITE_SPACES_APEX_URL ?? 'https://spaces.x.rowboatlabs.com')"
  )
)

rewrite("src/web/account.ts", (src, file) => {
  let out = replaceOnce(
    src,
    file,
    "import { ACCOUNT_URL, APEX_URL, DEV_HARBOR } from './config'",
    "import { ACCOUNT_URL, APEX_URL, CLIENT_ID, DEV_HARBOR } from './config'"
  )
  out = replaceOnce(
    out,
    file,
    "async function clientIdFor(issuer: string): Promise<string> {\n",
    "async function clientIdFor(issuer: string): Promise<string> {\n    if (CLIENT_ID) return CLIENT_ID\n"
  )
  // No Rowboat account app to route a provider choice through.
  return replaceOnce(
    out,
    file,
    "window.location.assign(provider ? providerStartUrl(provider, authorize) : authorize)",
    "window.location.assign(authorize)"
  )
})

// Rowboat's one-step login goes through its own account app, which this
// deployment doesn't have: one button to the issuer replaces the provider list.
rewrite("src/web/signed-out.tsx", (src, file) =>
  replaceFrom(
    replaceOnce(
      src,
      file,
      'import { GoogleIcon, MicrosoftIcon } from "@/components/onboarding/provider-icons"\n',
      ""
    ),
    file,
    "const PROVIDERS:",
    `export function SignedOut() {
    const [busy, setBusy] = useState(false)
    const signIn = () => {
        setBusy(true)
        beginSignIn(\`\${window.location.pathname}\${window.location.search}\`).catch((err: unknown) => {
            setBusy(false)
            toast.error(err instanceof Error ? err.message : 'Sign-in failed.')
        })
    }
    return (
        <main className="flex h-svh flex-1 items-center justify-center p-8">
            <div className="w-full max-w-xs text-center">
                <img src="/logo-only.png" alt="" className="mx-auto size-10 rounded-lg" />
                <h1 className="mt-5 text-2xl font-semibold tracking-tight">Sign in to Spaces</h1>
                <Button variant="outline" className="mt-6 w-full" onClick={signIn} disabled={busy}>
                    {busy ? 'Redirecting…' : 'Continue'}
                </Button>
            </div>
        </main>
    )
}
`
  )
)

// "Plan & usage" opens Rowboat's cloud account app, which has no plan for this deployment.
rewrite("src/web/account-menu.tsx", (src, file) =>
  replaceBetween(
    src,
    file,
    "{/* Plan and credits",
    "<a href={DOWNLOAD_URL}",
    ""
  )
)

rewrite("web.html", (src, file) =>
  replaceOnce(
    src,
    file,
    '<script src="/theme.js"></script>',
    '<script src="/theme.js"></script>\n    <script src="/config.js"></script>'
  )
)
