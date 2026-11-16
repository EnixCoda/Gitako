import { test as base, chromium, type BrowserContext, type Page } from '@playwright/test'
import * as fs from 'fs'
import * as os from 'os'
import path from 'path'

const EXTENSION_PATH = path.resolve(__dirname, '..', 'dist')
const DEFAULT_PROFILE_PATH = path.resolve(__dirname, '.profile')

export function resolveProfilePath() {
  if (process.env.PLAYWRIGHT_PROFILE) return process.env.PLAYWRIGHT_PROFILE
  if (fs.existsSync(DEFAULT_PROFILE_PATH)) return DEFAULT_PROFILE_PATH
  return ''
}

/**
 * Persistent-profile directory for this run (cookies, extension state and the
 * seeded Gitako access token).
 *
 * Deliberately separate from `resolveProfilePath()`, which doubles as the
 * suite's "this run has a signed-in GitHub web session" switch that every
 * signed-in spec skips on. CI has no web session but DOES need a real profile:
 * GitHub-hosted runners share their egress IP with other jobs, so Gitako's
 * unauthenticated API calls run into GitHub's 60 req/hour anonymous ceiling
 * mid-run (`403` + `x-ratelimit-remaining: 0`), blanking file trees and PR
 * lists for reasons unrelated to the code under test. `.github/workflows/
 * tests.yml` therefore points GITAKO_E2E_PROFILE_DIR at a scratch dir and
 * passes the repo-scoped workflow token as GITAKO_ACCESS_TOKEN; globalSetup
 * seeds it into this profile so data fetches get the 5000/hour authenticated
 * budget while the GitHub web pages stay anonymous.
 */
export function resolveContextProfilePath() {
  if (process.env.PLAYWRIGHT_PROFILE) return process.env.PLAYWRIGHT_PROFILE
  if (process.env.GITAKO_E2E_PROFILE_DIR) return process.env.GITAKO_E2E_PROFILE_DIR
  return resolveProfilePath()
}

export type PageError = { message: string; stack?: string }

// Per-page error buffer, attached to the Page instance via a symbol so
// tests can opt in to strict checking without making the fixture always
// fail (existing tests aren't audited for pre-existing console noise).
const errorBufferKey = Symbol('gitakoPageErrors')

function attachErrorBuffer(page: Page): PageError[] {
  const buf: PageError[] = []
  ;(page as unknown as Record<symbol, PageError[]>)[errorBufferKey] = buf
  page.on('pageerror', err => buf.push({ message: err.message, stack: err.stack }))
  return buf
}

export function getPageErrors(page: Page): PageError[] {
  return (page as unknown as Record<symbol, PageError[]>)[errorBufferKey] ?? []
}

/**
 * Opt-in strict check: fail the test if any uncaught exception was thrown
 * during the test that traces back to the extension (or to Gitako-named
 * code in the bundle). Uses pageerror only, not console.error — there's
 * no reliable way to filter GitHub's own console noise.
 */
export function expectNoGitakoPageErrors(page: Page) {
  const errors = getPageErrors(page).filter(
    e =>
      /chrome-extension:\/\//.test(e.stack ?? '') ||
      /gitako/i.test(e.stack ?? '') ||
      /gitako/i.test(e.message),
  )
  if (errors.length > 0) {
    const detail = errors.map(e => `- ${e.message}\n${e.stack ?? ''}`).join('\n')
    throw new Error(`Gitako page errors:\n${detail}`)
  }
}

const VIDEO_DIR = path.resolve(__dirname, '..', 'test-results', 'videos')

// When to record. Persistent contexts don't honor playwright.config's `video`
// option (we set recordVideo on the launch directly), so we reproduce the two
// useful modes here:
//   - GITAKO_VIDEO=1            → record EVERY test. The nightly runner sets
//                                 this, so every nightly test gets a video
//                                 (archived to logs/); also handy for manual
//                                 debugging / demos locally.
//   - testInfo.retry > 0        → record RETRY attempts even without the env
//                                 flag — the 'on-first-retry' equivalent for
//                                 plain `--retries` runs (e.g. CI), so a flaky
//                                 test's retry is captured.
function shouldRecordVideo(testInfo: { retry: number }): boolean {
  return process.env.GITAKO_VIDEO === '1' || testInfo.retry > 0
}

