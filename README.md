# run-page

Run a web page in headless Chrome or Firefox and capture console output.

A minimal CLI tool for running web-based tests without a testing framework. Your tests live in the page itself - just use `console.log()` to report results.

## What is this?

This is a simple command-line utility that opens a URL in a headless browser and captures the console output. It's designed for automated testing with a specific philosophy: the test infrastructure shouldn't provide anything you can't get by manually opening the page in a browser.

Your tests are built directly into your HTML pages using standard `console.log()` for output. The results can be visible both on the page itself and in the console. This means you can run your tests from the command line for automation, or simply open the HTML file in a browser to see the same results.

Made by Claude, but I personally use it frequently.


## How It Works

1. **Opens the URL** in a headless Chrome (or Firefox) browser
2. **Captures `console.log()` output** and prints it to your terminal
3. **Waits for completion signal** - a console message matching the done pattern
4. **Exits with the code** from the completion message

## Installation

```bash
npm install run-page
# or
npx run-page <url>
```

## Usage

```bash
run-page <url> [options]
```

### Arguments

- `<url>` - The URL to load (local file, localhost, or remote URL)

### Options

- `-t, --timeout <ms>` - Timeout in milliseconds (default: 30000)
- `-p, --done-pattern <regex>` - Regex pattern to detect completion (default: `^DONE:(\d+)$`)
- `-s, --serve <dir>` - Serve `<dir>` on a free local port for the run, and load `<url>` as a path in it (see [Serving a directory](#serving-a-directory))
- `-b, --browser <name>` - `chrome` (default) or `firefox`
- `--headed` - Show the browser window instead of running headless
- `--no-webgpu` - Don't turn WebGPU on (see [WebGPU](#webgpu))
- `--browser-arg <arg>` - Extra browser command-line argument (repeatable)
- `--pref <name=value>` - Firefox preference (repeatable)
- `--executable-path <path>` - Browser binary to run instead of the default
- `--no-color` - Disable colored output
- `-h, --help` - Show help message
- `-v, --version` - Show version number

### Examples

```bash
# Basic usage
run-page http://localhost:8080/test.html

# Local file
run-page test.html

# Custom timeout (60 seconds)
run-page test.html --timeout 60000

# Custom completion pattern
run-page test.html --done-pattern "^TEST_COMPLETE:(\d+)$"

# Disable colors
run-page test.html --no-color

# Serve the current directory for the run, and load tests/index.html from it
run-page tests/index.html --serve .

# In Firefox, with the window showing
run-page test.html --browser firefox --headed

# Extra browser flags or Firefox prefs
run-page test.html --browser-arg --lang=fr
run-page test.html --browser firefox --pref layout.css.devPixelsPerPx=2
```

### Serving a directory

Pages that use ES modules, `fetch()` or WebGPU need to be loaded over HTTP, not
from a `file://` URL. With `--serve <dir>`, `run-page` serves that directory
itself for the length of the run, on a free port of `127.0.0.1`, and the URL
argument is a path in it (a query string is fine: `tests/index.html?only=math`).

Every run gets its own server and port, so runs from different checkouts or
worktrees at once each see their own files. The server sends files with their
usual content types and `Cache-Control: no-store`, returns 404 for anything
outside the directory or hidden (a path part starting with `.`, like `.git`),
and serves a directory's `index.html`.

### Browsers

Chrome is the one puppeteer downloads when `run-page` is installed. Firefox is
the one installed on your system (found on the `PATH`, or in the usual place on
macOS and Windows); if there isn't one, `run-page` falls back to a Firefox
installed with `npx puppeteer browsers install firefox`. `--executable-path`
picks a binary for either.

### WebGPU

WebGPU is turned on where the browser leaves it off, so a page sees the same
GPU it would in a desktop browser:

- **Firefox**: the `dom.webgpu.enabled` pref, and `gfx.webgpu.ignore-blocklist`,
  since headless Firefox blocklists WebGPU.
- **Chrome on Linux**: `--enable-unsafe-webgpu`, with Chrome and WebGL on the
  GPU through Vulkan (`--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan
  --use-angle=vulkan`). Headless, it runs in Chrome's headless shell, since
  Chrome's new headless mode gets no GPU adapter on Linux.
- **Chrome elsewhere**: unchanged; WebGPU is already on.

`--no-webgpu` launches the browser without any of this.

### Completion Pattern

By default, `run-page` waits for a console message matching:

```
DONE:<exit-code>
```

Where `<exit-code>` is a number (0 = success, non-zero = failure).

Examples:
- `console.log('DONE:0')` - Exit with code 0 (success)
- `console.log('DONE:1')` - Exit with code 1 (failure)
- `console.log('DONE:5')` - Exit with code 5

You can customize this pattern with `--done-pattern`.

### Exit Codes

- **0** - Tests passed (from `DONE:0`)
- **Non-zero** - Tests failed (from `DONE:<n>` where n > 0)
- **1** - Timeout, page error, the page failing to load (an HTTP error), or invalid arguments


## Console Message Types

Different console methods are handled differently:

- `console.log()` → stdout (with color formatting)
- `console.error()` → stderr
- `console.warn()` → stderr
- Uncaught errors → stderr with "Uncaught error:" prefix

## Example Test Patterns

### Simple Pass/Fail

```javascript
let failures = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✔ ${name}`);
  } catch (err) {
    console.log(`✘ ${name}: ${err.message}`);
    failures++;
  }
}

test('addition works', () => {
  if (1 + 1 !== 2) throw new Error('Math is broken');
});

test('arrays work', () => {
  if ([1, 2, 3].length !== 3) throw new Error('Arrays broken');
});

console.log(`DONE:${failures}`);
```
