#!/usr/bin/env node

/**
 * @typedef {Object} RunPageOptions
 * @property {string} url - The URL to load in the headless browser
 * @property {number} timeout - Timeout in milliseconds before failing
 * @property {RegExp} donePattern - Regex pattern to detect test completion
 * @property {boolean} color - Whether to enable colored output
 * @property {'chrome' | 'firefox'} browser - Which browser to run the page in
 * @property {boolean} headed - Show the browser window instead of running headless
 * @property {boolean} webgpu - Turn WebGPU on where the browser leaves it off
 * @property {string[]} browserArgs - Extra command-line arguments for the browser
 * @property {Record<string, string | number | boolean>} prefs - Extra Firefox preferences
 * @property {string | undefined} executablePath - Browser binary to run instead of the default
 * @property {string | undefined} serve - Directory to serve on a free local port; url is a path in it
 */

const puppeteer = require('puppeteer');
const pc = require('picocolors');
const { serveDirectory } = require('./serve.js');

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_DONE_PATTERN = /^DONE:(\d+)$/;

// Chrome on Linux ships with WebGPU off. These turn it on, on the GPU through
// Vulkan, and keep WebGL on the same Vulkan device.
const LINUX_CHROME_WEBGPU_ARGS = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan',
  '--use-angle=vulkan',
];

// Firefox leaves WebGPU off on some platforms (Linux, for one), and headless
// it blocklists WebGPU even where it's on.
const FIREFOX_WEBGPU_PREFS = {
  'dom.webgpu.enabled': true,
  'gfx.webgpu.ignore-blocklist': true,
};

/**
 * Parse command line arguments
 * @returns {RunPageOptions | null} Parsed options or null if help/version was shown
 */
function parseArgs() {
  const args = process.argv.slice(2);

  /** @type {Partial<RunPageOptions>} */
  const options = {
    timeout: DEFAULT_TIMEOUT,
    donePattern: DEFAULT_DONE_PATTERN,
    color: shouldUseColor(),
    browser: 'chrome',
    headed: false,
    webgpu: true,
    browserArgs: [],
    prefs: {},
    executablePath: undefined,
    serve: undefined,
  };

  let url = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '-h' || arg === '--help') {
      showHelp();
      return null;
    }

    if (arg === '-v' || arg === '--version') {
      showVersion();
      return null;
    }

    if (arg === '--no-color') {
      options.color = false;
      continue;
    }

    if (arg === '-b' || arg === '--browser') {
      const value = args[++i];
      if (value !== 'chrome' && value !== 'firefox') {
        console.error('Error: --browser must be "chrome" or "firefox"');
        process.exit(1);
      }
      options.browser = value;
      continue;
    }

    if (arg === '--headed') {
      options.headed = true;
      continue;
    }

    if (arg === '--no-webgpu') {
      options.webgpu = false;
      continue;
    }

    if (arg === '--browser-arg') {
      const value = args[++i];
      if (!value) {
        console.error('Error: --browser-arg requires an argument, e.g. --browser-arg --lang=fr');
        process.exit(1);
      }
      options.browserArgs.push(value);
      continue;
    }

    if (arg.startsWith('--browser-arg=')) {
      options.browserArgs.push(arg.slice('--browser-arg='.length));
      continue;
    }

    if (arg === '--pref') {
      const value = args[++i];
      const eq = value ? value.indexOf('=') : -1;
      if (!value || eq <= 0) {
        console.error('Error: --pref requires name=value');
        process.exit(1);
      }
      options.prefs[value.slice(0, eq)] = parsePrefValue(value.slice(eq + 1));
      continue;
    }

    if (arg === '-s' || arg === '--serve') {
      const value = args[++i];
      if (!value) {
        console.error('Error: --serve requires a directory');
        process.exit(1);
      }
      options.serve = value;
      continue;
    }

    if (arg === '--executable-path') {
      const value = args[++i];
      if (!value) {
        console.error('Error: --executable-path requires a path');
        process.exit(1);
      }
      options.executablePath = value;
      continue;
    }

    if (arg === '-t' || arg === '--timeout') {
      const value = args[++i];
      if (!value || isNaN(value)) {
        console.error('Error: --timeout requires a numeric value in milliseconds');
        process.exit(1);
      }
      options.timeout = parseInt(value, 10);
      continue;
    }

    if (arg === '-p' || arg === '--done-pattern') {
      const value = args[++i];
      if (!value) {
        console.error('Error: --done-pattern requires a regex pattern');
        process.exit(1);
      }
      try {
        options.donePattern = new RegExp(value);
      } catch (err) {
        console.error(`Error: Invalid regex pattern: ${err.message}`);
        process.exit(1);
      }
      continue;
    }

    if (arg.startsWith('-')) {
      console.error(`Error: Unknown option: ${arg}`);
      console.error('Run with --help for usage information');
      process.exit(1);
    }

    if (!url) {
      url = arg;
    } else {
      console.error('Error: Multiple URLs provided. Only one URL is allowed.');
      process.exit(1);
    }
  }

  if (!url) {
    console.error('Error: URL is required');
    console.error('Usage: run-page <url> [options]');
    console.error('Run with --help for more information');
    process.exit(1);
  }

  if (Object.keys(options.prefs).length > 0 && options.browser !== 'firefox') {
    console.error('Error: --pref only applies to Firefox (use --browser firefox)');
    process.exit(1);
  }

  if (options.serve && /^[a-z][a-z\d+.-]*:/i.test(url)) {
    console.error('Error: with --serve, give the page as a path in the served directory, e.g. tests/index.html');
    process.exit(1);
  }

  options.url = url;
  return /** @type {RunPageOptions} */ (options);
}