async function createContext(
  record: boolean,
  profilePath = resolveContextProfilePath(),
): Promise<BrowserContext> {
  const recordVideo = record ? { dir: VIDEO_DIR } : undefined
  return chromium.launchPersistentContext(profilePath, {
    headless: false,
    args: [
      `--no-sandbox`,
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
    ],
    recordVideo,
  })
}

function videoFilename(testTitle: string, testPath: string, retry: number, index: number): string {
  const safe = (s: string) =>
    s
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80)
  const spec = safe(path.basename(testPath, path.extname(testPath)))
  const title = safe(testTitle) || 'untitled'
  // retry suffix disambiguates a flaky test's successive attempts (and flags
  // that this video is from a retry, not a clean first run).
  return `${spec}__${title}${retry > 0 ? `__retry${retry}` : ''}${
    index > 0 ? `__page${index}` : ''
  }.webm`
}

// Capture video file paths BEFORE the context closes (saveAs/path
// need a live page). The actual file isn't flushed to disk until
// context.close() — `flushAndRenameVideos` does the rename after.
function captureVideoPaths(pages: Page[], record: boolean): Promise<string | null>[] {
  if (!record) return []
  return pages.map(p => {
    const v = p.video()
    return v ? v.path().catch(() => null) : Promise.resolve(null)
  })
}

async function flushAndRenameVideos(
  paths: Promise<string | null>[],
  testInfo: { title: string; file: string; retry: number },
) {
  if (paths.length === 0) return
  const resolved = await Promise.all(paths)
  let i = 0
  for (const src of resolved) {
    if (!src) continue
    try {
      const dest = path.join(
        VIDEO_DIR,
        videoFilename(testInfo.title, testInfo.file, testInfo.retry, i++),
      )
      await fs.promises.rename(src, dest)
    } catch (e) {
      console.warn(`[video] rename failed for "${testInfo.title}":`, (e as Error).message)
    }
  }
}

export const test = base.extend<{
  context: BrowserContext
  extensionPage: Page
  isolatedExtensionPage: Page
  freshContext: () => Promise<{ context: BrowserContext; page: Page }>
}>({
  // eslint-disable-next-line no-empty-pattern
  context: async ({}, use, testInfo) => {
    const record = shouldRecordVideo(testInfo)
    const context = await createContext(record)
    await use(context)
    const videoPaths = captureVideoPaths(context.pages(), record)
    await context.close()
    await flushAndRenameVideos(videoPaths, testInfo)
  },
  extensionPage: async ({ context }, use) => {
    // Persistent context already opens one about:blank page on launch.
    // Reuse it instead of context.newPage() — otherwise the original
    // sits unused and produces a white-frame video file alongside the
    // real one.
    const page = context.pages()[0] ?? (await context.newPage())
    attachErrorBuffer(page)
    await use(page)
  },
  // Tests that mutate extension configuration but do not need the signed-in
  // GitHub session use a disposable profile. A failed attempt therefore cannot
  // leak state into its retry, another spec, or tomorrow's nightly run.
  // eslint-disable-next-line no-empty-pattern
  isolatedExtensionPage: async ({}, use, testInfo) => {
    const profilePath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gitako-e2e-profile-'))
    const record = shouldRecordVideo(testInfo)
    let context: BrowserContext | undefined
    try {
      context = await createContext(record, profilePath)
      const page = context.pages()[0] ?? (await context.newPage())
      attachErrorBuffer(page)
      await use(page)
    } finally {
      if (context) {
        const videoPaths = captureVideoPaths(context.pages(), record)
        await context.close()
        await flushAndRenameVideos(videoPaths, testInfo)
      }
      await fs.promises.rm(profilePath, { recursive: true, force: true })
    }
  },
  // For state-persistence tests: close the shared context and open a new
  // persistent context against the same profile. Caller is responsible
  // for closing the new context.
  // eslint-disable-next-line no-empty-pattern
  freshContext: async ({}, use, testInfo) => {
    const record = shouldRecordVideo(testInfo)
    const opened: BrowserContext[] = []
    await use(async () => {
      const context = await createContext(record)
      const page = context.pages()[0] ?? (await context.newPage())
      attachErrorBuffer(page)
      opened.push(context)
      return { context, page }
    })
    for (const c of opened) {
      const videoPaths = captureVideoPaths(c.pages(), record)
      await c.close()
      await flushAndRenameVideos(videoPaths, testInfo)
    }
  },
})

export const expect = test.expect
