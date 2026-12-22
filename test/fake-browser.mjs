// A stand-in for headless Chromium in the app preview tests: speaks the DevTools Protocol over fds 3 and 4 as
// src/preview-browser.ts uses it. It writes every command it gets, one JSON a line, to the file in argv[2].
import { appendFileSync, createReadStream, createWriteStream } from 'node:fs';

const [log] = process.argv.slice(2);
if (process.env.FAKE_BROWSER === 'broken') { console.error('no display'); process.exit(3); }
const out = createWriteStream('', { fd: 4 });
const tell = (m) => out.write(`${JSON.stringify(m)}\0`);
const url = 'about:blank';
const history = [url];
let tabs = 0, frame = 0;
const session = () => `s${tabs}`;
const newTab = (at) => { tabs++; tell({ method: 'Target.attachedToTarget', params: { sessionId: session(), targetInfo: { targetId: `t${tabs}`, url: at, title: '' } } }); };

function handle({ id, method, params, sessionId }) {
  appendFileSync(log, `${JSON.stringify({ method, params, sessionId })}\n`);
  const event = (name, p) => tell({ method: name, params: p, sessionId });
  // The page closes itself while the mouse moves over it: such a command gets no answer.
  if (params?.type === 'mouseMoved' && params.x === 666) { tell({ method: 'Target.detachedFromTarget', params: { sessionId } }); return; }
  let result = {};
  if (method === 'Page.getNavigationHistory') result = { currentIndex: history.length - 1, entries: history.map((u, i) => ({ id: i, url: u })) };
  if (method === 'Runtime.evaluate') result = { result: { value: 'selected text' } };
  tell({ id, result });
  if (method === 'Target.setAutoAttach') newTab(url);
  if (method === 'Page.startScreencast') event('Page.screencastFrame', { data: Buffer.from(`picture ${++frame}`).toString('base64'), sessionId: frame });
  if (method === 'Page.navigate') {
    history.push(params.url);
    tell({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: `t${tabs}`, url: params.url, title: 'Page' } } });
  }
  if (method === 'Target.closeTarget') tell({ method: 'Target.detachedFromTarget', params: { sessionId: session() } });
  // Keys make things happen on the "page".
  if (method === 'Input.insertText') {
    if (params.text === 'popup') newTab('http://localhost/popup');
    if (params.text === 'confirm') event('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?', defaultPrompt: '' });
    if (params.text === 'pick') event('Runtime.bindingCalled', { executionContextId: 7, payload: JSON.stringify({ t: 'pick', kind: 'select', near: true, x: -5, y: -6, w: 9, h: 9, options: [], value: 0 }) });
    if (params.text === 'junk') event('Runtime.bindingCalled', { executionContextId: 7, payload: 'not json' });
    if (params.text === 'die') process.exit(1);
  }
}

let text = '';
createReadStream('', { fd: 3 }).on('data', (d) => {
  text += d;
  const messages = text.split('\0');
  text = messages.pop();
  for (const m of messages) handle(JSON.parse(m));
});
