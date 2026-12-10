/** Outbound media: getUploadUrl -> CDN upload -> sendmessage with an image item. */
import { sendMediaMessage } from '../lib/weixin/send.js';

const posted = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const json = (b, headers = {}) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify(b),
    json: async () => b,
    arrayBuffer: async () => new ArrayBuffer(0),
    headers: { get: (k) => headers[k] ?? null },
  });
  if (u.includes('cdn.example')) {
    // CDN upload response carries the encrypted query param
    return json({}, { 'x-encrypted-param': 'enc-param' });
  }
  if (u.includes('/sendmessage')) {
    posted.push(JSON.parse(init.body));
    return json({ ret: 0 });
  }
  // getUploadUrl
  return json({ upload_param: 'up-param' });
};

const IMAGE = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 0x41)]);
await sendMediaMessage('u1', 1, IMAGE, {
  baseUrl: 'https://ilinkai.weixin.qq.com',
  token: 'token-u1',
  cdnBaseUrl: 'https://cdn.example/c2c',
});

const msg = posted[0]?.msg;
const item = msg?.item_list?.[0];
const results = [];
const check = (label, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);

check('exactly one sendmessage', posted.length === 1, `n=${posted.length}`);
check('to_user_id', msg?.to_user_id === 'u1', String(msg?.to_user_id));
check('message_type BOT(2)', msg?.message_type === 2, String(msg?.message_type));
check('item type image(2)', item?.type === 2, String(item?.type));
check('media ref present', typeof item?.image_item?.media?.encrypt_query_param === 'string' && item.image_item.media.encrypt_query_param === 'enc-param', String(item?.image_item?.media?.encrypt_query_param));
check('aes key present', typeof item?.image_item?.media?.aes_key === 'string' && item.image_item.media.aes_key !== '');
check('aes key is base64 of hex key', Buffer.from(item?.image_item?.media?.aes_key ?? '', 'base64').toString('ascii').length === 32);

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
