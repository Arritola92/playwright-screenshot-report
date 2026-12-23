### TL;DR

- Turn a short URL list into full-page screenshots, optional element screenshots and an HTML report with per-page outcomes.
- Wait for a specific visible element before capturing dynamic content, and keep failed pages visible in the report.
- Run the local demo against original fictional HTML pages before connecting a remote browser.
- Track browser disconnection and cloud-session shutdown separately; a disconnected client does not establish that a metered session ended.

Reviewing several documentation pages is easier when the screenshots sit beside their URLs and capture results. A folder of images alone makes a missing page difficult to distinguish from a page that never needed capturing.

This project produces a small screenshot gallery and a JSON manifest from the same run. Each target gets a status, an HTTP result and relative paths to any captured images. The report is useful for checking a documentation section or collecting a visual record of a small set of pages.

The remote path uses [Nstdata Cloud Browser with Playwright](https://docs.nstdata.io/docs/build-with-agent/browser-automation/playwright). The report builder and capture decisions are local project code. The included example images were captured by a local Chromium browser from fictional pages, so you can inspect the output before supplying a cloud credential.

## See what the report contains

The committed example includes two successful page captures and one deliberate 404 result.

![Actual local Chromium capture of a fictional documentation page](examples/demo/screenshots/01-full.png)

The page above is original sample HTML served from a local fixture server. Its banner identifies it as a fictional local demo. It is not a capture from the remote service.

Download and open [report.html](examples/demo/report.html) locally to browse the gallery. GitHub displays the HTML source rather than running this file as a website. The individual PNG files still display directly in the repository. The [JSON manifest](examples/demo/report.json) records the same page outcomes for a script to inspect.

## Install the capture dependency

Use Node.js 22.12 or later and install the dependency recorded in the lockfile.

```bash
npm ci
```

For the local demo, install the Chromium build expected by the pinned Playwright package. The published example used an existing Chromium executable through the override described below; the fresh-download command was not run during verification:

```bash
npx playwright-core install chromium
```

The package uses `playwright-core` 1.62.1. A local browser installation is needed for the demo; the remote path connects to the cloud browser instead. If you already maintain a compatible Chromium installation, the demo also accepts its executable path through `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

The local capture flow was executed with Chromium and the report reviewed. Cloud lifecycle handling was checked with simulated API responses. A capture using valid Cloud Browser credentials has not been executed for this article.

## Capture the local fixtures

Run the demo from the repository root after installing the dependency and browser.

```bash
node capture.mjs demo --out runs/demo
```

The output is:

```text
{"captured":2,"failed":1,"mode":"local-demo"}
Report: runs/demo/report.html
```

The script starts a temporary loopback server, visits two original [fixture pages](fixtures/start.html), captures each full page and a selected region, then checks a missing fixture URL. Requests from those pages are restricted to that temporary server. The browser and server are closed at the end.

Open `runs/demo/report.html` in your browser. It includes the full-page view, the selected element where one was requested and the failed page's HTTP status. The source links in the demo refer to the temporary server and stop working when the run ends; the saved PNG files remain usable.

A normal demo run exits with code `0` because the failed URL is an intentional fixture. Use a new output directory for another run. The script refuses to overwrite an existing directory.

## Describe your target pages

Edit [targets.json](targets.json) to list between one and ten public pages you are permitted to capture.

```json
[
  { "url": "https://example.com/", "selector": "h1" }
]
```

The optional `selector` identifies the element you want to wait for and capture separately. The collector waits for its first match to become visible, then requires exactly one match. An ambiguous selector produces a failed result instead of silently choosing one region.

Each page uses a 1280 by 900 viewport. The collector waits for the initial document and a visible body, followed by the configured target element. Choose a selector that represents the content you need. A visible heading is useful evidence that the page reached that state; it does not prove that every widget finished loading.

Playwright supports both [full-page and element screenshots](https://playwright.dev/docs/screenshots). This project saves both when a selector is supplied. The HTML report uses relative image paths, so keep the `screenshots` directory beside the report when sharing a run.

## Connect the remote browser

The cloud path creates a session, waits for it to become ready and requests temporary CDP connection credentials.

Copy [.env.example](.env.example) to a local `.env` file and fill in your own `NSTDATA_API_KEY`. An optional `NSTDATA_TEAM_ID` is available when your personal key can select a team you belong to. Credentials stay in the local environment; do not add the populated file to the repository.

The following command uses the live service and incurs browser and proxy usage. The authenticated cloud capture path is not yet verified end to end. Start with the single example target and inspect the result:

```bash
node --env-file=.env capture.mjs cloud --targets targets.json --out runs/cloud-001
```

The helper reads the service's current session defaults, records a request identifier and submits session creation once. It then obtains temporary credentials and connects with Playwright. Page processing uses the same capture and report code as the local demo.

The distinction between API authentication and CDP authentication follows the [Cloud Browser automation guide](https://docs.nstdata.io/docs/cloud-browser/browser-automation/overview). The script does not save either credential in the report.

## Check both the pages and the cleanup result

Read the page outcomes and the lifecycle fields before treating a cloud run as finished.

| Field | What it records |
|---|---|
| `mode` | Whether the run used the local demo or remote browser |
| `pages[].status` | `pending`, `in_progress`, `captured` or `failed` |
| `pages[].http_status` | The navigation response status, when available |
| `pages[].full_page` / `element` | Relative paths to images that were saved |
| `pages[].error_kind` | A concise reason for a failed page |
| `lifecycle.browser_disconnected` | Whether the browser connection closed successfully |
| `lifecycle.session_stop` | Whether the cloud session was confirmed ended, was unconfirmed or was not applicable |

HTTP error pages are marked failed and are not captured as successful content. A screenshot error after a full-page image was saved can leave that image available, while the page remains failed. The manifest keeps that distinction visible.

On the remote path, the helper requests session deletion and polls for `ended` after the browser work. Browser disconnection and session shutdown are separate checks. If creation returned an uncertain result or shutdown could not be confirmed, inspect the stored request or session identifier in your dashboard. A forced process exit can also prevent normal cleanup from finishing.

Cloud mode exits with `0` when all targets were captured and cleanup was confirmed, `2` for page failures with confirmed cleanup, and `1` for setup, run or cleanup problems. The manifest contains the details behind the exit status.

## Check changes to the collector

Run the tests when changing input validation, capture decisions or cleanup handling.

```bash
npm test
```

The tests use local mocks for lifecycle requests and page methods. They cover output-directory preservation, HTML escaping, URL checks, failed pages, selector ambiguity, bounded polling and cleanup after task failure. They do not contact the cloud service.

Keep a small target list and review its selectors as the source pages change. This repository produces a visual capture report; pixel comparison and approval baselines would be separate additions.

## FAQ

**Q: Can I inspect the example without installing Node.js?**

Yes. View the committed PNG files on GitHub or download the example directory and open its HTML report locally.

**Q: Does the demo use a cloud browser?**

It launches local Chromium against fictional HTML fixtures. Its manifest identifies the run as `local-demo` and records cloud shutdown as `not_applicable`.

**Q: Why did a selector fail when I can see the page?**

It may be missing, hidden or match multiple elements. Choose one stable region that represents the content you want to capture, then inspect the next run.

**Q: Does closing the Playwright connection stop cloud billing?**

The project treats session shutdown as a separate lifecycle action. Check `session_stop` and the service dashboard if shutdown was not confirmed.

**Q: Can the report tell me whether a page looks correct?**

It shows what was captured and which steps failed. Reviewing the image or adding a dedicated visual comparison process remains your decision.