/**
 * A Firefox preference value from the command line: true, false and numbers
 * become themselves, anything else stays a string.
 * @param {string} text
 * @returns {string | number | boolean}
 */
function parsePrefValue(text) {
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+$/.test(text)) return parseInt(text, 10);
  return text;
}

/**
 * Find an installed Firefox: on the PATH, then where installers put it.
 * @returns {string | undefined}
 */
function findSystemFirefox() {
  const fs = require('fs');
  const path = require('path');

  const names = process.platform === 'win32' ? ['firefox.exe'] : ['firefox'];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  /** @type {string[]} */
  const candidates = dirs.flatMap(dir => names.map(name => path.join(dir, name)));

  if (process.platform === 'darwin') {
    candidates.push('/Applications/Firefox.app/Contents/MacOS/firefox');
  }
  if (process.platform === 'win32') {
    for (const dir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (dir) candidates.push(path.join(dir, 'Mozilla Firefox', 'firefox.exe'));
    }
  }

  return candidates.find(file => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * How to launch the browser the options ask for
 * @param {RunPageOptions} options
 * @returns {import('puppeteer').LaunchOptions}
 */
function launchOptions(options) {
  /** @type {import('puppeteer').LaunchOptions} */
  const launch = {
    browser: options.browser,
    headless: !options.headed,
    args: [...options.browserArgs],
  };

  if (options.browser === 'firefox') {
    // Puppeteer only looks for a Firefox it downloaded itself; prefer the
    // installed one, and fall back to puppeteer's if there isn't one.
    const executablePath = options.executablePath ?? findSystemFirefox();
    if (executablePath) launch.executablePath = executablePath;
    launch.extraPrefsFirefox = {
      ...(options.webgpu ? FIREFOX_WEBGPU_PREFS : {}),
      ...options.prefs,
    };
    return launch;
  }

  if (options.executablePath) launch.executablePath = options.executablePath;
  if (options.webgpu && process.platform === 'linux') {
    launch.args = [...LINUX_CHROME_WEBGPU_ARGS, ...options.browserArgs];
    // Chrome's new headless mode gets no GPU adapter on Linux; the headless
    // shell does.
    if (!options.headed) launch.headless = 'shell';
  }
  return launch;
}

/**
 * Determine if colored output should be used
 * @returns {boolean}
 */
function shouldUseColor() {
  // Respect NO_COLOR environment variable
  if ('NO_COLOR' in process.env) {
    return false;
  }

  // Respect FORCE_COLOR environment variable
  if ('FORCE_COLOR' in process.env) {
    return true;
  }

  // Auto-detect TTY
  return process.stdout.isTTY;
}

/**
 * Show help message
 */
function showHelp() {
  console.log(`
run-page - Run a web page in headless Chrome or Firefox and capture console output

Usage:
  run-page <url> [options]

Options:
  -t, --timeout <ms>        Timeout in milliseconds (default: 30000)
  -p, --done-pattern <regex> Regex pattern to detect completion (default: "^DONE:(\\\\d+)$")
  -s, --serve <dir>         Serve <dir> on a free local port for the run, and
                            load <url> as a path in it (e.g. tests/index.html)
  -b, --browser <name>      chrome (default) or firefox
  --headed                  Show the browser window instead of running headless
  --no-webgpu               Leave WebGPU as the browser has it (see below)
  --browser-arg <arg>       Extra browser command-line argument (repeatable)
  --pref <name=value>       Firefox preference (repeatable)
  --executable-path <path>  Browser binary to run (default: puppeteer's Chrome;
                            for Firefox, the installed one)
  --no-color                Disable colored output
  -h, --help                Show this help message
  -v, --version             Show version number

Examples:
  run-page http://localhost:8080/test.html
  run-page test.html --timeout 60000
  run-page test.html --done-pattern "^TEST_COMPLETE:(\\\\d+)$"
  run-page test.html --no-color
  run-page tests/index.html?only=math --serve .
  run-page test.html --browser firefox --headed
  run-page test.html --browser-arg --lang=fr

WebGPU:
  On by default where the browser leaves it off: Firefox gets the
  dom.webgpu.enabled and gfx.webgpu.ignore-blocklist prefs, and Chrome on
  Linux runs on Vulkan with --enable-unsafe-webgpu (headless, in Chrome's
  headless shell, which gets the GPU). --no-webgpu launches the browser
  without these.

Environment Variables:
  NO_COLOR                  Disable colored output
  FORCE_COLOR               Force colored output even if not a TTY

The page should signal completion by logging a message matching the done pattern.
The first capture group should contain the exit code (0 = success).

Example test page:
  console.log('✔ Test passed');
  console.log('✘ Test failed');
  console.log('DONE:0'); // Exit with code 0
  `.trim());
}

/**
 * Show version
 */
function showVersion() {
  const pkg = require('./package.json');
  console.log(pkg.version);
}

/**
 * Format console output with colors if enabled
 * @param {string} text - The text to format
 * @param {boolean} useColor - Whether to apply colors
 * @returns {string}
 */
function formatOutput(text, useColor) {
  if (!useColor) {
    return text;
  }

  // Green for check marks - only color the symbol
  if (/^[✔✓]/.test(text)) {
    return text.replace(/^([✔✓])/, pc.green('$1'));
  }

  // Red for X marks - only color the symbol
  if (/^[✘✗]/.test(text)) {
    return text.replace(/^([✘✗])/, pc.red('$1'));
  }

  return text;
}

/**
 * Convert URL to a valid format for Puppeteer
 * @param {string} url - The URL or file path
 * @returns {string} Valid URL for Puppeteer
 */
function normalizeUrl(url) {
  const fs = require('fs');
  const path = require('path');
  const { pathToFileURL } = require('url');

  // If it's already a valid URL (http:// or https:// or file://), return as-is
  if (/^(https?|file):\/\//i.test(url)) {
    return url;
  }

  // Otherwise, treat it as a file path
  const absolutePath = path.resolve(process.cwd(), url);

  // Check if file exists
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`File not found: ${absolutePath}`);
  }

  // Convert to file:// URL using Node's built-in function (handles cross-platform)
  return pathToFileURL(absolutePath).href;
}

