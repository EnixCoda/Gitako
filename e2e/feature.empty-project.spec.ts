import { expect, test } from './fixtures'
import { selectors } from './selectors'
import { testURL } from './testURL'
import { getTextContent, sleep } from './utils'

/**
 * Gitako must say the project is empty instead of leaving the user with a
 * blank sidebar. GitHub's REST API answers meta/tree requests for a repo with
 * no commits with `409 { "message": "Git Repository is empty." }`; API.request
 * maps that body to errors.EMPTY_PROJECT and the UI surfaces it through
 * <ToggleShowButton>'s `#gitako-logo-mount-point .error-message`.
 *
 * The fixture repo (GitakoExtension/test-empty) is loaded as a real, public
 * page, but its API response is mocked on purpose: CI seeds the repo-scoped
 * workflow token, which cannot read another owner's repository, and a
 * long-lived PAT able to read it would leak through the trace artifacts this
 * public repo uploads. Mocking pins the product behavior without a network
 * dependency on a third-party repo or on GitHub's anonymous 60 req/hour quota
 * (same approach as error.api-rate-limit.spec.ts).
 */
test.describe('in Gitako empty project page', () => {
  test('should render error message', async ({ extensionPage, context }) => {
    await context.route('https://api.github.com/repos/**', route =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Git Repository is empty.' }),
      }),
    )

    await extensionPage.goto(testURL`https://github.com/GitakoExtension/test-empty`)

    // Poll the rendered UI — the error only appears once Gitako has fetched
    // (and mapped) the mocked response.
    let textContent: string | null | undefined
    for (let i = 0; i < 20 && !textContent; i++) {
      await sleep(500)
      textContent = await getTextContent(extensionPage, selectors.gitako.errorMessage)
    }
    expect(textContent).toBe('This project seems to be empty.')
  })
})
