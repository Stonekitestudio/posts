// Rehearses the next queued post without publishing anything, so a problem shows up before
// posting time. Instagram: creates a media container from the first image and waits until
// Instagram has fetched and processed it. The container is never published and expires on its
// own within 24 hours. Facebook: uploads the image as an unpublished photo, then deletes it.
// Since 2026-12-01 it also rehearses the next queued REEL the same way: an unpublished REELS
// container from the video (jsDelivr, then GitHub raw), and an unpublished Page video, deleted after.
// Runs in the check workflow. Env as post.mjs: IG_USER_ID, PAGE_ID, PAGE_TOKEN, RAW_BASE, VIDEO_BASE.
import { readdir, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';

const env = process.env;
const G = `https://graph.facebook.com/${env.GRAPH_VERSION || 'v23.0'}`;
const QUEUE = 'queue';
async function api(method, path, params = {}) {
  const body = new URLSearchParams({ ...params, access_token: env.PAGE_TOKEN });
  const res = method === 'GET' ? await fetch(`${G}${path}?${body}`) : await fetch(`${G}${path}`, { method, body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path.replace(/\d{6,}/g, '…')}: ${json.error?.message || res.status}`);
  return json;
}

const folders = (await readdir(QUEUE, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name).sort();
let next, nextReel;
for (const f of folders) {
  if (await access(join(QUEUE, f, 'posted.json')).then(() => true, () => false)) continue;
  const q = JSON.parse(await readFile(join(QUEUE, f, 'post.json'), 'utf8'));
  if (q.video) { if (!nextReel) nextReel = f; } else if (!next) next = f;
}
if (!next && !nextReel) { console.log('Nothing queued to rehearse.'); process.exit(0); }
let ok = true;
if (nextReel) ok = (await rehearseReel(nextReel)) && ok;
if (!next) { console.log(ok ? 'REHEARSAL PASSED' : 'REHEARSAL FAILED'); process.exit(ok ? 0 : 1); }
const p = JSON.parse(await readFile(join(QUEUE, next, 'post.json'), 'utf8'));
const url = `${env.RAW_BASE.replace(/\/$/, '')}/${QUEUE}/${encodeURIComponent(next)}/${p.files[0]}`;
console.log(`Rehearsing ${next} (${p.files.length} image${p.files.length > 1 ? 's' : ''}, due ${p.date} ${p.time} ${p.timezone})`);

try {
  const head = await fetch(url, { method: 'HEAD' });
  console.log(`Image address: ${head.status} ${head.headers.get('content-type')}`);
  const base = { image_url: url, ...(p.files.length > 1 ? { is_carousel_item: 'true' } : { caption: '' }) };
  let c;
  try { c = await api('POST', `/${env.IG_USER_ID}/media`, { ...base, alt_text: p.alt?.[0] || 'test' }); console.log('Instagram accepts alt text: yes'); }
  catch (e) { console.log(`Instagram accepts alt text: no (${e.message})`); c = await api('POST', `/${env.IG_USER_ID}/media`, base); }
  let status = '';
  for (let i = 0; i < 20 && status !== 'FINISHED'; i++) {
    status = (await api('GET', `/${c.id}`, { fields: 'status_code' })).status_code;
    if (status === 'ERROR' || status === 'EXPIRED') break;
    if (status !== 'FINISHED') await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(`Instagram fetched and prepared the image: ${status} (not published)`);
  if (status !== 'FINISHED') ok = false;
} catch (e) { ok = false; console.log(`Instagram rehearsal failed: ${e.message}`); }
try {
  const ph = await api('POST', `/${env.PAGE_ID}/photos`, { url, published: 'false' });
  await api('DELETE', `/${ph.id}`);
  console.log('Facebook fetched the image as an unpublished photo, then it was deleted');
} catch (e) { ok = false; console.log(`Facebook rehearsal failed: ${e.message}`); }
console.log(ok ? 'REHEARSAL PASSED' : 'REHEARSAL FAILED');
process.exit(ok ? 0 : 1);

// A reel: Instagram must fetch and process the video (up to 10 minutes); Facebook gets it unpublished.
async function rehearseReel(f) {
  const r = JSON.parse(await readFile(join(QUEUE, f, 'post.json'), 'utf8'));
  const urls = [env.VIDEO_BASE, env.RAW_BASE].filter(Boolean).map((b) => `${b.replace(/\/$/, '')}/${QUEUE}/${encodeURIComponent(f)}/${r.video}`);
  console.log(`Rehearsing reel ${f} (due ${r.date} ${r.time} ${r.timezone})`);
  let good = false;
  for (const video_url of urls) {
    try {
      const head = await fetch(video_url, { method: 'HEAD' });
      console.log(`Video address (${video_url.split('/')[2]}): ${head.status} ${head.headers.get('content-type')}`);
      const c = await api('POST', `/${env.IG_USER_ID}/media`, { media_type: 'REELS', video_url, caption: '' });
      let status = '';
      for (let i = 0; i < 120 && status !== 'FINISHED'; i++) {
        status = (await api('GET', `/${c.id}`, { fields: 'status_code' })).status_code;
        if (status === 'ERROR' || status === 'EXPIRED') break;
        if (status !== 'FINISHED') await new Promise((res) => setTimeout(res, 5000));
      }
      console.log(`Instagram fetched and processed the reel: ${status} (not published)`);
      if (status === 'FINISHED') { good = true; break; }
    } catch (e) { console.log(`Instagram reel rehearsal failed from ${video_url.split('/')[2]}: ${e.message}`); }
  }
  // Facebook: the Page Reels flow up to the point of publishing (start, fetch the file), then delete
  let fb = false;
  for (const file_url of urls) {
    try {
      const { video_id } = await api('POST', `/${env.PAGE_ID}/video_reels`, { upload_phase: 'start' });
      const up = await fetch(`https://rupload.facebook.com/video-upload/${env.GRAPH_VERSION || 'v23.0'}/${video_id}`, { method: 'POST', headers: { Authorization: `OAuth ${env.PAGE_TOKEN}`, file_url } }).then((r) => r.json()).catch(() => ({}));
      await api('DELETE', `/${video_id}`);
      if (!up.success) throw new Error(`could not fetch the file: ${JSON.stringify(up).slice(0, 160)}`);
      console.log(`Facebook fetched the reel into an unpublished Reels upload (${file_url.split('/')[2]}), then it was deleted`);
      fb = true; break;
    } catch (e) { console.log(`Facebook reel rehearsal failed from ${file_url.split('/')[2]}: ${e.message}`); }
  }
  return good && fb;
}