/**
 * Run the page and capture console output
 * @param {RunPageOptions} options
 * @returns {Promise<number>} Exit code
 */
async function runPage(options) {
  let browser;
  try {
    browser = await puppeteer.launch(launchOptions(options));
  } catch (err) {
    process.stderr.write(`Failed to launch ${options.browser}: ${err.message}\n`);
    if (options.browser === 'firefox' && !options.executablePath) {
      process.stderr.write('Install Firefox, pass --executable-path, or run `npx puppeteer browsers install firefox`\n');
    }
    return 1;
  }
  const page = await browser.newPage();

  // Normalize the URL
  const normalizedUrl = normalizeUrl(options.url);

  let exitCode = 1;
  let done = false;
  let resolveDone;
  const donePromise = new Promise(r => { resolveDone = r; });

  page.on('console', msg => {
    const text = msg.text();
    const match = text.match(options.donePattern);

    if (match) {
      // Extract exit code from first capture group
      const capturedCode = match[1];
      if (capturedCode !== undefined) {
        exitCode = parseInt(capturedCode, 10);
        if (isNaN(exitCode) || exitCode < 0 || exitCode > 255) {
          process.stderr.write(`Warning: Invalid exit code '${capturedCode}', using 1\n`);
          exitCode = 1;
        }
      }
      done = true;
      resolveDone();
    } else {
      // Format and output the message
      const formattedText = formatOutput(text, options.color);

      // Route to appropriate stream based on message type
      const type = msg.type();
      const out = type === 'error' || type === 'warning' ? process.stderr : process.stdout;
      out.write(formattedText + '\n');
    }
  });

  page.on('pageerror', err => {
    process.stderr.write(`Uncaught error: ${err.message}\n`);
    done = true;
    resolveDone();
  });

  try {
    const response = await page.goto(normalizedUrl, { waitUntil: 'domcontentloaded' });
    // A page that isn't there would never say it's done: fail now, not at the timeout
    if (response && response.status() >= 400) {
      throw new Error(`${normalizedUrl}: HTTP ${response.status()}`);
    }
  } catch (err) {
    process.stderr.write(`Failed to load URL: ${err.message}\n`);
    await browser.close();
    return 1;
  }

  await Promise.race([
    donePromise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out after ${options.timeout}ms`)), options.timeout)
    ),
  ]).catch(err => {
    process.stderr.write(`${err.message}\n`);
  });

  await browser.close();
  return exitCode;
}

// Main execution
(async () => {
  const options = parseArgs();

  if (!options) {
    // Help or version was shown
    process.exit(0);
  }

  let server;
  if (options.serve) {
    try {
      server = await serveDirectory(options.serve);
    } catch (err) {
      console.error(`Error: Can't serve ${options.serve}: ${err.message}`);
      process.exit(1);
    }
    options.url = new URL(options.url.replace(/^\.?\//, ''), `${server.origin}/`).href;
  }

  const exitCode = await runPage(options);
  await server?.close();
  process.exit(exitCode);
})();
