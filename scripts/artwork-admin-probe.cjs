// Verify the running Admin UI in a separate headless Chrome profile.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const [directory, account = 'admin', slot = 'scene'] = process.argv.slice(2);
if (
  !directory ||
  !['owner', 'admin'].includes(account) ||
  !['hero', 'scene'].includes(slot) ||
  !process.env.BP_ARTWORK_TEST_PASSWORD
)
  throw new Error(
    'Usage: node scripts/artwork-admin-probe.cjs <P1-state-directory> [owner|admin] [hero|scene]',
  );
const dir = fs.realpathSync(directory);
const directoryInfo = fs.lstatSync(directory);
const stateFile = path.join(dir, 'state.json');
const stateInfo = fs.lstatSync(stateFile);
if (
  !directoryInfo.isDirectory() ||
  !stateInfo.isFile() ||
  directoryInfo.uid !== process.getuid() ||
  stateInfo.uid !== process.getuid() ||
  directoryInfo.mode & 0o077 ||
  stateInfo.mode & 0o077
)
  throw new Error('Private, owned P1 state required');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const origin = new URL(state.adminOrigin);
if (
  origin.protocol !== 'http:' ||
  origin.hostname !== '127.0.0.1' ||
  !origin.port ||
  origin.origin !== state.adminOrigin
)
  throw new Error('Loopback Admin origin required');
if (!state.verified || !/^bp-artwork-p1-[a-f0-9]{16}$/.test(state.project))
  throw new Error('Verified P1 state required');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  const version = slot === 'hero' ? state.heroVersionId : state.sceneVersionId;
  if (!Number.isSafeInteger(version) || version < 1)
    throw new Error('Synthetic hero version missing');
  const profile = fs.mkdtempSync('/private/tmp/bp-admin-chrome-');
  const chrome = spawn(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-extensions',
      '--use-mock-keychain',
      '--password-store=basic',
      '--user-data-dir=' + profile,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    {
      stdio: 'ignore',
      // Chrome must never inherit the test password or other runner credentials.
      env: { PATH: process.env.PATH, HOME: profile, TMPDIR: os.tmpdir() },
    },
  );
  let socket;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await delay(200);
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    let seq = 0;
    const pending = new Map();
    socket.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    };
    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async expression => {
      const result = await cdp('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      return result.result.value;
    };
    const wait = async (expression, stage) => {
      for (let i = 0; i < 150; i++) {
        const value = await evaluate(expression);
        if (value) return value;
        await delay(200);
      }
      throw new Error(
        'UI timed out at ' +
          stage +
          ': ' +
          JSON.stringify(
            await evaluate(
              "({path:location.pathname, alerts:Array.from(document.querySelectorAll('[role=alert]')).map(e=>e.textContent)})",
            ),
          ),
      );
    };
    await cdp('Page.navigate', { url: state.adminOrigin + '/' });
    await wait("!!document.querySelector('#signin-email')", 'sign-in form');
    // Enter the local test credential directly through the browser input channel.
    await evaluate("document.querySelector('#signin-email').focus()");
    await cdp('Input.insertText', { text: account + '@artwork.test' });
    await evaluate("document.querySelector('#signin-password').focus()");
    await cdp('Input.insertText', { text: process.env.BP_ARTWORK_TEST_PASSWORD });
    await evaluate("document.querySelector('form').requestSubmit()");
    await wait("location.pathname.startsWith('/admin')", 'sign-in');
    await cdp('Page.navigate', { url: state.adminOrigin + '/admin/artwork/versions/' + version });
    await wait(
      "Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Compare Day/Night')",
      'preview controls',
    );
    await evaluate(
      "Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Compare Day/Night').click()",
    );
    await wait(
      "document.querySelectorAll('.artwork-preview-image img').length > 0 || " +
        "Array.from(document.querySelectorAll('[role=alert]')).some(e => /preview/i.test(e.textContent))",
      'preview',
    );
    const result = await evaluate(
      "({images: Array.from(document.querySelectorAll('.artwork-preview-image img')).filter(i => i.complete && i.naturalWidth > 0).length, alerts: Array.from(document.querySelectorAll('[role=alert]')).map(e => e.textContent)})",
    );
    if (!result.images) throw new Error('Admin preview failed: ' + result.alerts.join('; '));
    await evaluate(
      "document.querySelector('.artwork-preview-tiles').scrollIntoView({block:'center'})",
    );
    await delay(300);
    const shot = await cdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(
      path.join(dir, 'admin-' + account + '-' + slot + '.png'),
      Buffer.from(shot.data, 'base64'),
      { mode: 0o600 },
    );
    console.log(
      'PASS: Admin ' + account + ' ' + slot + ' rendered ' + result.images + ' preview image(s).',
    );
  } finally {
    if (socket) socket.close();
    if (chrome.exitCode === null && !chrome.signalCode && chrome.pid) {
      await new Promise(resolve => {
        chrome.once('exit', resolve);
        chrome.kill('SIGTERM');
      });
    }
    // This profile was created exclusively for this probe.
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
