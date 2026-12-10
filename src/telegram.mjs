// Telegram sender. FAQ limits: <=1 msg/s per chat, 4096 chars/message -> chunk long summaries, space sends.
import { config } from './config.mjs';

export function chunkMessage(text, max = 4000) {
  if (text.length <= max) return [text];
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function sendTelegram(text, { dryRun = false, fetchImpl = fetch } = {}) {
  const { token, chatId } = config.telegram();
  const chunks = chunkMessage(text);
  if (dryRun || !token || !chatId) {
    console.log(`[telegram${dryRun ? ':dry-run' : ':not-configured'}]\n${chunks.join('\n---\n')}`);
    return { sent: false, chunks: chunks.length, reason: dryRun ? 'dry-run' : 'missing-secrets' };
  }
  let sent = 0;
  for (const chunk of chunks) {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: chunk, disable_web_page_preview: true }),
    });
    if (!res.ok) throw new Error(`Telegram HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    sent++;
    if (chunks.length > 1) await sleep(1100); // stay under ~1 msg/s per chat
  }
  return { sent: true, chunks: sent };
}
