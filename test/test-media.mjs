/** Inbound image and video: CDN download -> AES decrypt -> files in the prompt. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../src/bridge.js';
import { encryptAesEcb } from '../lib/weixin/media.js';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const KEY = Buffer.from('0123456789abcdef');
const IMAGE = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.alloc(64, 0x41)]);
const VIDEO = Buffer.from('mock-video-bytes');

const events = {};
const delivered = [];
let status = 'idle';
const session = { id: 's1', header: { id: 's1' } };
const agent = {
  id: 's1', session,
  get status() { return status; },
  followup(m) { delivered.push(m); },
  cancel() {},
};
const agentsService = { get: (id) => (id === 's1' ? agent : undefined), list: () => [agent], withoutInitiator: (fn) => fn() };
const ctx = {
  agents: agentsService,
  get: (n) => (n === 'agents' ? agentsService : undefined),
  inject: (_n, cb) => cb({ get: () => undefined }),
  on: (n, fn) => { (events[n] ||= []).push(fn); },
};

let first = true;
const outbound = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b), json: async () => b });
  if (u.includes('/getupdates')) {
    await sleep(30);
    if (first) {
      first = false;
      return json({
        ret: 0, get_updates_buf: 'b',
        msgs: [{
          message_type: 1, from_user_id: 'u1',
          item_list: [
            { type: 2, image_item: { media: { encrypt_query_param: 'image', aes_key: KEY.toString('base64') } } },
            { type: 5, video_item: { media: { encrypt_query_param: 'video', aes_key: KEY.toString('base64') } } },
          ],
        }],
      });
    }
    return json({ ret: 0, msgs: [] });
  }
  if (u.includes('/download')) {
    const buf = encryptAesEcb(new URL(u).searchParams.get('encrypted_query_param') === 'video' ? VIDEO : IMAGE, KEY);
    return {
      ok: true, status: 200,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  }
  if (u.includes('/sendmessage')) {
    outbound.push(JSON.parse(init.body).msg.item_list[0].text_item.text);
    return json({ ret: 0 });
  }
  return json({ ret: 0 });
};

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-hub-media-'));
const bridge = createBridge(ctx, {
  storageDir,
  getAccounts: () => [{ accountId: 'a1', userId: 'u1', token: 't', baseUrl: 'https://ilinkai.weixin.qq.com', sessionId: 's1' }],
  getConfig: () => ({ goal_mode: false, text_merge_window_sec: 0.08, image_merge_window_sec: 0.16 }),
});
bridge.start();

const results = [];
const check = (label, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);

const main = async () => {
  await sleep(400);
  check('image message delivered to session', delivered.length === 1);
  const text = delivered[0]?.content?.[0]?.text ?? '';
  check('prompt has image mention', text.includes('[收到图片]') && text.includes('@'), text.slice(0, 80));
  const m = text.match(/@"([^"]+)"|@(\S+)/);
  const file = m ? (m[1] ?? m[2]) : '';
  check('temp file exists', file !== '' && fs.existsSync(file), file);
  if (file !== '' && fs.existsSync(file)) {
    const bytes = fs.readFileSync(file);
    check('decrypted bytes match original', Buffer.compare(bytes, IMAGE) === 0, `${bytes.length}B`);
    check('extension detected as jpg', file.endsWith('.jpg'), file.split('.').pop());
  }
  const video = text.match(/\[收到视频\] (?:@"([^"]+)"|@(\S+))/);
  const videoPath = video?.[1] ?? video?.[2];
  check('prompt has decrypted video as MP4', videoPath?.endsWith('.mp4') && fs.readFileSync(videoPath).equals(VIDEO));
  bridge.stop();
  fs.rmSync(storageDir, { recursive: true, force: true });
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
  process.exit(failed === 0 ? 0 : 1);
};
main().catch((e) => { console.error('TEST ERROR', e); process.exit(1); });
